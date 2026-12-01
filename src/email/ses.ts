/**
 * Amazon SES v2 `SendEmail` over HTTPS with Signature Version 4 (ADR-0015):
 * one endpoint, so no SDK. The feedback-forwarding address takes bounces and
 * complaints (ADR-0038); it is never the From or Reply-To.
 */
import { createHash, createHmac } from 'node:crypto';
import { iso, type Clock } from '../clock';

export interface SesOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Mock mode only: the mock SES. */
  endpoint?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Signs the request's date; the shop's one clock (07 §4). */
  clock: Clock;
}

export interface Message {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  feedbackTo?: string;
  /** ADR-0044: the configuration set that publishes this message's events, and the tags that name it. */
  configurationSet?: string;
  tags?: Record<string, string>;
}

/** SES tag values allow letters, digits, `_`, `-`, `.` and `@`; anything else becomes `_`. */
const tagValue = (v: string) => (v.replace(/[^A-Za-z0-9_.@-]/g, '_') || '_').slice(0, 256);

export class SesError extends Error {
  constructor(readonly permanent: boolean, message: string, readonly status?: number) {
    super(message);
    this.name = 'SesError';
  }
}

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hmac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();

/** SigV4 for a request with the given headers (lower-case names), returning the Authorization value. */
export function signV4(o: {
  method: string;
  path: string;
  query?: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  amzDate: string;
}): string {
  const names = Object.keys(o.headers).map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = names.map((n) => `${n}:${o.headers[n].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signed = names.join(';');
  const canonical = [o.method, o.path, o.query ?? '', canonicalHeaders, signed, sha256(o.body)].join('\n');
  const date = o.amzDate.slice(0, 8);
  const scope = `${date}/${o.region}/${o.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', o.amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, date), o.region), o.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

/** A signed POST to an AWS JSON API (SES v2, SQS): host, x-amz-date and the given headers are signed. */
export function awsPost(
  fetchFn: typeof fetch,
  url: URL,
  path: string,
  service: string,
  auth: { region: string; accessKeyId: string; secretAccessKey: string; clock: Clock; timeoutMs?: number },
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  const amzDate = iso(auth.clock).replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const signed = { host: url.host, ...headers, 'x-amz-date': amzDate };
  const authorization = signV4({
    method: 'POST', path, headers: signed, body, region: auth.region, service,
    accessKeyId: auth.accessKeyId, secretAccessKey: auth.secretAccessKey, amzDate,
  });
  return fetchFn(url, { method: 'POST', headers: { ...signed, authorization }, body, signal: AbortSignal.timeout(auth.timeoutMs ?? 15_000), redirect: 'error' });
}

export class SesClient {
  private readonly base: string;
  private readonly fetch: typeof fetch;

  constructor(private readonly opts: SesOptions) {
    this.base = (opts.endpoint ?? `https://email.${opts.region}.amazonaws.com`).replace(/\/+$/, '');
    this.fetch = opts.fetch ?? fetch;
  }

  /** Returns SES's message id. Permanent errors (a refused address, a bad request) are not worth retrying. */
  async send(m: Message): Promise<string> {
    const path = '/v2/email/outbound-emails';
    const body = JSON.stringify({
      FromEmailAddress: m.from,
      Destination: { ToAddresses: [m.to] },
      Content: {
        Simple: {
          Subject: { Data: m.subject, Charset: 'UTF-8' },
          Body: { Text: { Data: m.text, Charset: 'UTF-8' }, Html: { Data: m.html, Charset: 'UTF-8' } },
        },
      },
      ...(m.feedbackTo ? { FeedbackForwardingEmailAddress: m.feedbackTo } : {}),
      ...(m.configurationSet ? { ConfigurationSetName: m.configurationSet } : {}),
      ...(m.tags && Object.keys(m.tags).length ? { EmailTags: Object.entries(m.tags).map(([Name, Value]) => ({ Name, Value: tagValue(Value) })) } : {}),
    });
    let res: Response;
    try {
      res = await awsPost(this.fetch, new URL(this.base + path), path, 'ses', this.opts, { 'content-type': 'application/json' }, body);
    } catch (e) {
      throw new SesError(false, `ses: no answer (${(e as Error).name})`);
    }
    const json = (await res.json().catch(() => ({}))) as { MessageId?: string; message?: string; Message?: string };
    if (res.ok && json.MessageId) return json.MessageId;
    const msg = `ses: ${json.message ?? json.Message ?? `HTTP ${res.status}`}`.slice(0, 300);
    // 429 and 5xx are worth another try, and so are 401/403: a missing permission or a bad
    // signature is our configuration, fixable while the job waits (2026-11-26: an IAM policy
    // without the feedback identity). Other 4xx (MessageRejected, a bad address) are not.
    throw new SesError(res.status < 500 && ![401, 403, 429].includes(res.status), msg, res.status);
  }
}
