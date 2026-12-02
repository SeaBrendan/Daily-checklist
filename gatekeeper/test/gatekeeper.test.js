import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const ORIGIN = 'https://seabrendan.github.io';
const env = {
  ALLOWED_ORIGIN: ORIGIN,
  UPSTASH_URL: 'https://fake-upstash.example',
  UPSTASH_TOKEN: 'fake-test-token',
};

// ---- Fake Upstash: a Map behind a mocked global fetch ----
let store;
let calls;
const realFetch = globalThis.fetch;

beforeEach(() => {
  store = new Map();
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    assert.equal(String(url), env.UPSTASH_URL, 'worker only talks to Upstash');
    if (init.headers?.Authorization !== `Bearer ${env.UPSTASH_TOKEN}`) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }
    const [cmd, key, value, exWord, ex] = JSON.parse(init.body);
    if (cmd === 'GET') {
      return Response.json({ result: store.has(key) ? store.get(key).value : null });
    }
    if (cmd === 'SET') {
      store.set(key, { value, ex: exWord === 'EX' ? Number(ex) : undefined });
      return Response.json({ result: 'OK' });
    }
    return Response.json({ error: 'ERR unknown command' }, { status: 400 });
  };
});

afterEach(() => { globalThis.fetch = realFetch; });

const BASE = 'https://checklist-gatekeeper.example.workers.dev';

function get(key, headers = { Origin: ORIGIN }) {
  return worker.fetch(new Request(`${BASE}/api/get?key=${encodeURIComponent(key)}`, { headers }), env);
}
function set(body, headers = { Origin: ORIGIN }) {
  return worker.fetch(new Request(`${BASE}/api/set`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), env);
}

// ---- Allowed requests ----

test('set then get a day key round-trips through Upstash', async () => {
  const value = JSON.stringify({ 'morning-0': true });
  const res = await set({ key: 'checklist:2026-12-2', value, ex: 108000 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { result: 'OK' });
  assert.deepEqual(store.get('checklist:2026-12-2'), { value, ex: 108000 });

  const got = await get('checklist:2026-12-2');
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), { result: value });
});

test('week key accepts the 691200s TTL', async () => {
  const res = await set({ key: 'week:2026-11-30', value: '{}', ex: 691200 });
  assert.equal(res.status, 200);
  assert.equal(store.get('week:2026-11-30').ex, 691200);
});

test('missing key reads as null', async () => {
  const res = await get('week:2026-1-5');
  assert.deepEqual(await res.json(), { result: null });
});

test('CORS headers are sent for the allowed origin, including preflight', async () => {
  const res = await get('checklist:2026-12-2');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);

  const pre = await worker.fetch(new Request(`${BASE}/api/set`, {
    method: 'OPTIONS',
    headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
  }), env);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(pre.headers.get('Access-Control-Allow-Headers'), /Content-Type/);
});

test('token is never echoed back to the caller', async () => {
  const res = await get('checklist:2026-12-2');
  const text = await res.text();
  assert.ok(!text.includes(env.UPSTASH_TOKEN));
  for (const [, v] of res.headers) assert.ok(!v.includes(env.UPSTASH_TOKEN));
});

// ---- Refused requests (Upstash must never be called) ----

async function assertRefused(resPromise, status) {
  const res = await resPromise;
  assert.equal(res.status, status);
  assert.equal(calls.length, 0, 'Upstash should not have been called');
}

test('refuses keys outside the two allowed patterns', async () => {
  for (const key of ['secret', 'checklist:*', 'checklist:2026-12-2:x', 'week:2026-13-1',
                     'checklist:2026-12-0', 'Checklist:2026-1-1', 'checklist:26-1-1', '']) {
    await assertRefused(get(key), 400);
    await assertRefused(set({ key, value: '{}', ex: 100 }), 400);
  }
});

test('refuses ex above the per-key cap, missing, zero or non-integer', async () => {
  await assertRefused(set({ key: 'checklist:2026-12-2', value: '{}', ex: 108001 }), 400);
  await assertRefused(set({ key: 'checklist:2026-12-2', value: '{}', ex: 691200 }), 400);
  await assertRefused(set({ key: 'week:2026-11-30', value: '{}', ex: 691201 }), 400);
  await assertRefused(set({ key: 'week:2026-11-30', value: '{}' }), 400);
  await assertRefused(set({ key: 'week:2026-11-30', value: '{}', ex: 0 }), 400);
  await assertRefused(set({ key: 'week:2026-11-30', value: '{}', ex: 1.5 }), 400);
  await assertRefused(set({ key: 'week:2026-11-30', value: '{}', ex: '100' }), 400);
});

test('refuses values over 10 KB or not a string', async () => {
  await assertRefused(set({ key: 'checklist:2026-12-2', value: 'x'.repeat(10 * 1024 + 1), ex: 100 }), 413);
  await assertRefused(set({ key: 'checklist:2026-12-2', value: { a: 1 }, ex: 100 }), 400);
  // exactly 10 KB is fine
  const ok = await set({ key: 'checklist:2026-12-2', value: 'x'.repeat(10 * 1024), ex: 100 });
  assert.equal(ok.status, 200);
});

test('refuses malformed or oversized bodies', async () => {
  await assertRefused(set('not json'), 400);
  await assertRefused(set('[1,2]'), 400);
  await assertRefused(set('x'.repeat(20 * 1024)), 413);
});

test('refuses other origins with no CORS headers', async () => {
  const res = await get('checklist:2026-12-2', { Origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  await assertRefused(set({ key: 'checklist:2026-12-2', value: '{}', ex: 100 },
                          { Origin: 'https://evil.example' }), 403);
});

test('refuses other paths and wrong methods', async () => {
  const other = (path, method = 'GET') =>
    worker.fetch(new Request(`${BASE}${path}`, { method, headers: { Origin: ORIGIN } }), env);
  await assertRefused(other('/'), 404);
  await assertRefused(other('/pipeline', 'POST'), 404);
  await assertRefused(other('/api/del?key=checklist:2026-12-2'), 404);
  await assertRefused(other('/api/flushall', 'POST'), 404);
  await assertRefused(other('/api/set'), 405);
  await assertRefused(other('/api/get?key=checklist:2026-12-2', 'POST'), 405);
});

test('Upstash failures become a generic 502', async () => {
  globalThis.fetch = async () => new Response('boom', { status: 500 });
  const res = await get('checklist:2026-12-2');
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'storage unavailable' });
});
