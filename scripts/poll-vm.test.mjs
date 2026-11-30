import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { collectVmPurchase, responseFromCurl, retryAfterMs, vmPurchaseRequest, VmPollError } from '../skills/order-compute/scripts/poll-vm.mjs';

const url = 'https://compute.example/google/vm';
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const ack = { jobId: 'job-1', status: 'pending', vmStatus: 'PROVISIONING', transaction: '0x123', paymentSettled: true, poll: '/google/vm/signed-test-token', retryAfter: 15 };
const ready = { status: 'ready', vmStatus: 'RUNNING', scriptStatus: 'done', result: 'hello' };
function clock() {
  let time = 0;
  const waits = [];
  return { now: () => time, waits, sleep: async (ms) => { waits.push(ms); time += ms; } };
}

for (const route of ['vm', 'ssh']) test(`${route}: quote and one paid retry retain Prefer, then only free GETs`, async () => {
  const calls = [];
  const c = clock();
  const requestUrl = `https://compute.example/google/${route}`;
  const input = route === 'vm' ? { script: 'echo hello' } : { sshKey: 'public test key' };
  const request = vmPurchaseRequest(input);
  const responses = [
    json({ accepts: [] }, 402),
    json(ack, 202, { Location: './vm/from-location', 'Retry-After': '15' }),
    json({ status: 'provisioning', vmStatus: 'PROVISIONING' }, 200, { 'Retry-After': '15' }),
    json(route === 'vm' ? ready : { ...ready, scriptStatus: 'not_requested', ssh: 'ssh buy@192.0.2.1' }),
  ];
  const fakeFetch = async (target, options) => {
    calls.push({ target, options });
    return responses.shift();
  };
  assert.equal((await fakeFetch(requestUrl, request)).status, 402);
  // Fake payment marker only, no wallet, signature or real endpoint.
  const paid = await fakeFetch(requestUrl, { ...request, headers: { ...request.headers, 'X-PAYMENT': 'mock' } });
  const result = await collectVmPurchase(paid, requestUrl, { ...c, fetchImpl: fakeFetch });
  assert.equal(result.scriptStatus, route === 'vm' ? 'done' : 'not_requested');
  assert.deepEqual(c.waits, [15_000, 15_000]);
  for (const { options } of calls.slice(0, 2)) assert.equal(options.headers.Prefer, 'respond-async');
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls.filter(({ options }) => options.headers?.['X-PAYMENT']).length, 1);
  for (const { target, options } of calls.slice(2)) {
    assert.equal(target, 'https://compute.example/google/vm/from-location');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers, undefined);
    assert.equal(options.body, undefined);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
  }
});

test('JSON poll fallback resolves relative to the purchase URL', async () => {
  let requested;
  await collectVmPurchase(json(ack, 202), url, { ...clock(), fetchImpl: async (target) => {
    requested = target; return json(ready);
  } });
  assert.equal(requested, 'https://compute.example/google/vm/signed-test-token');
});

test('old synchronous 200 keeps script collection and needs no top-level status', async () => {
  const body = { transaction: '0x123', instance: 'vm-1', poll: ack.poll };
  const result = await collectVmPurchase(json(body), url, { ...clock(), fetchImpl: async () => json({ vmStatus: 'RUNNING', scriptStatus: 'done', result: 'old server' }) });
  assert.equal(result.instance, 'vm-1');
  assert.equal(result.result, 'old server');
  assert.deepEqual(await collectVmPurchase(json({ unchanged: true }), url), { unchanged: true });
});

test('Retry-After supports seconds, dates, defaults, past dates and caps', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  for (const [value, expected] of [[undefined, 5000], ['', 5000], ['invalid', 5000], ['-1', 5000], ['1.5', 5000], ['15', 15000], ['0', 0], ['300', 30000], ['9'.repeat(400), 30000], ['Mon, 30 Nov 2026 12:00:12 GMT', 12000], ['Mon, 30 Nov 2026 12:02:00 GMT', 30000], ['Mon, 30 Nov 2026 11:59:00 GMT', 0]]) {
    assert.equal(retryAfterMs(value, now), expected, String(value));
  }
});

test('poll uses each response Retry-After, including default and cap', async () => {
  const c = clock();
  const responses = [json({ status: 'provisioning' }, 200, { 'Retry-After': '300' }), json(ready)];
  await collectVmPurchase(json(ack, 202), url, { ...c, fetchImpl: async () => responses.shift() });
  assert.deepEqual(c.waits, [5000, 30000]);
});

test('ready is insufficient without RUNNING, then pending/running scripts keep polling', async () => {
  const states = [
    { ...ready, vmStatus: 'PROVISIONING' },
    { ...ready, scriptStatus: null },
    { ...ready, scriptStatus: 'pending' },
    { ...ready, scriptStatus: 'running' }, ready,
  ];
  let polls = 0;
  const result = await collectVmPurchase(json(ack, 202), url, { ...clock(), fetchImpl: async () => json(states[polls++]) });
  assert.equal(polls, 5);
  assert.equal(result.result, 'hello');
});

test('failed provisioning preserves recovery fields and never repeats the paid request', async () => {
  const failure = { status: 'failed', vmStatus: 'FAILED', error: 'provision_failed', failureClass: 'ambiguous', refundStatus: 'reconciliation_required', recoveryId: 'recover-1', correlationId: 'corr-1', note: 'Operator reconciliation required' };
  let paid = 0;
  let polls = 0;
  const fakeFetch = async (_url, options) => {
    if (options.method === 'POST') { paid++; return json(ack, 202); }
    polls++; assert.equal(options.headers, undefined); return json(failure);
  };
  await assert.rejects(async () => {
    const response = await fakeFetch(url, { ...vmPurchaseRequest({ script: 'echo test' }), headers: { 'X-PAYMENT': 'mock' } });
    return collectVmPurchase(response, url, { ...clock(), fetchImpl: fakeFetch });
  }, (error) => {
    assert.ok(error instanceof VmPollError);
    assert.match(error.message, /Do not buy again/);
    assert.equal(error.details.transaction, ack.transaction);
    for (const [key, value] of Object.entries(failure)) assert.equal(error.details[key], value);
    return true;
  });
  assert.equal(paid, 1); assert.equal(polls, 1);
});

test('script failure returns captured output and exit code without another purchase', async () => {
  const result = await collectVmPurchase(json(ack, 202), url, { ...clock(), fetchImpl: async () => json({ ...ready, scriptStatus: 'failed:7', result: 'oops' }) });
  assert.equal(result.scriptStatus, 'failed:7'); assert.equal(result.result, 'oops');
});

test('overall timeout bounds waits and preserves purchase evidence', async () => {
  const c = clock(); let polls = 0;
  await assert.rejects(collectVmPurchase(json(ack, 202), url, { ...c, timeoutMs: 6000, fetchImpl: async () => { polls++; return json({ status: 'pending' }); } }), (error) => {
    assert.equal(error.details.transaction, ack.transaction); assert.match(error.message, /timed out/); return true;
  });
  assert.deepEqual(c.waits, [5000, 1000]); assert.equal(polls, 1);
});

test('a stalled local poll is aborted by the overall timeout', async () => {
  const server = createServer((_req, _res) => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const local = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(collectVmPurchase(json({ ...ack, poll: `${local}/poll` }, 202, { 'Retry-After': '0' }), `${local}/google/vm`, { timeoutMs: 100 }), /timed out/);
  } finally {
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
  }
});

for (const status of [402, 404, 500]) test(`poll HTTP ${status} stops, never signs or retries`, async () => {
  let calls = 0;
  await assert.rejects(collectVmPurchase(json(ack, 202), url, { ...clock(), fetchImpl: async () => { calls++; return json({ error: 'test' }, status); } }), new RegExp(`HTTP ${status}`));
  assert.equal(calls, 1);
});

test('curl dump uses final status and Location rather than the quote or CONNECT headers', async () => {
  const dump = 'HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 402\r\nContent-Type: application/json\r\n\r\nHTTP/2 202\r\nLocation: /google/vm/from-header\r\nRetry-After: 0\r\n\r\n';
  const response = responseFromCurl(JSON.stringify(ack), dump);
  assert.equal(response.status, 202);
  let target;
  await collectVmPurchase(response, url, { ...clock(), fetchImpl: async (u) => { target = u; return json(ready); } });
  assert.equal(target, 'https://compute.example/google/vm/from-header');
});

for (const failed of [false, true]) test(`saved-file CLI ${failed ? 'failure' : 'success'} preserves the full response privately`, async () => {
  const body = failed ? { status: 'failed', error: 'provision_failed', recoveryId: 'recover-1', refundStatus: 'reconciliation_required', note: 'Contact operator' } : ready;
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.headers['x-payment'], undefined);
    assert.equal(req.headers['payment-signature'], undefined);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  });
  const dir = await mkdtemp(join(tmpdir(), 'buy-poll-cli-'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const local = `http://127.0.0.1:${server.address().port}`;
    await writeFile(join(dir, 'body'), JSON.stringify(ack), { mode: 0o600 });
    await writeFile(join(dir, 'headers'), 'HTTP/1.1 202 Accepted\r\nRetry-After: 0\r\n\r\n', { mode: 0o600 });
    let output;
    try {
      output = await promisify(execFile)(process.execPath, ['skills/order-compute/scripts/poll-vm.mjs', join(dir, 'body'), join(dir, 'headers'), `${local}/google/vm`], { timeout: 3000 });
      assert.equal(failed, false);
    } catch (error) {
      assert.equal(failed, true); assert.equal(error.code, 1); output = error;
    }
    const saved = JSON.parse(output.stdout);
    for (const [key, value] of Object.entries(body)) assert.equal(saved[key], value);
    assert.equal(saved.transaction, ack.transaction);
    assert.ok(!output.stderr.includes('signed-test-token'));
  } finally {
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
