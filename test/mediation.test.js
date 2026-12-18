import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { createProxy } from '../server.js';

const android = { platform: 'android', package_name: 'com.example.a' };
const ios = { platform: 'ios', package_name: 'com.example.a' };
const stranger = { platform: 'android', package_name: 'com.other.app' };
const KEY = 'client-proxy-key-0123456789abcdef';
const UNIT = '0123456789abcdef';
const OTHER_UNIT = 'fedcba9876543210';
const ALL = ['GET /maxReport', 'GET /mediation/v1/ad_units', 'GET /mediation/v1/ad_unit/{id}',
  'POST /mediation/v1/ad_unit/{id}', 'GET /mediation/v1/ad_unit_experiment/{id}'];
const entry = (more = {}) => ({ apps: [android], endpoints: ALL, ...more });
const unit = (id, app, more = {}) => ({ id, name: `unit ${id}`, platform: app.platform, ad_format: 'INTER',
  package_name: app.package_name, has_active_experiment: false, disabled: false, ...more });
const json = (value, status = 200, headers = {}) => new Response(typeof value === 'string' ? value : JSON.stringify(value),
  { status, headers: { 'content-type': 'application/json', ...headers } });
// A fake AppLovin account with one in-scope and one out-of-scope ad unit.
const account = { [UNIT]: unit(UNIT, android), [OTHER_UNIT]: unit(OTHER_UNIT, stranger) };
const defaultHandler = (url, opts) => {
  const id = url.pathname.split('/').pop();
  if (url.pathname === '/mediation/v1/ad_units') return json(Object.values(account));
  if (!account[id]) return json({ message: 'Ad unit not found' }, 404);
  if (opts.method === 'POST') return json(account[id]);
  if (url.pathname.startsWith('/mediation/v1/ad_unit_experiment/')) return json({ ad_unit_id: id, experiment: null });
  return json(url.search ? { ...account[id], ad_network_settings: [] } : account[id]);
};

async function fixture(t, { accessKeys = { [KEY]: entry() }, handler = defaultHandler, ...options } = {}) {
  const calls = [];
  const audits = [];
  const server = createProxy({ reportKey: 'real-report-secret', managementKey: 'real-management-secret', accessKeys,
    fetchImpl: async (url, opts) => { calls.push({ url, ...opts }); return handler(url, opts, calls); },
    audit: line => audits.push(JSON.parse(line)), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (path, init = {}) => fetch(base + path, { ...init, headers: { 'Api-Key': KEY, ...init.headers } });
  return { server, base, send, calls, audits };
}

test('the ad unit list goes to o.applovin.com with only the Management Key and is limited to the key\'s apps', async t => {
  const f = await fixture(t);
  const r = await f.send('/mediation/v1/ad_units?fields=ad_network_settings,bid_floors&api_key=ignored');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-proxy-error'), null);
  assert.deepEqual((await r.json()).map(u => u.id), [UNIT]);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.url.href, 'https://o.applovin.com/mediation/v1/ad_units?fields=ad_network_settings,bid_floors');
  assert.equal(call.method, 'GET');
  assert.deepEqual(call.headers, { 'Api-Key': 'real-management-secret' });
  assert.equal(r.headers.get('x-ratelimit-remaining'), '999');
});

test('an unfiltered ad unit list is byte-identical; platform is part of the scope', async t => {
  const body = `[ ${JSON.stringify(unit(UNIT, android))} ,\n${JSON.stringify(unit(OTHER_UNIT, ios))} ]`;
  const both = await fixture(t, { accessKeys: { [KEY]: entry({ apps: [android, ios] }) }, handler: () => json(body) });
  assert.equal(await (await both.send('/mediation/v1/ad_units')).text(), body);
  const androidOnly = await fixture(t, { handler: () => json(body) });
  assert.deepEqual((await (await androidOnly.send('/mediation/v1/ad_units')).json()).map(u => u.platform), ['android']);
});

test('ad units without an app are dropped from the list', async t => {
  const f = await fixture(t, { handler: () => json([unit(UNIT, android), { id: OTHER_UNIT, platform: 'android' }]) });
  assert.deepEqual((await (await f.send('/mediation/v1/ad_units')).json()).map(u => u.id), [UNIT]);
});

for (const [label, body] of [['an envelope instead of an array', { results: [] }], ['invalid JSON', '[{']]) {
  test(`an ad unit list with ${label} is refused`, async t => {
    const f = await fixture(t, { handler: () => json(body) });
    const r = await f.send('/mediation/v1/ad_units');
    assert.equal(r.status, 502); assert.equal(r.headers.get('x-proxy-error'), '1');
  });
}

test('query authentication works on mediation routes and the proxy key is never forwarded', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.base}/mediation/v1/ad_units?api_key=${KEY}&fields=bid_floors`)).status, 200);
  assert.equal(f.calls[0].url.href, 'https://o.applovin.com/mediation/v1/ad_units?fields=bid_floors');
});

for (const [label, method, path, endpoints] of [
  ['an ungranted read', 'GET', `/mediation/v1/ad_unit/${UNIT}`, ['GET /mediation/v1/ad_units']],
  ['an ungranted write', 'POST', `/mediation/v1/ad_unit/${UNIT}`, ['GET /mediation/v1/ad_unit/{id}']],
  ['a mediation path AppLovin has but the proxy does not serve', 'GET', '/mediation/v1/applications', ALL],
  ['a POST on the list', 'POST', '/mediation/v1/ad_units', ALL],
  ['a DELETE of an ad unit', 'DELETE', `/mediation/v1/ad_unit/${UNIT}`, ALL],
  ['an ad unit ID that is not one', 'GET', '/mediation/v1/ad_unit/..%2Fad_units', ALL],
  ['a nested ad unit path', 'GET', `/mediation/v1/ad_unit/${UNIT}/x`, ALL],
  ['an encoded path', 'GET', '/%6dediation/v1/ad_units', ALL],
]) {
  test(`mediation denies ${label} without an upstream call`, async t => {
    const f = await fixture(t, { accessKeys: { [KEY]: entry({ endpoints }) } });
    const r = await f.send(path, { method, body: method === 'POST' ? '{}' : undefined });
    assert.equal(r.status, 403); assert.equal(r.headers.get('x-proxy-error'), '1');
    assert.equal(f.calls.length, 0);
  });
}

test('a single ad unit is checked against its owning app, then fetched with the client\'s query', async t => {
  const f = await fixture(t);
  const r = await f.send(`/mediation/v1/ad_unit/${UNIT}?fields=ad_network_settings,bid_floors`);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).ad_network_settings, []);
  assert.deepEqual(f.calls.map(c => c.url.href), [`https://o.applovin.com/mediation/v1/ad_unit/${UNIT}`,
    `https://o.applovin.com/mediation/v1/ad_unit/${UNIT}?fields=ad_network_settings,bid_floors`]);
});

for (const [method, path] of [['GET', `/mediation/v1/ad_unit/${OTHER_UNIT}`], ['POST', `/mediation/v1/ad_unit/${OTHER_UNIT}`],
  ['GET', `/mediation/v1/ad_unit_experiment/${OTHER_UNIT}`]]) {
  test(`${method} ${path.replace(OTHER_UNIT, '{id}')} for another app's ad unit is 403 after only the ownership lookup`, async t => {
    const f = await fixture(t);
    const r = await f.send(path, { method, body: method === 'POST' ? JSON.stringify(unit(OTHER_UNIT, stranger)) : undefined });
    assert.equal(r.status, 403); assert.equal(r.headers.get('x-proxy-error'), '1');
    assert.deepEqual(f.calls.map(c => [c.method, c.url.href]), [['GET', `https://o.applovin.com/mediation/v1/ad_unit/${OTHER_UNIT}`]]);
  });
}

test('an unknown ad unit returns AppLovin\'s own 404 without the proxy marker', async t => {
  const f = await fixture(t);
  const r = await f.send('/mediation/v1/ad_unit/0000000000000000', { method: 'POST', body: '{"ad_network_settings":[]}' });
  assert.equal(r.status, 404); assert.equal(r.headers.get('x-proxy-error'), null);
  assert.deepEqual(await r.json(), { message: 'Ad unit not found' });
  assert.equal(f.calls.length, 1);
});

for (const [label, summary] of [['no app', { id: UNIT }], ['invalid JSON', '{']]) {
  test(`an ownership lookup answering with ${label} is refused`, async t => {
    const f = await fixture(t, { handler: () => json(summary) });
    const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`);
    assert.equal(r.status, 502); assert.equal(f.calls.length, 1);
  });
}

test('an ad unit update is forwarded byte-for-byte with the Management Key', async t => {
  const f = await fixture(t);
  // Unknown fields, spacing and number spelling must all survive.
  const body = `{ "id": "${UNIT}", "platform": "ANDROID", "package_name": "com.example.a",\n  "ad_network_settings": [{"APPLOVIN_NETWORK": {"ad_network_ad_units": [{"cpm": 1.50, "new_field": true}]}}] }`;
  const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 200);
  assert.equal(f.calls.length, 2);
  const post = f.calls[1];
  assert.equal(post.method, 'POST');
  assert.equal(post.url.href, `https://o.applovin.com/mediation/v1/ad_unit/${UNIT}`);
  assert.equal(Buffer.from(post.body).toString('utf8'), body);
  assert.deepEqual(post.headers, { 'Api-Key': 'real-management-secret', 'Content-Type': 'application/json' });
});

test('an update body without identity fields is forwarded', async t => {
  const f = await fixture(t);
  const body = '{"ad_network_settings":[]}';
  assert.equal((await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body })).status, 200);
  assert.equal(Buffer.from(f.calls[1].body).toString(), body);
});

// Each case would let a key update, through an in-scope path, a unit it cannot reach,
// or could be read differently by AppLovin. None may reach the update call.
for (const [label, body, status] of [
  ['another ad unit ID', JSON.stringify({ ...unit(UNIT, android), id: OTHER_UNIT }), 403],
  ['another package', JSON.stringify({ ...unit(UNIT, android), package_name: 'com.other.app' }), 403],
  ['another platform', JSON.stringify({ ...unit(UNIT, android), platform: 'ios' }), 403],
  ['a non-string ID', JSON.stringify({ id: 1 }), 403],
  ['a repeated ID', `{"id":"${UNIT}","id":"${OTHER_UNIT}"}`, 400],
  ['an ID repeated through an escape', `{"id":"${UNIT}","\u0069d":"${OTHER_UNIT}"}`, 400],
  ['ID spelled in capitals', `{"ID":"${OTHER_UNIT}"}`, 400],
  ['package_name spelled with a dash', '{"package-name":"com.other.app"}', 400],
  ['Platform capitalised', '{"Platform":"ios"}', 400],
  ['malformed JSON', '{not json', 400],
  ['an array', '[]', 400],
  ['an empty body', '', 400],
]) {
  test(`an update body with ${label} is refused before it is sent`, async t => {
    const f = await fixture(t);
    const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body });
    assert.equal(r.status, status); assert.equal(r.headers.get('x-proxy-error'), '1');
    assert.ok(f.calls.every(c => c.method === 'GET'));
  });
}

test('an update body over the request limit is refused with 413 before upstream', async t => {
  const f = await fixture(t, { maxRequestBytes: 64 });
  const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: 'x'.repeat(65) });
  assert.equal(r.status, 413); assert.equal(f.calls.length, 0);
});

for (const [label, body] of [
  ['with a Content-Length', () => Buffer.alloc(8 * 1024 * 1024, 120)],
  // Without a length the limit is only found while reading, the case that used to break the connection.
  ['streamed without a length', () => new ReadableStream({ start(c) { for (let i = 0; i < 128; i++) c.enqueue(new Uint8Array(64 * 1024).fill(120)); c.close(); } })],
]) {
  test(`a client sending an 8 MiB body ${label} still reads the 413`, { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: body(), duplex: 'half' });
    assert.equal(r.status, 413); assert.equal(f.calls.length, 0);
  });
}

test('a body that is not sent before the deadline is refused and not waited for', { timeout: 3000 }, async t => {
  const f = await fixture(t, { timeoutMs: 50, updateTimeoutMs: 100 });
  const started = Date.now();
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${f.base}/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', headers: { 'Api-Key': KEY, 'Content-Length': '1000' } },
      res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write('{"ad_network_settings":');  // and never the rest
  });
  assert.equal(status, 408);
  assert.ok(Date.now() - started < 2000);
  assert.equal(f.calls.length, 0);
});

test('an update has its own deadline and a timeout says to read back before retrying', async t => {
  const hang = (_url, opts) => (opts.method === 'POST'
    ? new Promise((_resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    : json(unit(UNIT, android)));
  const f = await fixture(t, { timeoutMs: 20, updateTimeoutMs: 150, handler: hang });
  const started = Date.now();
  const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: '{}' });
  assert.ok(Date.now() - started >= 140);
  assert.equal(r.status, 502); assert.match((await r.json()).error, /may have been applied.*read the ad unit back/);
  assert.equal(f.audits[0].upstream_status, null);
});

test('every update is audited with key label, ad unit, app, statuses and body hash, never the body', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ label: 'metica smartfloor', apps: [android] }) } });
  const body = '{"ad_network_settings":[{"cpm":"secret-looking-value"}]}';
  await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body });
  await f.send(`/mediation/v1/ad_unit/${OTHER_UNIT}`, { method: 'POST', body });
  await f.send(`/mediation/v1/ad_unit/${UNIT}`);  // reads are not audited
  assert.equal(f.audits.length, 2);
  assert.deepEqual({ ...f.audits[0], time: 'x' }, { time: 'x', event: 'ad_unit_update', key: 'metica smartfloor', ad_unit_id: UNIT,
    app: 'android/com.example.a', status: 200, upstream_status: 200, body_sha256: createHash('sha256').update(body).digest('hex') });
  assert.match(f.audits[0].time, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(f.audits[1].status, 403); assert.equal(f.audits[1].upstream_status, null); assert.equal(f.audits[1].app, 'android/com.other.app');
  assert.ok(!JSON.stringify(f.audits).includes('secret-looking-value') && !JSON.stringify(f.audits).includes(KEY));
});

test('a key without a label is audited by a short hash of the key', async t => {
  const f = await fixture(t);
  await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: '{}' });
  assert.equal(f.audits[0].key, `key-${createHash('sha256').update(KEY).digest('hex').slice(0, 12)}`);
});

for (const [label, extra] of [['revoked', { revoked: true }], ['expired', { expires_at: '2000-01-01T00:00:00Z' }]]) {
  test(`a ${label} key is refused on every mediation route without an upstream call`, async t => {
    const f = await fixture(t, { accessKeys: { [KEY]: entry(extra) } });
    for (const [method, path] of [['GET', '/mediation/v1/ad_units'], ['GET', `/mediation/v1/ad_unit/${UNIT}`],
      ['POST', `/mediation/v1/ad_unit/${UNIT}`], ['GET', `/mediation/v1/ad_unit_experiment/${UNIT}`]]) {
      const r = await f.send(path, { method, body: method === 'POST' ? '{}' : undefined });
      assert.equal(r.status, 401); assert.match((await r.json()).error, new RegExp(label));
    }
    assert.equal(f.calls.length, 0); assert.equal(f.audits.length, 0);
  });
}

for (const query of ['limit=10', 'offset=0', 'fields=bid_floors&limit=1']) {
  test(`the ad unit list refuses paging (${query}) because filtered pages could end early`, async t => {
    const f = await fixture(t);
    const r = await f.send(`/mediation/v1/ad_units?${query}`);
    assert.equal(r.status, 400); assert.equal(f.calls.length, 0);
  });
}

test('the experiment configuration is fetched after the ownership check', async t => {
  const f = await fixture(t);
  const r = await f.send(`/mediation/v1/ad_unit_experiment/${UNIT}`);
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ad_unit_id: UNIT, experiment: null });
  assert.equal(f.calls[1].url.href, `https://o.applovin.com/mediation/v1/ad_unit_experiment/${UNIT}`);
});

test('AppLovin throttling is relayed with Retry-After and no proxy marker', async t => {
  const f = await fixture(t, { handler: () => json({ message: 'slow down' }, 429, { 'retry-after': '60' }) });
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '60'); assert.equal(r.headers.get('x-proxy-error'), null);
});

test('a response that echoes the Management Key is refused', async t => {
  const f = await fixture(t, { handler: () => json({ message: 'bad key real-management-secret' }, 403) });
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 502); assert.ok(!(await r.text()).includes('real-management-secret'));
});

test('an ad unit request costs two mediation quota units, the list one', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ rate_limits: { mediation: { requests: 3, window_seconds: 60 } } }) } });
  const first = await f.send(`/mediation/v1/ad_unit/${UNIT}`);
  assert.equal(first.status, 200); assert.equal(first.headers.get('x-ratelimit-remaining'), '1');
  assert.equal((await f.send(`/mediation/v1/ad_unit/${UNIT}`)).status, 429);
  assert.equal((await f.send('/mediation/v1/ad_units')).status, 200);
  assert.equal((await f.send('/mediation/v1/ad_units')).status, 429);
});

test('mediation and reporting quotas are counted independently', async t => {
  const limits = { reporting: { requests: 1, window_seconds: 60 }, mediation: { requests: 2, window_seconds: 60 } };
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ rate_limits: limits }) },
    handler: url => (url.hostname === 'r.applovin.com' ? json({ results: [] }) : json([])) });
  assert.equal((await f.send('/maxReport?columns=package_name,platform')).status, 200);
  assert.equal((await f.send('/maxReport?columns=package_name,platform')).status, 429);
  assert.equal((await f.send('/mediation/v1/ad_units')).status, 200);
  assert.equal((await f.send('/mediation/v1/ad_units')).status, 200);
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 429); assert.ok(r.headers.get('retry-after'));
  assert.equal(f.calls.length, 3);
});

test('a base prefix is stripped and the AppLovin path follows it verbatim', async t => {
  const f = await fixture(t, { basePath: '/max-proxy/v1' });
  assert.equal((await f.send('/max-proxy/v1/mediation/v1/ad_units')).status, 200);
  assert.equal(f.calls[0].url.href, 'https://o.applovin.com/mediation/v1/ad_units');
});
