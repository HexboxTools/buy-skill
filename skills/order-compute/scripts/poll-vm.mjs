/** Free VM/SSH result collection. This module never signs or retries a purchase. */
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

/** Reuse these options for the unpaid quote and the single approved paid retry. */
export function vmPurchaseRequest(body) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', Prefer: 'respond-async' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

export function retryAfterMs(value, now = Date.now()) {
  const text = String(value ?? '').trim();
  if (!text) return 5_000;
  if (/^\d+$/.test(text)) return Math.max(1_000, Math.min(30_000, Number(text) * 1_000));
  const ms = /^[A-Za-z]{3},/.test(text) ? Date.parse(text) - now : NaN;
  return Number.isFinite(ms) ? Math.max(1_000, Math.min(30_000, ms)) : 5_000;
}

export class VmPollError extends Error {
  constructor(message, details, pollUrl) {
    super(`${message}. Do not buy again; preserve the saved response and reconcile the payment.`);
    this.name = 'VmPollError';
    this.details = details;
    this.pollUrl = pollUrl;
  }
}

/** Accepts a standard fetch Response, including the synchronous 200 from older servers. */
export async function collectVmPurchase(response, requestUrl, {
  fetchImpl = fetch,
  timeoutMs = 10 * 60_000,
  now = Date.now,
  sleep = (ms) => delay(ms),
  onProgress = () => {},
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be positive');
  let body;
  try { body = await response.json(); } catch {
    throw new VmPollError('Purchase response is not JSON', {}, undefined);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new VmPollError('Purchase response is not an object', {}, undefined);
  }
  const initial = body;
  const asyncJob = response.status === 202;
  let pollUrl;
  const fail = (message) => new VmPollError(message, { ...initial, ...body }, pollUrl);
  if (body.status === 'failed' || ![200, 202].includes(response.status)) {
    throw fail('Compute purchase failed');
  }
  const location = response.headers.get('location') || body.poll;
  if (!location && !asyncJob) return body;
  try {
    const url = new URL(location, requestUrl);
    if (!location || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error();
    if (url.origin !== new URL(requestUrl).origin) throw new Error();
    pollUrl = url.href;
  } catch { throw fail('Purchase response has no usable poll URL'); }

  const deadline = now() + timeoutMs;
  let retryAfter = response.headers.get('retry-after');
  // The purchase 200 is not a poll result. The first free GET reads scriptStatus.
  let polled = false;
  while (true) {
    if (body.status === 'failed') throw fail('VM provisioning failed');
    if (polled) {
      if (['DELETED', 'PREEMPTED', 'TERMINATED'].includes(body.vmStatus) ||
          (body.expiresAt && Date.parse(body.expiresAt) <= now())) {
        throw fail('VM lease ended; any retained result is in the response details');
      }
      if (asyncJob && !['pending', 'provisioning', 'ready'].includes(body.status)) {
        throw fail('Unknown async job status');
      }
      const ready = (!asyncJob || body.status === 'ready') && body.vmStatus === 'RUNNING';
      if (ready && (body.scriptStatus === 'not_requested' || body.scriptStatus === 'done' ||
          /^failed:\d+$/.test(body.scriptStatus ?? ''))) {
        return { ...initial, ...body, poll: pollUrl };
      }
    }
    // Only fixed progress fields are surfaced; never the signed URL or script output.
    onProgress({ status: body.status, vmStatus: body.vmStatus, scriptStatus: body.scriptStatus });
    const wait = Math.min(retryAfterMs(retryAfter, now()), Math.max(0, deadline - now()));
    if (deadline <= now()) throw fail('VM polling timed out');
    await sleep(wait);
    const remaining = deadline - now();
    if (remaining <= 0) throw fail('VM polling timed out');
    try {
      // Plain fetch only. No payment client, inherited headers, credentials or redirects.
      response = await fetchImpl(pollUrl, {
        method: 'GET', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(remaining),
      });
      const next = await response.json();
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error();
      body = next;
    } catch { throw fail('Free poll failed or timed out; run the same command again to resume free polling'); }
    if (response.status !== 200) throw fail(`Free poll returned HTTP ${response.status}; run the same command again to resume free polling`);
    retryAfter = response.headers.get('retry-after');
    polled = true;
  }
}

/** curl -D can contain CONNECT, quote and retry blocks. Use the final response. */
export function responseFromCurl(body, dump) {
  const blocks = dump.trim().split(/\r?\n\r?\n/).filter((s) => /^HTTP\/\S+ \d{3}/.test(s));
  const lines = blocks.at(-1)?.split(/\r?\n/);
  if (!lines) throw new Error('No HTTP response in saved headers');
  const status = Number(lines.shift().split(/\s+/)[1]);
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return new Response(body, { status, headers });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const [bodyFile, headersFile, requestUrl] = process.argv.slice(2);
    if (!bodyFile || !headersFile || !requestUrl) throw new Error('Usage: node poll-vm.mjs <saved-body> <saved-headers> <request-url>');
    const result = await collectVmPurchase(
      responseFromCurl(readFileSync(bodyFile, 'utf8'), readFileSync(headersFile, 'utf8')), requestUrl,
      { onProgress: ({ status, vmStatus, scriptStatus }) => {
        // Server strings are untrusted; print only known progress values.
        const known = ['pending', 'provisioning', 'ready', 'PROVISIONING', 'RUNNING', 'done', 'running', 'not_requested'];
        console.error([status, vmStatus, scriptStatus].filter((s) => known.includes(s)).join(' ') || 'waiting');
      } },
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    if (error instanceof VmPollError) {
      // Like successful results, full recovery details go to private redirected stdout.
      process.stdout.write(`${JSON.stringify(error.details)}\n`);
      console.error(error.message);
    } else console.error(error.message);
    process.exitCode = 1;
  }
}
