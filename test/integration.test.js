// End-to-end tests of every endpoint: the real server.js process, started with a config
// file and environment variables, against a local HTTP server that stands in for AppLovin.
// All keys, apps, ad units and users are synthetic. AppLovin itself is never contacted.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPORT_KEY = 'mock-applovin-report-key';
const MANAGEMENT_KEY = 'mock-applovin-management-key';
const SHARED = 'shared-proxy-key-0123456789abcdef';
const REPORT_ONLY = 'report-only-proxy-key-0123456789abcdef';
const REVOKED = 'revoked-proxy-key-0123456789abcdef';
const android = { platform: 'android', package_name: 'com.example.game' };
const ios = { platform: 'ios', package_name: 'com.example.game' };
const stranger = { platform: 'android', package_name: 'com.stranger.game' };
const ANDROID_UNIT = 'aaaaaaaaaaaaaaaa';
const IOS_UNIT = 'bbbbbbbbbbbbbbbb';
const STRANGER_UNIT = 'cccccccccccccccc';
const DATE = '2026-12-01';

const accessKeys = {
  [SHARED]: {
    label: 'shared', apps: [android, ios],
    endpoints: ['GET /maxReport', 'GET /max/userAdRevenueReport', 'GET /mediation/v1/ad_units', 'GET /mediation/v1/ad_unit/{id}',
      'POST /mediation/v1/ad_unit/{id}', 'GET /mediation/v1/ad_unit_experiment/{id}'],
    user_level_report: [
      { app: android, ad_unit_ids: [ANDROID_UNIT], columns: ['Ad Unit ID', 'User Id', 'Impressions', 'Revenue'] },
      { app: ios, ad_unit_ids: [IOS_UNIT], columns: ['Ad Unit ID', 'Revenue'], impression_columns: ['Date', 'Ad Unit ID', 'Country', 'Revenue'] },
    ],
  },
  [REPORT_ONLY]: { apps: [android], endpoints: ['GET /maxReport'] },
  [REVOKED]: { apps: [android], endpoints: ['GET /maxReport'], revoked: true },
};

// Loaded into the proxy process before server.js. Sends each request for an AppLovin host to
// the mock, naming the intended host in a header. Any other host fails.
const redirect = `
  const realFetch = globalThis.fetch;
  const hosts = ['r.applovin.com', 'o.applovin.com', 'storage.googleapis.com'];
  globalThis.fetch = (input, options) => {
    const url = new URL(input);
    if (url.protocol !== 'https:' || !hosts.includes(url.host)) throw new Error('Unexpected upstream host');
    return realFetch(process.env.MOCK_APPLOVIN + url.pathname + url.search, { ...options, headers: { ...options.headers, 'x-mock-host': url.host } });
  };`;

let mock, child, directory, base, output = '';
let calls, units, failure;

function mockApplovin(req, res, body) {
  const url = new URL(req.url, 'http://mock');
  const host = req.headers['x-mock-host'];
  const send = (status, type, data, headers = {}) => { res.writeHead(status, { 'Content-Type': type, ...headers }); res.end(data); };
  const json = (status, value, headers) => send(status, 'application/json', JSON.stringify(value), headers);
  calls.push({ method: req.method, host, path: url.pathname, query: url.searchParams, body });
  if (failure) return json(failure, { error: 'mock failure' }, { 'Retry-After': '17' });

  if (host === 'r.applovin.com') {
    if (url.searchParams.get('api_key') !== REPORT_KEY) return json(403, { error: 'bad report key' });
    if (url.pathname === '/maxReport') {
      // Also returns an app the caller did not ask for, so the proxy's own filter is exercised.
      const rows = [android, ios, stranger].map((app, i) => ({ day: DATE, ...app, impressions: i + 1 }));
      if (url.searchParams.get('format') === 'csv') {
        return send(200, 'text/csv', ['Day,Package_Name,Platform,Impressions', ...rows.map(r => `${r.day},${r.package_name},${r.platform},${r.impressions}`)].join('\n') + '\n');
      }
      return json(200, { code: 200, count: rows.length, results: rows });
    }
    if (url.pathname === '/max/userAdRevenueReport') {
      const name = `${url.searchParams.get('platform')}-${url.searchParams.get('aggregated')}.csv`;
      return json(200, { status: 200, ad_revenue_report_url: `https://storage.googleapis.com/applovin-externalreports/${name}?X-Goog-Signature=mock-signature` });
    }
  }
  if (host === 'storage.googleapis.com') {
    const [, platform, aggregated] = /\/(android|ios)-(true|false)\.csv$/.exec(url.pathname);
    const unit = platform === 'ios' ? IOS_UNIT : ANDROID_UNIT;
    return send(200, 'binary/octet-stream', aggregated === 'true'
      ? `Ad Unit ID,Waterfall,Placement,IDFA,IDFV,User ID,Revenue,Impressions\n${unit},Default,menu,,,${platform}-user,0.5,2\n`
      : `Date,Ad Unit ID,Ad Unit Name,Waterfall,Ad Format,Placement,Country,Device Type,IDFA,IDFV,User ID,Revenue, Ad Placement\n${DATE} 10:00:00.5,${unit},inter,Default,INTER,menu,vn,PHONE,,,${platform}-user,0.25,x\n`);
  }
  if (host === 'o.applovin.com') {
    if (req.headers['api-key'] !== MANAGEMENT_KEY) return json(403, { error: 'bad management key' });
    if (url.pathname === '/mediation/v1/ad_units') return json(200, Object.values(units));
    const [, kind, id] = /^\/mediation\/v1\/(ad_unit|ad_unit_experiment)\/(\w+)$/.exec(url.pathname) ?? [];
    if (kind && !units[id]) return json(404, { error: 'unknown ad unit' });
    if (kind === 'ad_unit_experiment') return json(200, { id, experiment: 'mock-experiment' });
    if (kind) {
      if (req.method === 'POST') units[id] = { ...units[id], ...JSON.parse(body) };
      return json(200, units[id]);
    }
  }
  return json(404, { error: 'not mocked' });
}

before(async () => {
  mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    mockApplovin(req, res, Buffer.concat(chunks).toString());
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  directory = await mkdtemp(join(tmpdir(), 'max-proxy-integration-'));
  const config = join(directory, 'access-keys.json');
  await writeFile(config, JSON.stringify(accessKeys), { mode: 0o600 });
  const env = { PATH: process.env.PATH, APPLOVIN_REPORT_KEY: REPORT_KEY, APPLOVIN_MANAGEMENT_KEY: MANAGEMENT_KEY, ACCESS_KEYS_FILE: config,
    HOST: '127.0.0.1', PORT: String(port), BASE_PATH: '/max-proxy/v1', MOCK_APPLOVIN: `http://127.0.0.1:${mock.address().port}` };
  // Lets the coverage run include the proxy process.
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(redirect)}`,
    fileURLToPath(new URL('../server.js', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  await waitForOutput('Listening on port');
  base = `http://127.0.0.1:${port}/max-proxy/v1`;
});

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
  if (mock) { mock.closeAllConnections(); mock.close(); }
  if (directory) await rm(directory, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  failure = null;
  units = Object.fromEntries([[ANDROID_UNIT, android], [IOS_UNIT, ios], [STRANGER_UNIT, stranger]]
    .map(([id, app]) => [id, { id, name: `unit-${id[0]}`, ...app, bid_floors: [] }]));
});

async function waitForOutput(text) {
  for (let i = 0; i < 100 && !output.includes(text); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(output.includes(text), `proxy did not print: ${text}`);
}
const request = (path, { key = SHARED, ...options } = {}) =>
  fetch(base + path, { ...options, headers: { ...(key && { 'Api-Key': key }), ...options.headers } });
async function assertRefused(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('x-proxy-error'), '1');
  await response.body.cancel();
}

const REPORT = '/maxReport?columns=day,package_name,platform,impressions';
const userLevel = (app, more = '') => `/max/userAdRevenueReport?date=${DATE}&platform=${app.platform}&application=${app.package_name}${more}`;
const update = value => ({ method: 'POST', body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } });
// Every route the proxy serves, as the shared key may call it.
const ENDPOINTS = [
  ['GET /maxReport', REPORT],
  ['GET /max/userAdRevenueReport', userLevel(android)],
  ['GET /mediation/v1/ad_units', '/mediation/v1/ad_units'],
  ['GET /mediation/v1/ad_unit/{id}', `/mediation/v1/ad_unit/${ANDROID_UNIT}`],
  ['POST /mediation/v1/ad_unit/{id}', `/mediation/v1/ad_unit/${ANDROID_UNIT}`, update({ id: ANDROID_UNIT, ...android })],
  ['GET /mediation/v1/ad_unit_experiment/{id}', `/mediation/v1/ad_unit_experiment/${ANDROID_UNIT}`],
];

test('health needs no key', async () => {
  const r = await request('/_proxy/health', { key: null });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { status: 'ok' });
});

for (const [name, path, options] of ENDPOINTS) {
  test(`${name} succeeds, and refuses missing, unknown and revoked keys before AppLovin`, async () => {
    const r = await request(path, options);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(!text.includes(REPORT_KEY) && !text.includes(MANAGEMENT_KEY) && !text.includes('mock-signature'));
    assert.ok(calls.length > 0);
    calls.length = 0;
    for (const key of [null, 'unknown-proxy-key-0123456789abcdef', REVOKED]) await assertRefused(await request(path, { ...options, key }), 401);
    assert.equal(calls.length, 0);
  });

  test(`${name} passes on AppLovin throttling`, async () => {
    failure = 429;
    const r = await request(path, options);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '17');
    assert.equal(r.headers.get('x-proxy-error'), null);
    await r.body.cancel();
  });

  if (name !== 'GET /maxReport') test(`${name} is refused for a key without that grant`, async () => {
    await assertRefused(await request(path, { ...options, key: REPORT_ONLY }), 403);
    assert.equal(calls.length, 0);
  });
}

test('/maxReport returns both platforms for one key, without other apps, as JSON and CSV', async () => {
  const report = await (await request(REPORT)).json();
  assert.deepEqual(report, { code: 200, count: 2, results: [
    { day: DATE, ...android, impressions: 1 }, { day: DATE, ...ios, impressions: 2 }] });
  assert.equal(calls[0].query.get('filter_platform'), 'android,ios');
  assert.equal(calls[0].query.get('filter_package_name'), 'com.example.game');
  assert.equal(await (await request(`${REPORT}&format=csv`)).text(),
    `Day,Package_Name,Platform,Impressions\n${DATE},com.example.game,android,1\n${DATE},com.example.game,ios,2\n`);
  calls.length = 0;
  await assertRefused(await request(`${REPORT}&filter_package_name=com.stranger.game`), 403);
  assert.equal(calls.length, 0);
});

test('/max/userAdRevenueReport serves each platform of one key with its own columns', async () => {
  assert.equal(await (await request(userLevel(android))).text(), `Ad Unit ID,User Id,Impressions,Revenue\n${ANDROID_UNIT},android-user,2,0.5\n`);
  assert.equal(await (await request(userLevel(ios))).text(), `Ad Unit ID,Revenue\n${IOS_UNIT},0.5\n`);
  assert.deepEqual(calls.map(call => call.host), ['r.applovin.com', 'storage.googleapis.com', 'r.applovin.com', 'storage.googleapis.com']);
  assert.equal(await (await request(userLevel(ios, '&aggregated=false'))).text(),
    `Date,Ad Unit ID,Country,Revenue\n${DATE} 10:00:00.5,${IOS_UNIT},vn,0.25\n`);
  calls.length = 0;
  await assertRefused(await request(`/max/userAdRevenueReport?date=${DATE}`), 400);
  await assertRefused(await request(userLevel(stranger)), 403);
  await assertRefused(await request(userLevel(android, '&aggregated=false')), 403);
  assert.equal(calls.length, 0);
});

test('/mediation/v1/ad_units lists only the key\'s ad units', async () => {
  const list = await (await request('/mediation/v1/ad_units')).json();
  assert.deepEqual(list.map(unit => unit.id), [ANDROID_UNIT, IOS_UNIT]);
});

test('/mediation/v1/ad_unit/{id} reads both platforms, but not another app or an unknown unit', async () => {
  for (const id of [ANDROID_UNIT, IOS_UNIT]) assert.deepEqual(await (await request(`/mediation/v1/ad_unit/${id}`)).json(), units[id]);
  await assertRefused(await request(`/mediation/v1/ad_unit/${STRANGER_UNIT}`), 403);
  const unknown = await request('/mediation/v1/ad_unit/dddddddddddddddd');
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'unknown ad unit' });
});

test('POST /mediation/v1/ad_unit/{id} updates bid floors, which then read back, and is audited', async () => {
  const bid_floors = [{ country_group_name: 'tier1', cpm: '1.50' }];
  const body = { id: IOS_UNIT, ...ios, bid_floors };
  assert.equal((await request(`/mediation/v1/ad_unit/${IOS_UNIT}`, update(body))).status, 200);
  assert.equal(calls.find(call => call.method === 'POST').body, JSON.stringify(body));
  assert.deepEqual((await (await request(`/mediation/v1/ad_unit/${IOS_UNIT}`)).json()).bid_floors, bid_floors);
  await waitForOutput(`"ad_unit_id":"${IOS_UNIT}","app":"ios/com.example.game","status":200`);
});

test('POST /mediation/v1/ad_unit/{id} never sends an update for another app\'s ad unit', async () => {
  await assertRefused(await request(`/mediation/v1/ad_unit/${STRANGER_UNIT}`, update({ id: STRANGER_UNIT, ...stranger, name: 'changed' })), 403);
  await assertRefused(await request(`/mediation/v1/ad_unit/${ANDROID_UNIT}`, update({ id: STRANGER_UNIT, name: 'changed' })), 403);
  assert.ok(calls.every(call => call.method === 'GET'));
  assert.equal(units[STRANGER_UNIT].name, 'unit-c');
});

test('/mediation/v1/ad_unit_experiment/{id} reads the key\'s experiments only', async () => {
  assert.deepEqual(await (await request(`/mediation/v1/ad_unit_experiment/${IOS_UNIT}`)).json(), { id: IOS_UNIT, experiment: 'mock-experiment' });
  await assertRefused(await request(`/mediation/v1/ad_unit_experiment/${STRANGER_UNIT}`), 403);
  assert.ok(!calls.some(call => call.path === `/mediation/v1/ad_unit_experiment/${STRANGER_UNIT}`));
});

test('unlisted routes and methods are refused before AppLovin', async () => {
  for (const [path, options] of [['/other'], [REPORT, { method: 'POST' }], ['/mediation/v1/ad_units', { method: 'POST' }],
    [`/mediation/v1/ad_unit/${ANDROID_UNIT}`, { method: 'DELETE' }]]) await assertRefused(await request(path, options), 403);
  assert.equal(calls.length, 0);
});

test('the proxy never prints an AppLovin key or a proxy key', () => {
  for (const secret of [REPORT_KEY, MANAGEMENT_KEY, SHARED, REPORT_ONLY, REVOKED]) assert.ok(!output.includes(secret));
});
