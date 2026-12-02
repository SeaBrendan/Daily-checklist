// daily-checklist (gatekeeper Worker)
//
// A tiny Cloudflare Worker that sits between the Daily Checklist page and
// Upstash Redis. The Upstash URL and token live only here, as Wrangler secrets
// (UPSTASH_URL, UPSTASH_TOKEN). The page can do exactly two things:
//
//   GET  /api/get?key=<key>              -> { result: <string|null> }
//   POST /api/set  {key, value, ex}      -> { result: "OK" }
//
// Everything else is refused.

// Allowed keys and the longest TTL (seconds) the page uses for each.
const KEY_RULES = [
  { pattern: /^checklist:(\d{4})-(\d{1,2})-(\d{1,2})$/, maxEx: 108000 },
  { pattern: /^week:(\d{4})-(\d{1,2})-(\d{1,2})$/,      maxEx: 691200 },
];

export const MAX_VALUE_BYTES = 10 * 1024;  // 10 KB per stored value
const MAX_BODY_BYTES = 16 * 1024;          // whole POST body, incl. JSON overhead

// Returns the rule for a key, or null when the key is not allowed.
export function ruleForKey(key) {
  if (typeof key !== 'string') return null;
  for (const rule of KEY_RULES) {
    const m = rule.pattern.exec(key);
    if (!m) continue;
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return rule;
  }
  return null;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin || !env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN) return {};
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
}

function refuse(status, message, cors) {
  return json({ error: message }, status, cors);
}

// Sends one Redis command to Upstash's REST API.
async function upstash(env, command) {
  if (!env.UPSTASH_URL || !env.UPSTASH_TOKEN) {
    throw new Error('Worker is missing the UPSTASH_URL / UPSTASH_TOKEN secrets');
  }
  const res = await fetch(env.UPSTASH_URL.replace(/\/+$/, ''), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`Upstash responded ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error('Upstash returned an error');
  return data.result;
}

async function handleGet(url, env, cors) {
  const key = url.searchParams.get('key');
  if (!ruleForKey(key)) return refuse(400, 'key not allowed', cors);
  const result = await upstash(env, ['GET', key]);
  return json({ result: result ?? null }, 200, cors);
}

async function handleSet(request, env, cors) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return refuse(413, 'body too large', cors);

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return refuse(413, 'body too large', cors);
  }

  let body;
  try { body = JSON.parse(text); } catch { return refuse(400, 'invalid JSON', cors); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return refuse(400, 'invalid body', cors);
  }

  const { key, value, ex } = body;
  const rule = ruleForKey(key);
  if (!rule) return refuse(400, 'key not allowed', cors);
  if (typeof value !== 'string') return refuse(400, 'value must be a string', cors);
  if (new TextEncoder().encode(value).length > MAX_VALUE_BYTES) {
    return refuse(413, 'value too large', cors);
  }
  if (!Number.isInteger(ex) || ex < 1 || ex > rule.maxEx) {
    return refuse(400, `ex must be an integer between 1 and ${rule.maxEx}`, cors);
  }

  const result = await upstash(env, ['SET', key, value, 'EX', String(ex)]);
  return json({ result }, 200, cors);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    // Browsers on any other site get no CORS headers and a refusal.
    const origin = request.headers.get('Origin');
    if (origin && origin !== env.ALLOWED_ORIGIN) {
      return refuse(403, 'origin not allowed', {});
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === '/api/get') {
        if (request.method !== 'GET') return refuse(405, 'method not allowed', cors);
        return await handleGet(url, env, cors);
      }
      if (url.pathname === '/api/set') {
        if (request.method !== 'POST') return refuse(405, 'method not allowed', cors);
        return await handleSet(request, env, cors);
      }
      return refuse(404, 'not found', cors);
    } catch (err) {
      console.error('[gatekeeper]', err.message);
      return refuse(502, 'storage unavailable', cors);
    }
  },
};
