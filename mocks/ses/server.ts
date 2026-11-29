/**
 * Mock SES v2 (docs/design/14): `POST /v2/email/outbound-emails` with a SigV4
 * signature checked against the mock key, the messages kept for assertions
 * (`GET /__mock/emails`). Keys start with `mock_ses_`.
 *
 * ADR-0044: also the SQS queue SES events arrive in (`POST /` with the JSON protocol,
 * signed). `control.eventNext` makes the next send that names a configuration set
 * publish a Bounce or Complaint event, wrapped in an SNS envelope, with the send's tags.
 */
import express from 'express';
import { signV4 } from '../../src/email/ses';

export interface SentEmail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  feedbackTo?: string;
  configurationSet?: string;
  tags?: Record<string, string>;
}

export function createMockSes(opts: { accessKeyId: string; secretAccessKey: string; region?: string }) {
  const sent: SentEmail[] = [];
  const state = { rejectNext: false, denyNext: false, failNext: false, eventNext: undefined as 'Bounce' | 'Complaint' | undefined };
  const queue: Array<{ MessageId: string; ReceiptHandle: string; Body: string }> = [];
  let n = 0;
  const publish = (event: Record<string, unknown>) => {
    n++;
    queue.push({ MessageId: `sqs-${n}`, ReceiptHandle: `rh-${n}`, Body: JSON.stringify({ Type: 'Notification', MessageId: `sns-${n}`, Message: JSON.stringify(event) }) });
  };
  const app = express();
  app.disable('x-powered-by');
  app.use(express.text({ type: '*/*', limit: '1mb' }));
  app.get('/__mock/emails', (_req, res) => res.json(sent));
  app.post('/__mock/reset', (_req, res) => {
    sent.length = 0;
    res.json({ ok: true });
  });
  // ---- SQS (JSON protocol) ----
  app.post('/', (req, res) => {
    const body = String(req.body ?? '');
    const amzDate = req.get('x-amz-date') ?? '';
    const target = req.get('x-amz-target') ?? '';
    const expected = signV4({
      method: 'POST', path: '/', body, amzDate,
      headers: { host: req.get('host') ?? '', 'content-type': req.get('content-type') ?? '', 'x-amz-date': amzDate, 'x-amz-target': target },
      region: opts.region ?? 'us-east-1', service: 'sqs', accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey,
    });
    if ((req.get('authorization') ?? '') !== expected) return res.status(403).json({ __type: 'InvalidSignature', message: 'signature' });
    const b = JSON.parse(body) as { ReceiptHandle?: string };
    if (target === 'AmazonSQS.ReceiveMessage') return res.json({ Messages: queue.slice(0, 10) });
    if (target === 'AmazonSQS.DeleteMessage') {
      const i = queue.findIndex((m) => m.ReceiptHandle === b.ReceiptHandle);
      if (i >= 0) queue.splice(i, 1);
      return res.json({});
    }
    res.status(400).json({ __type: 'UnsupportedOperation', message: target });
  });

  app.post('/v2/email/outbound-emails', (req, res) => {
    const body = String(req.body ?? '');
    const auth = req.get('authorization') ?? '';
    const amzDate = req.get('x-amz-date') ?? '';
    const expected = signV4({
      method: 'POST', path: '/v2/email/outbound-emails', body, amzDate,
      headers: { host: req.get('host') ?? '', 'content-type': req.get('content-type') ?? '', 'x-amz-date': amzDate },
      region: opts.region ?? 'us-east-1', service: 'ses', accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey,
    });
    if (auth !== expected) return res.status(403).json({ message: 'The request signature we calculated does not match the signature you provided.' });
    if (state.failNext) {
      state.failNext = false;
      return res.status(500).json({ message: 'mock: internal failure' });
    }
    const b = JSON.parse(body) as {
      ConfigurationSetName?: string;
      EmailTags?: Array<{ Name: string; Value: string }>;
      FromEmailAddress: string;
      Destination: { ToAddresses: string[] };
      Content: { Simple: { Subject: { Data: string }; Body: { Text: { Data: string }; Html: { Data: string } } } };
      FeedbackForwardingEmailAddress?: string;
    };
    if (state.denyNext) {
      state.denyNext = false;
      return res.status(403).json({ message: "User is not authorized to perform 'ses:SendEmail' on resource" });
    }
    if (state.rejectNext) {
      state.rejectNext = false;
      return res.status(400).json({ message: 'Email address is not verified.' });
    }
    sent.push({
      from: b.FromEmailAddress, to: b.Destination.ToAddresses, subject: b.Content.Simple.Subject.Data,
      text: b.Content.Simple.Body.Text.Data, html: b.Content.Simple.Body.Html.Data, feedbackTo: b.FeedbackForwardingEmailAddress,
      configurationSet: b.ConfigurationSetName, tags: Object.fromEntries((b.EmailTags ?? []).map((t) => [t.Name, t.Value])),
    });
    if (state.eventNext && b.ConfigurationSetName) {
      const tags = Object.fromEntries((b.EmailTags ?? []).map((t) => [t.Name, [t.Value]]));
      const mail = { destination: b.Destination.ToAddresses, tags };
      publish(
        state.eventNext === 'Bounce'
          ? { eventType: 'Bounce', mail, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: b.Destination.ToAddresses[0], diagnosticCode: `smtp; 550 5.1.1 ${b.Destination.ToAddresses[0]}: user unknown` }] } }
          : { eventType: 'Complaint', mail, complaint: { complaintFeedbackType: 'abuse' } },
      );
      state.eventNext = undefined;
    }
    res.json({ MessageId: `mock-${sent.length}` });
  });
  return { app, sent, control: state, queue };
}
