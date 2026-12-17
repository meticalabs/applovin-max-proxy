import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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
  const server = createProxy({ reportKey: 'real-report-secret', managementKey: 'real-management-secret', accessKeys,
    fetchImpl: async (url, opts) => { calls.push({ url, ...opts }); return handler(url, opts, calls); }, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (path, init = {}) => fetch(base + path, { ...init, headers: { 'Api-Key': KEY, ...init.headers } });
  return { server, base, send, calls };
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

test('a malformed update body is still forwarded for AppLovin to reject', async t => {
  const f = await fixture(t, { handler: (_url, opts) => (opts.method === 'POST' ? json({ message: 'bad body' }, 400) : json(unit(UNIT, android))) });
  const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: '{not json' });
  assert.equal(r.status, 400); assert.equal(r.headers.get('x-proxy-error'), null);
  assert.deepEqual(await r.json(), { message: 'bad body' });
  assert.equal(Buffer.from(f.calls[1].body).toString(), '{not json');
});

test('an update body over the request limit is refused with 413', async t => {
  const f = await fixture(t, { maxRequestBytes: 64 });
  const r = await f.send(`/mediation/v1/ad_unit/${UNIT}`, { method: 'POST', body: 'x'.repeat(65) });
  assert.equal(r.status, 413); assert.equal(f.calls.length, 0);
});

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
