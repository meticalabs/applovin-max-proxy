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
// AppLovin's list paging: up to `limit` units from `offset`, and every unit without `limit`.
const pagedList = units => url => {
  const offset = Number(url.searchParams.get('offset') ?? 0);
  return json(units.slice(offset, url.searchParams.has('limit') ? offset + Number(url.searchParams.get('limit')) : undefined));
};
const defaultHandler = (url, opts) => {
  const id = url.pathname.split('/').pop();
  if (url.pathname === '/mediation/v1/ad_units') return pagedList(Object.values(account))(url);
  if (!account[id]) return json({ message: 'Ad unit does not exist' }, 400);
  if (opts.method === 'POST') return json(account[id]);
  if (url.pathname.startsWith('/mediation/v1/ad_unit_experiment/')) return json({ ad_unit_id: id, experiment: null });
  return json(url.search ? { ...account[id], ad_network_settings: [] } : account[id]);
};
const onePage = body => url => json(url.searchParams.get('offset') === '0' ? body : '[]');
const manyUnits = count => Array.from({ length: count }, (_, i) => unit(`unit${String(i).padStart(8, '0')}`, i % 2 ? stranger : android));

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
  assert.equal(f.calls.length, 2);
  const [call] = f.calls;
  assert.equal(call.url.href, 'https://o.applovin.com/mediation/v1/ad_units?fields=ad_network_settings,bid_floors&limit=100&offset=0');
  assert.equal(call.method, 'GET');
  assert.deepEqual(call.headers, { 'Api-Key': 'real-management-secret' });
  assert.equal(r.headers.get('x-ratelimit-remaining'), '998');
});

test('an unfiltered ad unit list is byte-identical; platform is part of the scope', async t => {
  const body = `[ ${JSON.stringify(unit(UNIT, android))} ,\n${JSON.stringify(unit(OTHER_UNIT, ios))} ]`;
  const both = await fixture(t, { accessKeys: { [KEY]: entry({ apps: [android, ios] }) }, handler: onePage(body) });
  assert.equal(await (await both.send('/mediation/v1/ad_units')).text(), body);
  const androidOnly = await fixture(t, { handler: onePage(body) });
  assert.deepEqual((await (await androidOnly.send('/mediation/v1/ad_units')).json()).map(u => u.platform), ['android']);
});

test('ad units without an app are dropped from the list', async t => {
  const f = await fixture(t, { handler: onePage(JSON.stringify([unit(UNIT, android), { id: OTHER_UNIT, platform: 'android' }])) });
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
  assert.equal(f.calls[0].url.href, 'https://o.applovin.com/mediation/v1/ad_units?fields=bid_floors&limit=100&offset=0');
});

for (const [count, offsets] of [[0, [0]], [99, [0, 99]], [100, [0, 100]], [250, [0, 100, 200, 250]]]) {
  test(`a list of ${count} ad units is read until an empty AppLovin page (offsets ${offsets}) and returned as one filtered array`, async t => {
    const units = manyUnits(count);
    const f = await fixture(t, { handler: pagedList(units) });
    const r = await f.send('/mediation/v1/ad_units?fields=bid_floors');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), units.filter(u => u.platform === android.platform && u.package_name === android.package_name));
    assert.deepEqual(f.calls.map(c => c.url.href),
      offsets.map(offset => `https://o.applovin.com/mediation/v1/ad_units?fields=bid_floors&limit=100&offset=${offset}`));
    assert.equal(r.headers.get('x-ratelimit-remaining'), String(1000 - offsets.length));
  });
}

test('a list of several pages with nothing removed returns the units of every page', async t => {
  const units = manyUnits(150);
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ apps: [android, stranger] }) }, handler: pagedList(units) });
  assert.deepEqual(await (await f.send('/mediation/v1/ad_units')).json(), units);
});

test('a list that runs out of mediation quota part-way returns 429 and no ad units', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ rate_limits: { mediation: { requests: 2, window_seconds: 60 } } }) },
    handler: pagedList(manyUnits(250)) });
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 429); assert.equal(r.headers.get('x-proxy-error'), '1'); assert.ok(r.headers.get('retry-after'));
  assert.deepEqual(await r.json(), { error: 'Proxy quota exceeded' });
  assert.equal(f.calls.length, 2);
});

test('an AppLovin error on a later page is returned as it is, without the earlier pages', async t => {
  const list = pagedList(manyUnits(150));
  const f = await fixture(t, { handler: url => (url.searchParams.get('offset') === '100' ? json({ message: 'server error' }, 500) : list(url)) });
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 500); assert.equal(r.headers.get('x-proxy-error'), null);
  assert.deepEqual(await r.json(), { message: 'server error' });
});

test('an AppLovin page longer than the requested limit is refused', async t => {
  const units = manyUnits(150);
  const f = await fixture(t, { handler: url => json(units.slice(Number(url.searchParams.get('offset') ?? 0))) });
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 502); assert.equal(r.headers.get('x-proxy-error'), '1');
});

test('paging stops at the response limit when AppLovin ignores offset', async t => {
  const page = JSON.stringify(manyUnits(100));
  const f = await fixture(t, { maxResponseBytes: 3 * Buffer.byteLength(page), handler: () => json(page) });
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 502); assert.equal(r.headers.get('x-proxy-error'), '1');
  assert.equal(f.calls.length, 4);
});

test('paging stops at the deadline when AppLovin ignores offset', { timeout: 3000 }, async t => {
  const page = JSON.stringify(manyUnits(100));
  const f = await fixture(t, { timeoutMs: 100, handler: async (_url, opts) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    opts.signal.throwIfAborted();
    return json(page);
  } });
  const started = Date.now();
  const r = await f.send('/mediation/v1/ad_units');
  assert.equal(r.status, 502); assert.match((await r.json()).error, /timeout/);
  assert.ok(Date.now() - started < 2000);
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

test('an unknown ad unit returns AppLovin\'s own 400 without the proxy marker', async t => {
  const f = await fixture(t);
  const r = await f.send('/mediation/v1/ad_unit/0000000000000000', { method: 'POST', body: '{"ad_network_settings":[]}' });
  assert.equal(r.status, 400); assert.equal(r.headers.get('x-proxy-error'), null);
  assert.deepEqual(await r.json(), { message: 'Ad unit does not exist' });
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
    assert.doesNotMatch((await r.json()).error, /may have been applied/);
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

const stalledAnswer = opts => new Response(new ReadableStream({ start(stream) {
  stream.enqueue(new TextEncoder().encode('{"id":'));
  opts.signal.addEventListener('abort', () => stream.error(new Error('aborted')));
} }), { status: 200, headers: { 'content-type': 'application/json' } });
for (const [label, answer, options] of [
  ['stalls past the deadline', stalledAnswer, { updateTimeoutMs: 100 }],
  ['exceeds the response limit', () => json({ ...unit(UNIT, android), notes: 'x'.repeat(2000) }), { maxResponseBytes: 1000 }],
  ['echoes the Management Key', () => json({ message: 'bad key real-management-secret' }), {}],
  ['is a redirect', () => new Response(null, { status: 302, headers: { location: 'https://example.com/' } }), {}],
]) {
  test(`an update whose AppLovin answer ${label} is refused with the read-back warning`, { timeout: 3000 }, async t => {
    const f = await fixture(t, { ...options, handler: (_url, opts) => (opts.method === 'POST' ? answer(opts) : json(unit(UNIT, android))) });
    const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 502); assert.equal(r.headers.get('x-proxy-error'), '1');
    assert.match((await r.json()).error, /may have been applied.*read the ad unit back/);
  });
}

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

test('an ad unit request costs two mediation quota units, the list one per AppLovin page', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ rate_limits: { mediation: { requests: 4, window_seconds: 60 } } }) } });
  const first = await f.send(`/mediation/v1/ad_unit/${UNIT}`);
  assert.equal(first.status, 200); assert.equal(first.headers.get('x-ratelimit-remaining'), '2');
  const list = await f.send('/mediation/v1/ad_units');
  assert.equal(list.status, 200); assert.equal(list.headers.get('x-ratelimit-remaining'), '0');
  assert.equal((await f.send(`/mediation/v1/ad_unit/${UNIT}`)).status, 429);
  assert.equal((await f.send('/mediation/v1/ad_units')).status, 429);
  assert.equal(f.calls.length, 4);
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
  assert.equal(f.calls[0].url.href, 'https://o.applovin.com/mediation/v1/ad_units?limit=100&offset=0');
});
