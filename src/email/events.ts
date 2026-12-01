/**
 * SES sending events (ADR-0044): bounces, complaints, rejects, rendering failures and
 * delivery delays, published by the configuration set to SNS and delivered into an SQS
 * queue. A job reads the queue every minute, records each event on its e-mail (the message
 * tags `order`, `kind` and `ref` name it), alerts Klaus, and deletes what it has recorded.
 * E-mail forwarding (ADR-0038) stays as a second path.
 */
import type { Clock } from '../clock';
import { iso } from '../clock';
import { getSetting, setSetting, transaction, type Db } from '../db';
import { enqueue, type JobRunner } from '../jobs';
import type { SqsClient } from './sqs';

export const SES_EVENTS_READ_KEY = 'ses_events_read_at';
const HOUR = 60 * 60_000;

export interface SesEventDeps {
  orders: Db;
  clock: Clock;
  sqs: SqsClient;
  log: (line: Record<string, unknown>) => void;
}

interface SesEvent {
  eventType?: string;
  notificationType?: string;
  mail?: { tags?: Record<string, string[]> };
  bounce?: { bounceType?: string; bounceSubType?: string; bouncedRecipients?: Array<{ diagnosticCode?: string; status?: string }> };
  complaint?: { complaintFeedbackType?: string };
  reject?: { reason?: string };
  failure?: { errorMessage?: string };
}

/** A diagnostic without addresses, short enough for the admin page. */
const scrub = (s: string | undefined) => (s ?? '').replace(/[^\s<>()'"]+@[^\s<>()'"]+/g, '[address]').slice(0, 200) || null;

/** Record one queue message; returns what happened (for tests and the log). */
export function recordSesEvent(d: Omit<SesEventDeps, 'sqs'>, messageId: string, body: string): string {
  let envelope: { Type?: string; MessageId?: string; Message?: string };
  let ev: SesEvent;
  try {
    envelope = JSON.parse(body) as typeof envelope;
  } catch {
    d.log({ level: 'warn', msg: 'ses event unreadable', id: messageId });
    return 'unreadable';
  }
  // Not events: SNS's subscription confirmation, and SES's one-time setup message
  // ("Successfully validated SNS topic for Amazon SES event publishing."), plain text in Message.
  if (envelope.Type === 'SubscriptionConfirmation' || envelope.Type === 'UnsubscribeConfirmation') {
    d.log({ level: 'info', msg: 'ses queue: subscription notice', type: envelope.Type });
    return 'notice';
  }
  if (envelope.Type === 'Notification' && typeof envelope.Message === 'string' && !envelope.Message.trimStart().startsWith('{')) {
    d.log({ level: 'info', msg: 'ses queue: setup notice', note: envelope.Message.slice(0, 120) });
    return 'notice';
  }
  try {
    ev = (envelope.Type === 'Notification' && typeof envelope.Message === 'string' ? JSON.parse(envelope.Message) : envelope) as SesEvent;
  } catch {
    d.log({ level: 'warn', msg: 'ses event unreadable', id: messageId });
    return 'unreadable';
  }
  const type = ev.eventType ?? ev.notificationType ?? 'unknown';
  const eventId = envelope.MessageId ?? messageId;
  // One transaction: if recording throws, the dedup row goes too, and the redelivered message is recorded then.
  return transaction(d.orders, () => recordOnce(d, ev, type, eventId));
}

function recordOnce(d: Omit<SesEventDeps, 'sqs'>, ev: SesEvent, type: string, eventId: string): string {
  const tag = (k: string) => ev.mail?.tags?.[k]?.[0];
  const order = tag('order');
  const kind = tag('kind');
  const ref = tag('ref') ?? '';
  const inserted = d.orders
    .prepare(`INSERT OR IGNORE INTO inbound_events (provider, event_id, type, object_id, received_at) VALUES ('ses', ?, ?, ?, ?)`)
    .run(eventId, type, order ?? null, iso(d.clock));
  if (!Number(inserted.changes)) return 'duplicate';

  const now = iso(d.clock);
  const onEmail = (sql: string, ...args: Array<string | null>) =>
    order && kind && kind !== 'alert'
      ? Number(d.orders.prepare(`UPDATE emails SET ${sql} WHERE order_id = ? AND kind = ? AND ref = ?`).run(...args, order, kind, ref).changes)
      : 0;
  let outcome: string;
  switch (type) {
    case 'Bounce': {
      const bounceType = ev.bounce?.bounceType ?? 'Undetermined';
      const note = scrub([ev.bounce?.bounceSubType, ev.bounce?.bouncedRecipients?.[0]?.diagnosticCode].filter(Boolean).join(': '));
      onEmail('bounced_at = ?, bounce_type = ?, event_note = ?', now, bounceType, note);
      if (kind === 'alert') d.log({ level: 'warn', msg: 'alert e-mail bounced', type: bounceType });
      else d.log({ level: 'alert', msg: 'customer e-mail bounced', order, kind, type: bounceType });
      outcome = `bounce ${bounceType}`;
      break;
    }
    case 'Complaint':
      onEmail('complained_at = ?, event_note = ?', now, scrub(ev.complaint?.complaintFeedbackType ?? 'complaint'));
      d.log({ level: 'alert', msg: 'customer e-mail marked as spam', order, kind });
      outcome = 'complaint';
      break;
    case 'Reject':
    case 'Rendering Failure':
      onEmail('event_note = ?', scrub(`${type}: ${ev.reject?.reason ?? ev.failure?.errorMessage ?? ''}`));
      d.log({ level: 'alert', msg: 'e-mail rejected by SES', order, kind, type });
      outcome = type.toLowerCase();
      break;
    case 'DeliveryDelay':
      d.log({ level: 'info', msg: 'e-mail delivery delayed', order, kind });
      outcome = 'delay';
      break;
    default:
      d.log({ level: 'info', msg: 'ses event ignored', type });
      outcome = 'ignored';
  }
  d.orders.prepare(`UPDATE inbound_events SET processed_at = ?, outcome = ? WHERE provider = 'ses' AND event_id = ?`).run(now, outcome, eventId);
  return outcome;
}

export function registerSesEventJob(runner: JobRunner, d: SesEventDeps): void {
  runner.register('ses.events', {
    repeatEveryMs: 60_000,
    maxAttempts: 1,
    async run() {
      try {
        for (let batch = 0; batch < 10; batch++) {
          const messages = await d.sqs.receive();
          for (const m of messages) {
            recordSesEvent(d, m.id, m.body);
            await d.sqs.delete(m.receipt);
          }
          if (messages.length < 10) break;
        }
        setSetting(d.orders, SES_EVENTS_READ_KEY, iso(d.clock), iso(d.clock));
      } catch (e) {
        // A missed minute is nothing; an hour without reading the queue is worth an alert (once a day).
        const last = getSetting<string>(d.orders, SES_EVENTS_READ_KEY);
        if (!last) setSetting(d.orders, SES_EVENTS_READ_KEY, iso(d.clock), iso(d.clock)); // the hour starts now
        else if (d.clock.now() - Date.parse(last) > HOUR) {
          d.log({ level: 'alert', msg: 'SES events not read for an hour', why: (e as Error).message.slice(0, 120) });
        }
        throw e;
      }
    },
  });
}

export function scheduleSesEvents(orders: Db, clock: Clock): void {
  enqueue(orders, clock, 'ses.events', 'poll', undefined, 30_000);
}
