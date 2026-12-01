import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordSesEvent } from '../src/email/events';
import { queueEmail } from '../src/email/jobs';
import { paidOrder, startHarness, type Harness } from './helpers/harness';

// ADR-0044: SES events (bounce, complaint) through SNS into SQS, recorded per e-mail.

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(() => h.close());

const db = () => h.shop.dbs.orders;
async function settle() {
  for (let i = 0; i < 30; i++) {
    await h.shop.runner.tick();
    h.clock.advance(20_000);
  }
}
const alertMsgs = () =>
  (db().prepare("SELECT payload_json FROM jobs WHERE kind = 'alert.send'").all() as Array<{ payload_json: string }>).map((r) => (JSON.parse(r.payload_json) as { msg: string }).msg);

describe('SES events (ADR-0044)', () => {
  it('every send names the configuration set and tags the order and the kind', async () => {
    const id = await paidOrder(h);
    await settle();
    const mail = h.ses.sent.find((m) => m.subject.startsWith('Your'))!;
    expect(mail.configurationSet).toBe('shop');
    expect(mail.tags).toMatchObject({ order: id, kind: 'confirmation' });
  });

  it('a permanent bounce is recorded on the e-mail without the address, alerts Klaus, is deleted from the queue, and stops later e-mails', async () => {
    h.ses.control.eventNext = 'Bounce';
    const id = await paidOrder(h);
    await settle();
    const row = db().prepare("SELECT bounced_at, bounce_type, event_note FROM emails WHERE order_id = ? AND kind = 'confirmation'").get(id) as Record<string, string>;
    expect(row.bounced_at).toBeTruthy();
    expect(row.bounce_type).toBe('Permanent');
    expect(row.event_note).toContain('user unknown');
    expect(row.event_note).not.toContain('@');
    expect(alertMsgs()).toContain('customer e-mail bounced');
    expect(h.ses.queue).toHaveLength(0);

    // A later e-mail to the same order is not sent.
    const before = h.ses.sent.length;
    queueEmail(db(), h.clock, id, 'link', 'x1');
    await settle();
    expect(h.ses.sent.length).toBe(before);
    expect(db().prepare("SELECT last_error FROM emails WHERE order_id = ? AND kind = 'link'").get(id)).toEqual({ last_error: expect.stringContaining('bounced or was marked as spam') });
  });

  it('a complaint is recorded and alerts Klaus', async () => {
    h.ses.control.eventNext = 'Complaint';
    const id = await paidOrder(h);
    await settle();
    expect(db().prepare("SELECT complained_at IS NOT NULL c FROM emails WHERE order_id = ? AND kind = 'confirmation'").get(id)).toEqual({ c: 1 });
    expect(alertMsgs()).toContain('customer e-mail marked as spam');
  });

  it('the same SNS message delivered twice is recorded once', () => {
    const body = JSON.stringify({ Type: 'Notification', MessageId: 'sns-dup', Message: JSON.stringify({ eventType: 'DeliveryDelay', mail: { tags: {} } }) });
    const deps = { orders: db(), clock: h.clock, log: () => {} };
    expect(recordSesEvent(deps, 'q1', body)).toBe('delay');
    expect(recordSesEvent(deps, 'q2', body)).toBe('duplicate');
    expect(recordSesEvent(deps, 'q3', 'not json')).toBe('unreadable');
    // SES's one-time setup message and SNS's subscription notice are not events.
    const setup = JSON.stringify({ Type: 'Notification', MessageId: 'sns-setup', Message: 'Successfully validated SNS topic for Amazon SES event publishing.' });
    expect(recordSesEvent(deps, 'q4', setup)).toBe('notice');
    expect(recordSesEvent(deps, 'q5', JSON.stringify({ Type: 'SubscriptionConfirmation', MessageId: 'sns-sub' }))).toBe('notice');
  });

  it('a complaint about one of Klaus\'s alerts is a warning, not another alert', () => {
    const lines: Array<Record<string, unknown>> = [];
    const body = JSON.stringify({ Type: 'Notification', MessageId: 'sns-alert', Message: JSON.stringify({ eventType: 'Complaint', mail: { tags: { kind: ['alert'] } } }) });
    expect(recordSesEvent({ orders: db(), clock: h.clock, log: (l) => lines.push(l) }, 'q1', body)).toBe('complaint');
    expect(lines).toEqual([{ level: 'warn', msg: 'alert e-mail marked as spam' }]);
  });

  it('an event whose recording fails is recorded when the message comes again (not taken for a duplicate)', async () => {
    const id = await paidOrder(h);
    await settle();
    const bounce = JSON.stringify({
      Type: 'Notification', MessageId: 'sns-retry',
      Message: JSON.stringify({ eventType: 'Bounce', bounce: { bounceType: 'Permanent' }, mail: { tags: { order: [id], kind: ['confirmation'] } } }),
    });
    let fail = true;
    const log = (l: Record<string, unknown>) => {
      if (fail && l.msg === 'customer e-mail bounced') throw new Error('disk full');
    };
    expect(() => recordSesEvent({ orders: db(), clock: h.clock, log }, 'q1', bounce)).toThrow('disk full');
    expect(db().prepare("SELECT bounced_at FROM emails WHERE order_id = ? AND kind = 'confirmation'").get(id)).toEqual({ bounced_at: null });
    fail = false;
    expect(recordSesEvent({ orders: db(), clock: h.clock, log }, 'q1', bounce)).toBe('bounce Permanent');
    expect(db().prepare("SELECT bounce_type FROM emails WHERE order_id = ? AND kind = 'confirmation'").get(id)).toEqual({ bounce_type: 'Permanent' });
  });
});
