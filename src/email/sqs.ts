/**
 * Amazon SQS over its JSON protocol with Signature Version 4 (ADR-0044): receive and
 * delete on one queue, so no SDK. The queue holds SES events published through SNS.
 */
import { iso, type Clock } from '../clock';
import { signV4 } from './ses';

export interface SqsOptions {
  /** e.g. https://sqs.us-east-1.amazonaws.com/123456789012/shop-ses-events (the mock's in mock mode). */
  queueUrl: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  clock: Clock;
}

export interface QueueMessage {
  id: string;
  receipt: string;
  body: string;
}

export class SqsClient {
  private readonly endpoint: URL;
  private readonly fetch: typeof fetch;

  constructor(private readonly opts: SqsOptions) {
    this.endpoint = new URL('/', opts.queueUrl);
    this.fetch = opts.fetch ?? fetch;
  }

  /** Up to 10 messages; none when the queue is empty (no long polling: the job runs every minute). */
  async receive(): Promise<QueueMessage[]> {
    const json = (await this.call('ReceiveMessage', { QueueUrl: this.opts.queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 })) as {
      Messages?: Array<{ MessageId: string; ReceiptHandle: string; Body: string }>;
    };
    return (json.Messages ?? []).map((m) => ({ id: m.MessageId, receipt: m.ReceiptHandle, body: m.Body }));
  }

  async delete(receipt: string): Promise<void> {
    await this.call('DeleteMessage', { QueueUrl: this.opts.queueUrl, ReceiptHandle: receipt });
  }

  private async call(action: string, payload: unknown): Promise<unknown> {
    const body = JSON.stringify(payload);
    const amzDate = iso(this.opts.clock).replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const headers: Record<string, string> = {
      host: this.endpoint.host,
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-date': amzDate,
      'x-amz-target': `AmazonSQS.${action}`,
    };
    const authorization = signV4({
      method: 'POST', path: '/', headers, body, region: this.opts.region, service: 'sqs',
      accessKeyId: this.opts.accessKeyId, secretAccessKey: this.opts.secretAccessKey, amzDate,
    });
    const res = await this.fetch(this.endpoint, {
      method: 'POST', headers: { ...headers, authorization }, body,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000), redirect: 'error',
    });
    const json = (await res.json().catch(() => ({}))) as { message?: string; __type?: string };
    if (!res.ok) throw new Error(`sqs ${action}: ${res.status} ${json.__type ?? ''} ${json.message ?? ''}`.trim().slice(0, 300));
    return json;
  }
}
