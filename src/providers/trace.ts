/**
 * The Printful adapter's request trace for the go-live recording (docs/design/14 §7.3):
 * while `PRINTFUL_TRACE_UNTIL` is in the future, every call is appended to
 * `DATA_DIR/trace/printful-<date>.jsonl`: method, path, status, request and
 * response bodies. Never the token (headers aren't recorded). It records every
 * order's data, whoever placed it: the window is for Klaus's own orders behind the
 * preview gate and must end before the gate opens (12 §4). The trace goes only to
 * the private repository.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { iso, type Clock } from '../clock';

export function tracingFetch(base: typeof fetch, dataDir: string, clock: Clock, untilMs: number): typeof fetch {
  const dir = path.join(dataDir, 'trace');
  let made = false;
  return async (input, init) => {
    const res = await base(input, init);
    if (clock.now() >= untilMs) return res;
    try {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      // API answers are JSON; a mockup image is recorded by its size only.
      const json = (res.headers.get('content-type') ?? '').includes('json');
      const body = json ? await res.clone().text() : `[${res.headers.get('content-type') ?? 'no type'}, ${res.headers.get('content-length') ?? '?'} bytes]`;
      if (!made) mkdirSync(dir, { recursive: true });
      made = true;
      const at = iso(clock);
      appendFileSync(
        path.join(dir, `printful-${at.slice(0, 10)}.jsonl`),
        JSON.stringify({ at, method: init?.method ?? 'GET', path: url.pathname + url.search, status: res.status, request: typeof init?.body === 'string' ? init.body : null, response: body }) + '\n',
        { mode: 0o600 },
      );
    } catch {
      // A trace must never break a call.
    }
    return res;
  };
}
