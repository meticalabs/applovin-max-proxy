import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createProxy, validateAccessKeys } from '../server.js';
import { quotaLimiter, ProxyError } from '../lib/policy.js';

const android = { platform: 'android', package_name: 'com.example.a' };
const ios = { platform: 'ios', package_name: 'com.example.a' };
const second = { platform: 'android', package_name: 'com.example.b' };
const stranger = { platform: 'android', package_name: 'com.other.app' };
const KEY = 'client-proxy-key-0123456789abcdef';
const OTHER = 'other-proxy-key-0123456789abcdef';
const COLUMNS = 'columns=day,package_name,platform,impressions';
const entry = (apps = [android], more = {}) => ({ apps, endpoints: ['GET /maxReport'], ...more });
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
const report = rows => json({ code: 200, count: rows.length, results: rows });
const raw = (body, type = 'application/json') => () => new Response(body, { headers: { 'content-type': type } });

async function fixture(t, { accessKeys = { [KEY]: entry() }, handler = () => report([android]), ...options } = {}) {
  const calls = [];
  const server = createProxy({ reportKey: 'real-report-secret', accessKeys,
    fetchImpl: async (url, opts) => { calls.push({ url, ...opts }); return handler(url, opts, calls); }, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path = `/maxReport?${COLUMNS}`, init = {}) => fetch(base + path, { ...init, headers: { 'Api-Key': KEY, ...init.headers } });
  return { server, base, get, calls };
}

for (const [label, config] of [
  ['legacy arrays', { [KEY]: ['com.example.a'] }], ['empty apps', { [KEY]: entry([]) }],
  ['unknown platform', { [KEY]: entry([{ ...android, platform: 'windows' }]) }],
  ['wildcard package', { [KEY]: entry([{ ...android, package_name: '*' }]) }],
  ['missing endpoint permissions', { [KEY]: { apps: [android] } }],
  ['a user-level report grant without its settings', { [KEY]: entry([android], { endpoints: ['GET /maxReport', 'GET /max/userAdRevenueReport'] }) }],
  ['an unlisted mediation grant', { [KEY]: entry([android], { endpoints: ['GET /mediation/v1/applications'] }) }],
  ['a literal ad-unit grant', { [KEY]: entry([android], { endpoints: ['POST /mediation/v1/ad_unit/0123456789abcdef'] }) }],
  ['a mediation POST on the list route', { [KEY]: entry([android], { endpoints: ['POST /mediation/v1/ad_units'] }) }],
  ['another reporting path', { [KEY]: entry([android], { endpoints: ['GET /newReportingApi'] }) }],
  ['a POST report grant', { [KEY]: entry([android], { endpoints: ['POST /maxReport'] }) }],
  ['a zero mediation quota', { [KEY]: entry([android], { rate_limits: { mediation: { requests: 0, window_seconds: 60 } } }) }],
  ['a store_id app field', { [KEY]: entry([{ ...ios, store_id: '12345' }]) }],
  ['invalid expiry', { [KEY]: entry([android], { expires_at: 'tomorrow' }) }],
  ['zero quota', { [KEY]: entry([android], { rate_limits: { reporting: { requests: 0, window_seconds: 60 } } }) }],
]) test(`configuration rejects ${label}`, () => assert.throws(() => validateAccessKeys(config)));

test('requires the Report Key, checks an optional Management Key and keeps proxy keys independent', () => {
  for (const options of [{ reportKey: '' }, { reportKey: undefined }, { reportKey: KEY }, { reportKey: ' report ' },
    { managementKey: '' }, { managementKey: ' management ' }, { managementKey: KEY }]) {
    assert.throws(() => createProxy({ accessKeys: { [KEY]: entry() }, reportKey: 'report', ...options }));
  }
  assert.doesNotThrow(() => createProxy({ accessKeys: { [KEY]: entry() }, reportKey: 'report' }));
  assert.doesNotThrow(() => createProxy({ accessKeys: { [KEY]: entry() }, reportKey: 'report', managementKey: 'management' }));
});

test('mediation grants need the Management Key at load and at reload', () => {
  const mediation = { [KEY]: entry([android], { endpoints: ['GET /maxReport', 'GET /mediation/v1/ad_units'] }) };
  assert.doesNotThrow(() => validateAccessKeys(mediation));
  assert.throws(() => createProxy({ accessKeys: mediation, reportKey: 'report' }), /Management Key/);
  assert.throws(() => createProxy({ accessKeys: { [KEY]: entry() }, reportKey: 'report' }).replaceAccessKeys(mediation), /Management Key/);
  assert.doesNotThrow(() => createProxy({ accessKeys: mediation, reportKey: 'report', managementKey: 'management' }));
});

test('health is unauthenticated, mounted under the constant base prefix', async t => {
  const f = await fixture(t, { basePath: '/max-proxy/v1' });
  const r = await fetch(f.base + '/max-proxy/v1/_proxy/health');
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { status: 'ok' });
  assert.equal((await f.get('/_proxy/health')).status, 404);
  assert.equal((await f.get('/max-proxy/v1/_proxy/unknown')).status, 404);
  assert.equal(f.calls.length, 0);
});

test('query and header authentication produce the same report; header wins', async t => {
  const f = await fixture(t);
  const a = await fetch(f.base + `/maxReport?api_key=${KEY}&${COLUMNS}`);
  const b = await f.get(`/maxReport?api_key=unknown&${COLUMNS}`);
  assert.equal(a.status, 200); assert.equal(await a.text(), await b.text());
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url.href, f.calls[1].url.href);
});

test('every upstream call is a GET of the fixed report URL with only the Report Key', async t => {
  const f = await fixture(t);
  await fetch(f.base + `/maxReport?api_key=${KEY}&${COLUMNS}`, { headers: { 'content-type': 'text/plain', accept: 'text/csv', authorization: 'private' } });
  await f.get();
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) {
    assert.equal(call.url.origin + call.url.pathname, 'https://r.applovin.com/maxReport');
    assert.equal(call.method, 'GET');
    assert.equal(call.body, undefined);
    assert.equal(call.headers, undefined);
    assert.deepEqual(call.url.searchParams.getAll('api_key'), ['real-report-secret']);
  }
});

for (const [label, key, extra] of [['missing', null, {}], ['unknown', 'no', {}], ['revoked', KEY, { revoked: true }], ['expired', KEY, { expires_at: '2000-01-01T00:00:00Z' }]]) {
  test(`401 distinguishes ${label} keys`, async t => {
    const f = await fixture(t, { accessKeys: { [KEY]: entry([android], extra) } });
    const r = await fetch(f.base + `/maxReport?${COLUMNS}`, { headers: key ? { 'Api-Key': key } : {} });
    assert.equal(r.status, 401); assert.equal(r.headers.get('x-proxy-error'), '1');
    assert.match((await r.json()).error, new RegExp(label)); assert.equal(f.calls.length, 0);
  });
}

for (const path of ['/mediation/v1/ad_units', '/mediation/v1/ad_unit/a', '/mediation/v1/ad_unit_experiment/a', '/%6dediation/v1/ad_units',
  '/max/userAdRevenueReport', '/newReportingApi', '/maxReport/', '/%6daxReport', '/maxreport']) {
  test(`only /maxReport is served: ${path} is denied without an upstream call`, async t => {
    const f = await fixture(t);
    const r = await f.get(`${path}?${COLUMNS}`);
    assert.equal(r.status, 403); assert.equal(r.headers.get('x-proxy-error'), '1'); assert.equal(f.calls.length, 0);
  });
}

for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) test(`${method} never reaches upstream`, async t => {
  const f = await fixture(t); assert.equal((await f.get(undefined, { method })).status, 403); assert.equal(f.calls.length, 0);
});

test('portfolio request injects all app values and rebuilds the query in order', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry([android, second, ios, { ...second, platform: 'ios' }]) }, handler: () => report([android, second, ios]) });
  const r = await f.get('/maxReport?columns=day,package_name,platform,impressions&start=2000-01-01&end=2100-01-01&sort_day=ASC&having=x%20%3E%201&filter_country=a+b&format=json&limit=5&offset=1&not_zero=1');
  assert.equal(r.status, 200); assert.equal((await r.json()).results.length, 3);
  assert.equal(f.calls[0].url.search, '?columns=day%2Cpackage_name%2Cplatform%2Cimpressions&start=2000-01-01&end=2100-01-01&sort_day=ASC' +
    '&having=x%20%3E%201&filter_country=a%20b&format=json&limit=5&offset=1&not_zero=1' +
    '&filter_platform=android%2Cios&filter_package_name=com.example.a%2Ccom.example.b&api_key=real-report-secret');
});

test('supplied scope filters are forwarded as their checked, normalized values', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry([android, second]) }, handler: () => report([android]) });
  assert.equal((await f.get(`/maxReport?filter_platform=ANDROID&filter_package_name=com.example.a,com.example.a&${COLUMNS}`)).status, 200);
  const sent = f.calls[0].url.searchParams;
  assert.equal(sent.get('filter_platform'), 'android');
  assert.equal(sent.get('filter_package_name'), 'com.example.a');
});

for (const query of ['filter_package_name=com.other.app', 'filter_platform=ios', 'filter_package_name=com.example.a,com.other.app', 'filter_package_name=*', 'filter_platform=android,ios', 'filter_package_name=']) {
  test(`outside reporting scope never reaches upstream: ${query}`, async t => {
    const f = await fixture(t); const r = await f.get(`/maxReport?${query}&${COLUMNS}`);
    assert.equal(r.status, 403); assert.equal(f.calls.length, 0);
  });
}

test('explicit cross-pair combinations are denied before forwarding', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry([android, { ...second, platform: 'ios' }]) } });
  assert.equal((await f.get(`/maxReport?filter_platform=ios&filter_package_name=com.example.a&${COLUMNS}`)).status, 403);
  assert.equal(f.calls.length, 0);
});

test('one explicit selector narrows injected values to compatible app pairs', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry([android, { ...second, platform: 'ios' }]) } });
  assert.equal((await f.get(`/maxReport?filter_package_name=com.example.a&${COLUMNS}`)).status, 200);
  assert.equal(f.calls[0].url.searchParams.get('filter_platform'), 'android');
});

for (const query of ['', 'columns=day,impressions', 'columns=day,package_name,impressions', 'columns=day,platform,impressions', 'columns=day,Package_Name,platform']) {
  test(`columns without package_name and platform are rejected before forwarding: "${query}"`, async t => {
    const f = await fixture(t);
    const r = await f.get('/maxReport' + (query ? '?' + query : ''));
    assert.equal(r.status, 400); assert.match((await r.json()).error, /package_name and platform/); assert.equal(f.calls.length, 0);
  });
}

for (const [label, suffix] of [
  ['an unsupported parameter', 'unknown=1'],
  ['a repeated parameter', 'format=json&format=csv'],
  ['a repeated scope filter', 'filter_package_name=com.example.a&filter_package_name=com.example.a'],
  ['an uppercase parameter name', 'Format=json'],
  ['a parameter without a value separator', 'not_zero'],
  ['an empty parameter', 'format=json&&limit=1'],
  ['a malformed percent escape', 'having=%zz'],
  ['an encoding that is not UTF-8', 'having=%ff'],
  ['an encoded control character', 'having=a%0Ab'],
  ['a value with an unencoded reserved character', 'having=a;b'],
  ['an invalid date', 'start=2026-1-1'],
  ['an unknown format', 'format=xml'],
  ['a non-numeric limit', 'limit=ten'],
  ['an invalid sort direction', 'sort_day=UP'],
  ['an invalid not_zero value', 'not_zero=2'],
  ['a duplicate query key', `api_key=${KEY}&api_key=${OTHER}`],
]) test(`query validation rejects ${label} before forwarding`, async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry(), [OTHER]: entry() } });
  const r = await f.get(`/maxReport?${COLUMNS}&${suffix}`);
  assert.equal(r.status, 400); assert.equal(r.headers.get('x-proxy-error'), '1'); assert.equal(f.calls.length, 0);
});

test('JSON backstop filters package AND platform without losing integer or decimal precision', async t => {
  const body = '{"code":200,"count":3,"extra":"kept","results":[{"platform":"android","package_name":"com.example.a","large_id":9007199254740993,"value":0.1234567890123456789},{"platform":"ios","package_name":"com.example.a"},{"platform":"android","package_name":"com.other.app"}]}';
  const f = await fixture(t, { handler: raw(body) });
  const r = await f.get(); const text = await r.text();
  assert.equal(r.status, 200); assert.equal(JSON.parse(text).count, 1); assert.equal(JSON.parse(text).extra, 'kept');
  assert.ok(text.includes('9007199254740993')); assert.ok(text.includes('0.1234567890123456789'));
  assert.equal(JSON.parse(text).results[0].platform, 'android');
});

test('native JSON bytes are unchanged when no rows need filtering', async t => {
  const body = ' { "code" : 200, "results" : [{"package_name":"com.example.a","platform":"Android","impressions":42}], "count":1 }\n';
  const f = await fixture(t, { handler: raw(body) });
  assert.equal(await (await f.get()).text(), body);
});

test('mixed-platform portfolio rows are isolated by exact pairs', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry([android, { ...second, platform: 'ios' }]) },
    handler: () => report([android, ios, second, { ...second, platform: 'ios' }]) });
  const r = await f.get();
  assert.deepEqual((await r.json()).results, [android, { ...second, platform: 'ios' }]);
});

for (const [label, body, type] of [
  ['a JSON row without platform', '{"code":200,"count":1,"results":[{"package_name":"com.example.a","impressions":1}]}', 'application/json'],
  ['a JSON row without package_name', '{"code":200,"count":1,"results":[{"platform":"android","impressions":1}]}', 'application/json'],
  ['a JSON row with a non-text platform', '{"code":200,"count":1,"results":[{"package_name":"com.example.a","platform":1}]}', 'application/json'],
  ['a JSON row that repeats a field', '{"code":200,"count":1,"results":[{"package_name":"com.example.a","platform":"android","platform":"ios"}]}', 'application/json'],
  ['a JSON body without results', '{"code":200,"count":0}', 'application/json'],
  ['a JSON array body', '[{"package_name":"com.example.a","platform":"android"}]', 'application/json'],
  ['a CSV body without a platform column', 'Day,Package_name,Impressions\r\n2026-01-01,com.example.a,1\r\n', 'text/csv'],
  ['a CSV body without a package_name column', 'Day,Platform,Impressions\r\n2026-01-01,android,1\r\n', 'text/csv'],
  ['a CSV body that repeats a heading', 'Package_name,Platform,PLATFORM\r\ncom.example.a,android,ios\r\n', 'text/csv'],
  ['a CSV row with an extra field', 'Day,Package_name,Platform\r\n2026-01-01,com.example.a,android,extra\r\n', 'text/csv'],
]) test(`rows that cannot be attributed to an app are refused: ${label}`, async t => {
  const f = await fixture(t, { handler: raw(body, type) });
  const r = await f.get();
  assert.equal(r.status, 502); assert.equal(r.headers.get('x-proxy-error'), '1');
});

test('CSV backstop preserves casing, quoted newlines, escaped quotes and decimal bytes', async t => {
  const header = 'Day,Package_name,Platform,Name,Revenue\r\n';
  const row = '2026-01-01,com.example.a,android,"a,""b""\nline",0.1234567890123456789\r\n';
  const f = await fixture(t, { handler: raw(header + row + '2026-01-01,com.example.a,ios,secret,42\r\n', 'text/csv') });
  const r = await f.get(`/maxReport?${COLUMNS}&format=csv`);
  assert.equal(r.headers.get('content-type'), 'text/csv'); assert.equal(await r.text(), header + row);
});

for (const [label, body, type] of [['bad JSON', '{oops', 'application/json'], ['incomplete CSV', 'Package_name,Platform\n"oops', 'text/csv'], ['HTML success', '<html>secret</html>', 'text/html']]) {
  test(`unverifiable success response is blocked: ${label}`, async t => {
    const f = await fixture(t, { handler: raw(body, type) });
    assert.equal((await f.get()).status, 502);
  });
}

for (const status of [400, 401, 403, 429, 500, 503]) test(`upstream ${status} retains its native status/body and Retry-After`, async t => {
  const body = JSON.stringify({ native: 'unchanged', status });
  const f = await fixture(t, { handler: () => new Response(body, { status, headers: { 'content-type': 'application/json', 'retry-after': '17' } }) });
  const r = await f.get(); assert.equal(r.status, status); assert.equal(await r.text(), body); assert.equal(r.headers.get('retry-after'), '17'); assert.equal(r.headers.get('x-proxy-error'), null);
});

test('protects the Report Key in error bodies and headers', async t => {
  const f = await fixture(t, { handler: () => new Response(JSON.stringify({ error: 'real-report-secret' }), { status: 400, headers: { 'content-type': 'application/json', location: 'https://example.invalid/real-report-secret' } }) });
  const r = await f.get(); assert.equal(r.status, 502); assert.ok(!(await r.text()).includes('real-report-secret'));
  assert.ok(!JSON.stringify([...r.headers]).includes('real-report-secret'));
});

test('secret echo split across upstream chunks is withheld before any bytes are sent', async t => {
  const f = await fixture(t, { handler: () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('real-report-')); c.enqueue(Buffer.from('secret')); c.close(); } }), { status: 400 }) });
  const r = await f.get(); assert.equal(r.status, 502); assert.ok(!(await r.text()).includes('real-report'));
});

test('response buffer is bounded', async t => {
  const f = await fixture(t, { maxResponseBytes: 4 }); assert.equal((await f.get()).status, 502);
});

test('per-key reporting quotas are independent of other consumers', async t => {
  let time = 0;
  const limited = entry([android], { rate_limits: { reporting: { requests: 1, window_seconds: 60 } } });
  const f = await fixture(t, { accessKeys: { [KEY]: limited, [OTHER]: limited }, now: () => time });
  const r = await f.get(); assert.equal(r.headers.get('x-ratelimit-remaining'), '0');
  const throttled = await f.get(); assert.equal(throttled.status, 429); assert.equal(throttled.headers.get('retry-after'), '60');
  assert.equal((await f.get(undefined, { headers: { 'Api-Key': OTHER } })).status, 200);
  time = 60_000; assert.equal((await f.get()).status, 200);
});

test('quota limiter uses a rolling window per key', () => {
  let time = 0; const take = quotaLimiter(() => time); const limit = { requests: 2, windowMs: 1000 };
  assert.equal(take('a', limit), '1'); assert.equal(take('a', limit), '0');
  assert.throws(() => take('a', limit), e => e instanceof ProxyError && e.status === 429);
  assert.equal(take('b', limit), '1');
  time = 1000; assert.equal(take('a', limit), '1');
});

test('atomic reload revokes immediately, rejects invalid configs and retains quota history', async t => {
  const f = await fixture(t); assert.equal((await f.get()).status, 200);
  assert.throws(() => f.server.replaceAccessKeys({ [KEY]: ['legacy'] }));
  assert.throws(() => f.server.replaceAccessKeys({ [KEY]: entry([android], { endpoints: ['GET /mediation/v1/ad_units'] }) }));
  assert.equal((await f.get()).status, 200);
  f.server.replaceAccessKeys({ [KEY]: entry([android], { revoked: true }) });
  const r = await f.get(); assert.equal(r.status, 401); assert.match((await r.json()).error, /revoked/);
  assert.equal(f.calls.length, 2);
});

test('duplicate Api-Key headers are rejected', async t => {
  const f = await fixture(t);
  const status = await new Promise((resolve, reject) => {
    const req = http.get(f.base + `/maxReport?${COLUMNS}`, { headers: { 'Api-Key': [KEY, OTHER] } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
  });
  assert.equal(status, 400); assert.equal(f.calls.length, 0);
});

test('UTF-8 BOM and quoted CSV header are preserved while filtering', async t => {
  const csv = '﻿"Package_name",Platform,Value\r\ncom.example.a,android,1\r\ncom.example.a,ios,2\r\n';
  const f = await fixture(t, { handler: raw(csv, 'text/csv') });
  const response = await f.get(`/maxReport?${COLUMNS}&format=csv`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(csv.split('\r\n').slice(0, 2).join('\r\n') + '\r\n'));
});

test('JSON-escaped secrets are blocked even alongside malformed URL escapes', async t => {
  const f = await fixture(t, { handler: () => new Response('{"error":"\\u0072eal-report-secret","message":"100%"}', { status: 400 }) });
  assert.equal((await f.get()).status, 502);
});

test('URL-escaped credentials cannot hide alongside a literal percent sign', async t => {
  for (const encoded of ['%72eal-report-secret', '%252572eal-report-secret']) {
    const f = await fixture(t, { handler: () => new Response(JSON.stringify({ error: encoded, message: '100%' }), { status: 400 }) });
    assert.equal((await f.get()).status, 502);
  }
});
