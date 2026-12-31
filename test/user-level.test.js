import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy, validateAccessKeys } from '../server.js';

// All values are synthetic. No real ad unit, device or user identifiers are used.
const android = { platform: 'android', package_name: 'com.example.a' };
const ios = { platform: 'ios', package_name: 'com.example.a' };
const UNIT = 'aaaaaaaaaaaaaaaa';
const UNIT_2 = 'bbbbbbbbbbbbbbbb';
const STRANGER_UNIT = 'cccccccccccccccc';
const KEY = 'client-proxy-key-0123456789abcdef';
const REPORT_ONLY = 'report-only-proxy-key-0123456789abcdef';
const SECRET = 'real-report-secret';
const LINK = 'https://applovin-externalreports.s3.amazonaws.com/%2Fmediation_reports/report_date%3D1/user_report.csv?X-Amz-Expires=3599&X-Amz-Signature=fake-signature-0123';
// The shape AppLovin returns since moving the export bucket to Google Cloud Storage.
const GCS_LINK = 'https://storage.googleapis.com/applovin-externalreports/mediation_reports/report_date%3D1/user_report.csv?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Expires=3600&X-Goog-Signature=fake-signature-0123';
const HEADER = 'Ad Unit ID,Placement,IDFA,IDFV,User Id,Impressions,Revenue';
const ZERO_ID = '00000000-0000-0000-0000-000000000000';
const ROWS = [
  `${UNIT},level_end,${ZERO_ID},${ZERO_ID},test-user-1,3,0.012345`,
  `${UNIT_2},"menu, ""main""",,${ZERO_ID},test-user-2,1,0.000100`,
];
// Default columns carry no device or user identifiers; those are configured explicitly where needed.
const settings = (more = {}) => ({ app: android, ad_unit_ids: [UNIT, UNIT_2], columns: ['Ad Unit ID', 'Placement', 'Impressions', 'Revenue'], ...more });
const entry = (more = {}) => ({ apps: [android, ios], endpoints: ['GET /maxReport', 'GET /max/userAdRevenueReport'], user_level_report: settings(), ...more });
const linkResponse = (value = { status: 200, ad_revenue_report_url: LINK }, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const csvResponse = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'binary/octet-stream' } });

async function fixture(t, { link = () => linkResponse(), download = () => csvResponse([HEADER, ...ROWS].join('\n') + '\n'), accessKeys, ...options } = {}) {
  const calls = [];
  const server = createProxy({ reportKey: SECRET,
    accessKeys: accessKeys ?? { [KEY]: entry(), [REPORT_ONLY]: { apps: [android], endpoints: ['GET /maxReport'] } },
    fetchImpl: async (url, opts) => {
      calls.push({ url: String(url), ...opts });
      return new URL(url).hostname === 'r.applovin.com' ? link(url, opts) : download(url, opts);
    }, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (query = 'date=2026-12-01', key = KEY) => fetch(`${base}/max/userAdRevenueReport?${query}`, { headers: { 'Api-Key': key } });
  return { base, get, calls, server };
}

async function assertRefused(response, status, calls, expectedCalls) {
  const text = await response.text();
  assert.equal(response.status, status);
  assert.equal(response.headers.get('x-proxy-error'), '1');
  for (const hidden of [SECRET, LINK, 'X-Amz', 'test-user', ZERO_ID]) {
    assert.ok(!text.includes(hidden));
  }
  assert.equal(calls.length, expectedCalls);
}

for (const [label, config] of [
  ['a user-level grant without user_level_report', { [KEY]: entry({ user_level_report: undefined }) }],
  ['user_level_report without the grant', { [KEY]: entry({ endpoints: ['GET /maxReport'] }) }],
  ['an app the key does not cover', { [KEY]: entry({ user_level_report: settings({ app: { platform: 'android', package_name: 'com.other.app' } }) }) }],
  ['an app pair on another platform', { [KEY]: entry({ apps: [android], user_level_report: settings({ app: ios }) }) }],
  ['an app with an extra field', { [KEY]: entry({ user_level_report: settings({ app: { ...android, store_id: '1' } }) }) }],
  ['no ad unit IDs', { [KEY]: entry({ user_level_report: settings({ ad_unit_ids: [] }) }) }],
  ['a malformed ad unit ID', { [KEY]: entry({ user_level_report: settings({ ad_unit_ids: ['*'] }) }) }],
  ['a too short ad unit ID', { [KEY]: entry({ user_level_report: settings({ ad_unit_ids: ['abc'] }) }) }],
  ['repeated ad unit IDs', { [KEY]: entry({ user_level_report: settings({ ad_unit_ids: [UNIT, UNIT] }) }) }],
  ['columns without Ad Unit ID', { [KEY]: entry({ user_level_report: settings({ columns: ['User Id', 'Revenue'] }) }) }],
  ['an unknown column', { [KEY]: entry({ user_level_report: settings({ columns: ['Ad Unit ID', 'Country'] }) }) }],
  ['missing columns', { [KEY]: entry({ user_level_report: { app: android, ad_unit_ids: [UNIT] } }) }],
  ['an unknown user_level_report field', { [KEY]: entry({ user_level_report: settings({ store_id: '1' }) }) }],
]) test(`configuration rejects ${label}`, () => assert.throws(() => validateAccessKeys(config)));

test('configuration accepts a user-level grant alone or with the revenue report', () => {
  assert.doesNotThrow(() => validateAccessKeys({ [KEY]: entry() }));
  assert.doesNotThrow(() => validateAccessKeys({ [KEY]: entry({ endpoints: ['GET /max/userAdRevenueReport'] }) }));
});

test('returns only approved columns of a validated CSV, built from a fixed upstream request', async t => {
  const withUserId = settings({ columns: ['Ad Unit ID', 'Placement', 'User Id', 'Impressions', 'Revenue'] });
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ user_level_report: withUserId }) } });
  const r = await f.get('date=2026-12-01&api_key=ignored&aggregated=true&platform=android&application=com.example.a');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
  const text = await r.text();
  assert.equal(text, [
    'Ad Unit ID,Placement,User Id,Impressions,Revenue',
    `${UNIT},level_end,test-user-1,3,0.012345`,
    `${UNIT_2},"menu, ""main""",test-user-2,1,0.000100`,
  ].join('\n') + '\n');
  assert.ok(!text.includes(ZERO_ID) && !text.includes(SECRET) && !text.includes(LINK));
  assert.ok(![...r.headers.values()].some(value => value.includes('amazonaws') || value.includes(SECRET)));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, `https://r.applovin.com/max/userAdRevenueReport?date=2026-12-01&platform=android&application=com.example.a&aggregated=true&api_key=${SECRET}`);
  assert.equal(f.calls[1].url, LINK);
  for (const call of f.calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'manual');
    assert.equal(call.headers, undefined);
  }
});

test('a signed Google Cloud Storage link in AppLovin\'s export bucket is downloaded', async t => {
  const f = await fixture(t, { link: () => linkResponse({ status: 200, ad_revenue_report_url: GCS_LINK }) });
  const r = await f.get();
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(text.startsWith('Ad Unit ID,Placement,Impressions,Revenue\n') && !text.includes(GCS_LINK));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, GCS_LINK);
  assert.equal(f.calls[1].redirect, 'manual');
});

test('the aggregated CSV as AppLovin now sends it, with Waterfall, is accepted', async t => {
  const current = `Ad Unit ID,Waterfall,Placement,IDFA,IDFV,User ID,Revenue,Impressions\n${UNIT},Default Waterfall,level_end,,,test-user-1,0.012345,3\n`;
  const f = await fixture(t, { download: () => csvResponse(current) });
  const r = await f.get();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), `Ad Unit ID,Placement,Impressions,Revenue\n${UNIT},level_end,3,0.012345\n`);
  const granted = await fixture(t, { accessKeys: { [KEY]: entry({ user_level_report: settings({ columns: ['Ad Unit ID', 'Waterfall'] }) }) },
    download: () => csvResponse(current) });
  assert.equal(await (await granted.get()).text(), `Ad Unit ID,Waterfall\n${UNIT},Default Waterfall\n`);
  // A key granted Waterfall fails closed on an older file without that column.
  const older = await fixture(t, { accessKeys: { [KEY]: entry({ user_level_report: settings({ columns: ['Ad Unit ID', 'Waterfall'] }) }) } });
  await assertRefused(await older.get(), 502, older.calls, 2);
});

test('a header-only report is returned as an empty CSV', async t => {
  const f = await fixture(t, { download: () => csvResponse(`﻿${HEADER}\r\n`) });
  const r = await f.get();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'Ad Unit ID,Placement,Impressions,Revenue\n');
});

test('keys without the grant, and other methods, are refused before any upstream call', async t => {
  const f = await fixture(t);
  await assertRefused(await f.get('date=2026-12-01', REPORT_ONLY), 403, f.calls, 0);
  await assertRefused(await fetch(`${f.base}/max/userAdRevenueReport?date=2026-12-01`, { method: 'POST', headers: { 'Api-Key': KEY } }), 403, f.calls, 0);
  const userLevelOnly = await fixture(t, { accessKeys: { [KEY]: entry({ endpoints: ['GET /max/userAdRevenueReport'] }) } });
  await assertRefused(await fetch(`${userLevelOnly.base}/maxReport?columns=day,package_name,platform`, { headers: { 'Api-Key': KEY } }), 403, userLevelOnly.calls, 0);
});

for (const [query, status] of [
  ['', 400], ['date=2026-1-01', 400], ['date=2026-02-30', 400], ['date=2026-12-01&aggregated=yes', 400], ['date=2026-12-01&aggregated=false', 403],
  ['date=2026-12-01&store_id=123', 400], ['date=2026-12-01&columns=day', 400], ['date=2026-12-01&format=json', 400],
  ['date=2026-12-01&platform=ios', 403], ['date=2026-12-01&platform=Android', 403],
  ['date=2026-12-01&application=com.other.app', 403],
]) test(`request "${query}" returns ${status} without an upstream call`, async t => {
  const f = await fixture(t);
  await assertRefused(await f.get(query), status, f.calls, 0);
});

const ok = linkResponse();
for (const [label, link, download, calls] of [
  ['a row for an unapproved ad unit', ok, `${HEADER}\n${ROWS[0]}\n${STRANGER_UNIT},x,,,test-user-3,1,1.0\n`, 2],
  ['a row with an empty ad unit', ok, `${HEADER}\n${ROWS[0]}\n,x,,,test-user-3,1,1.0\n`, 2],
  ['an extra column', ok, `${HEADER},Country\n${ROWS[0]},US\n`, 2],
  ['a missing column', ok, `Ad Unit ID,Placement,IDFV,User Id,Impressions,Revenue\n${UNIT},x,,test-user-1,1,1.0\n`, 2],
  ['a repeated column', ok, `Ad Unit ID,Placement,IDFA,IDFA,User Id,Impressions,Revenue\n${ROWS[0]}\n`, 2],
  ['a short row', ok, `${HEADER}\n${UNIT},x,test-user-1,1,1.0\n`, 2],
  ['a blank line', ok, `${HEADER}\n\n${ROWS[0]}\n`, 2],
  ['non-numeric impressions', ok, `${HEADER}\n${UNIT},x,,,test-user-1,many,1.0\n`, 2],
  ['non-numeric revenue', ok, `${HEADER}\n${UNIT},x,,,test-user-1,1,free\n`, 2],
  ['an unclosed quote', ok, `${HEADER}\n${UNIT},"x,,,test-user-1,1,1.0\n`, 2],
  ['an empty download', ok, '', 2],
  ['invalid UTF-8', ok, Buffer.concat([Buffer.from(`${HEADER}\n${UNIT},`), Buffer.from([0xff]), Buffer.from(',,,test-user-1,1,1.0\n')]), 2],
  ['the Report Key in a field', ok, `${HEADER}\n${UNIT},${SECRET},,,test-user-1,1,1.0\n`, 2],
  ['the signed link in a field', ok, `${HEADER}\n${UNIT},"${LINK}",,,test-user-1,1,1.0\n`, 2],
  ['a JSON body without a link', linkResponse({ status: 200 }), '', 1],
  ['a JSON body with a non-200 status field', linkResponse({ status: 404, ad_revenue_report_url: LINK }), '', 1],
  ['a JSON array', linkResponse([LINK]), '', 1],
  ['a repeated JSON field', new Response(`{"status":200,"ad_revenue_report_url":"https://example.com/a","ad_revenue_report_url":"${LINK}"}`), '', 1],
  ['an HTTP link', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('https:', 'http:') }), '', 1],
  ['another host', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('applovin-externalreports', 'other-bucket') }), '', 1],
  ['a lookalike host', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('amazonaws.com/', 'amazonaws.com.example.net/') }), '', 1],
  ['a link with a port', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('amazonaws.com/', 'amazonaws.com:8443/') }), '', 1],
  ['a host with a trailing dot', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('amazonaws.com/', 'amazonaws.com./') }), '', 1],
  ['a backslash before the host', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('https://', 'https://example.net\\@') }), '', 1],
  ['a link with credentials', linkResponse({ status: 200, ad_revenue_report_url: LINK.replace('https://', 'https://user:pass@') }), '', 1],
  ['another Google Cloud Storage bucket', linkResponse({ status: 200, ad_revenue_report_url: GCS_LINK.replace('/applovin-externalreports/', '/other-bucket/') }), '', 1],
  ['a bucket that only starts with the export bucket name', linkResponse({ status: 200, ad_revenue_report_url: GCS_LINK.replace('/applovin-externalreports/', '/applovin-externalreports-copy/') }), '', 1],
  ['a dot segment out of the export bucket', linkResponse({ status: 200, ad_revenue_report_url: GCS_LINK.replace('/applovin-externalreports/', '/applovin-externalreports/%2e%2e/other-bucket/') }), '', 1],
  ['the export bucket as a bare Google host path', linkResponse({ status: 200, ad_revenue_report_url: 'https://storage.googleapis.com/applovin-externalreports' }), '', 1],
  ['a relative link', linkResponse({ status: 200, ad_revenue_report_url: '/user_report.csv' }), '', 1],
  ['an upstream redirect', new Response(null, { status: 302, headers: { location: LINK } }), '', 1],
]) test(`user-level report fails closed on ${label}`, async t => {
  const f = await fixture(t, { link: () => link.clone(), download: () => csvResponse(download) });
  await assertRefused(await f.get(), 502, f.calls, calls);
});

test('a download redirect or error is refused and not followed', async t => {
  for (const response of [new Response(null, { status: 302, headers: { location: 'https://example.com/' } }), csvResponse('denied', 403)]) {
    const f = await fixture(t, { download: () => response });
    await assertRefused(await f.get(), 502, f.calls, 2);
  }
});

test('user-level downloads have their own size limit, and the link response a small fixed one', async t => {
  const many = [HEADER, ...Array(50).fill(ROWS[0])].join('\n');
  const big = await fixture(t, { maxUserLevelBytes: 1024, download: () => csvResponse(many) });
  await assertRefused(await big.get(), 502, big.calls, 2);
  const padded = await fixture(t, { link: () => linkResponse({ status: 200, ad_revenue_report_url: LINK, note: 'x'.repeat(70 * 1024) }) });
  await assertRefused(await padded.get(), 502, padded.calls, 1);
  const independent = await fixture(t, { maxResponseBytes: 16, download: () => csvResponse(many) });
  assert.equal((await independent.get()).status, 200);
});

test('the user-level size limit must be a positive integer', () => {
  for (const maxUserLevelBytes of [0, -1, 1.5, '1024', Infinity]) {
    assert.throws(() => createProxy({ reportKey: SECRET, accessKeys: { [KEY]: entry() }, maxUserLevelBytes }));
  }
});

const csvBody = [HEADER, ...ROWS].join('\n') + '\n';
const maxReportOrLink = url => {
  if (new URL(url).pathname === '/maxReport') {
    return new Response(JSON.stringify({ code: 200, count: 1, results: [android] }), { headers: { 'content-type': 'application/json' } });
  }
  return linkResponse();
};

test('one user-level export runs at a time; a second gets 429 without upstream work or quota', { timeout: 5000 }, async t => {
  let finish, started;
  const gate = new Promise(resolve => { finish = resolve; });
  const downloadStarted = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, {
    accessKeys: { [KEY]: entry({ rate_limits: { reporting: { requests: 3, window_seconds: 60 } } }) },
    link: maxReportOrLink,
    download: async () => { started(); await gate; return csvResponse(csvBody); },
  });
  const first = f.get();
  await downloadStarted;
  const busy = await f.get();
  await assertRefused(busy, 429, f.calls, 2);
  assert.equal(busy.headers.get('retry-after'), '30');
  assert.equal((await f.get('date=2026-02-30')).status, 400);
  const report = await fetch(`${f.base}/maxReport?columns=day,package_name,platform`, { headers: { 'Api-Key': KEY } });
  assert.equal(report.status, 200);
  finish();
  assert.equal((await first).status, 200);
  assert.equal((await f.get()).status, 200);
});

test('the export slot is released after a failed export and after an AppLovin error', { timeout: 5000 }, async t => {
  let download = () => csvResponse(`${HEADER}\n${STRANGER_UNIT},x,,,test-user-3,1,1.0\n`);
  let link = () => linkResponse();
  const f = await fixture(t, { link: () => link(), download: () => download() });
  assert.equal((await f.get()).status, 502);
  download = () => csvResponse(csvBody);
  assert.equal((await f.get()).status, 200);
  link = () => new Response('{}', { status: 500 });
  assert.equal((await f.get()).status, 500);
  link = () => linkResponse();
  assert.equal((await f.get()).status, 200);
});

test('the export slot is held until the handler and the response are both done, also on client disconnect', { timeout: 5000 }, async t => {
  let started, upstreamAborted, unwind, calls = 0;
  const downloadStarted = new Promise(resolve => { started = resolve; });
  const aborted = new Promise(resolve => { upstreamAborted = resolve; });
  const unwound = new Promise(resolve => { unwind = resolve; });
  const f = await fixture(t, { download: (url, { signal }) => {
    calls += 1;
    if (calls > 1) {
      return csvResponse(csvBody);
    }
    started();
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { upstreamAborted(); unwound.then(() => reject(signal.reason)); }, { once: true });
    });
  } });
  const client = new AbortController();
  const first = fetch(`${f.base}/max/userAdRevenueReport?date=2026-12-01`, { headers: { 'Api-Key': KEY }, signal: client.signal }).catch(() => 'abandoned');
  await downloadStarted;
  client.abort();
  assert.equal(await first, 'abandoned');
  await aborted;
  // The response is closed, but the handler is still unwinding the download: still busy.
  await assertRefused(await f.get(), 429, [], 0);
  unwind();
  let status = 429;
  for (let attempt = 0; attempt < 50 && status === 429; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    status = (await f.get()).status;
  }
  assert.equal(status, 200);
});

test('a stalled download is cancelled at the deadline', { timeout: 5000 }, async t => {
  const f = await fixture(t, { timeoutMs: 50, download: (url, { signal }) => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  await assertRefused(await f.get(), 502, f.calls, 2);
});

for (const status of [400, 401, 403, 429, 500]) {
  test(`AppLovin status ${status} is kept, without its body, the proxy marker or a download`, async t => {
    const f = await fixture(t, { link: () => new Response(`{"error":"${SECRET} ${LINK}"}`, { status, headers: { 'retry-after': '30' } }) });
    const r = await f.get();
    const text = await r.text();
    assert.equal(r.status, status);
    assert.equal(r.headers.get('x-proxy-error'), null);
    assert.equal(r.headers.get('retry-after'), '30');
    assert.ok(!text.includes(SECRET) && !text.includes('X-Amz'));
    assert.equal(f.calls.length, 1);
  });
}

test('a key with both grants still gets /maxReport', async t => {
  const f = await fixture(t, { link: () => new Response(JSON.stringify({ code: 200, count: 1, results: [android] }), { headers: { 'content-type': 'application/json' } }) });
  const r = await fetch(`${f.base}/maxReport?columns=day,package_name,platform`, { headers: { 'Api-Key': KEY } });
  assert.equal(r.status, 200);
  assert.equal(f.calls[0].url.split('?')[0], 'https://r.applovin.com/maxReport');
});

test('user-level requests use the key quota', async t => {
  const f = await fixture(t, { accessKeys: { [KEY]: entry({ rate_limits: { reporting: { requests: 1, window_seconds: 60 } } }) } });
  assert.equal((await f.get()).status, 200);
  await assertRefused(await f.get(), 429, f.calls, 2);
});

// Impression-level (aggregated=false) fixtures follow AppLovin's documented example header,
// including its space before "Ad Placement". All values are synthetic.
const IMPRESSION_HEADER = 'Date,Ad Unit ID,Ad Unit Name,Waterfall,Ad Format,Placement,Country,Device Type,IDFA,IDFV,User ID,Revenue, Ad Placement';
const IMPRESSION_ROWS = [
  `2026-12-01 15:53:07.39,${UNIT},test-banner,Default Waterfall,BANNER,home-screen,gb,PHONE,${ZERO_ID},,test-user-1,0.000079,test-placement-1`,
  `2026-12-01 15:49:31.468,${UNIT_2},test-inter,Test Waterfall,INTER,"level, end",de,TABLET,${ZERO_ID},,test-user-2,0.006000,test-placement-2`,
];
const impressionCsv = (header = IMPRESSION_HEADER, rows = IMPRESSION_ROWS) => [header, ...rows].join('\n') + '\n';
const IMPRESSION_COLUMNS = ['Date', 'Ad Unit ID', 'Ad Format', 'Placement', 'Country', 'Revenue'];
const impressionKey = (columns = IMPRESSION_COLUMNS) => ({ [KEY]: entry({ user_level_report: settings({ impression_columns: columns }) }) });

for (const [label, columns] of [
  ['without Ad Unit ID', ['Date', 'Revenue']], ['with an unknown column', ['Ad Unit ID', 'Country Code']],
  ['with an aggregated-only column', ['Ad Unit ID', 'Impressions']], ['with a repeated column', ['Ad Unit ID', 'Ad Unit ID']],
  ['that are not a list', 'Ad Unit ID'], ['that are empty', []],
]) test(`configuration rejects impression columns ${label}`, () => {
  assert.throws(() => validateAccessKeys(impressionKey(columns)));
});

test('configuration accepts impression columns, including the optional Network and Custom Data', () => {
  assert.doesNotThrow(() => validateAccessKeys(impressionKey(['Ad Unit ID', 'Network', 'Custom Data', 'Revenue'])));
});

test('aggregated=false returns one checked row per impression with only the granted impression columns', async t => {
  const f = await fixture(t, { accessKeys: impressionKey(), download: () => csvResponse(impressionCsv()) });
  const r = await f.get('date=2026-12-01&aggregated=false&platform=android');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
  const text = await r.text();
  assert.equal(text, [
    'Date,Ad Unit ID,Ad Format,Placement,Country,Revenue',
    `2026-12-01 15:53:07.39,${UNIT},BANNER,home-screen,gb,0.000079`,
    `2026-12-01 15:49:31.468,${UNIT_2},INTER,"level, end",de,0.006000`,
  ].join('\n') + '\n');
  assert.ok(!text.includes(ZERO_ID) && !text.includes('test-user') && !text.includes(LINK) && !text.includes(SECRET));
  assert.equal(f.calls[0].url, `https://r.applovin.com/max/userAdRevenueReport?date=2026-12-01&platform=android&application=com.example.a&aggregated=false&api_key=${SECRET}`);
  assert.equal(f.calls[1].url, LINK);
});

test('the default and aggregated=true keep the aggregated report for a key that also has impression columns', async t => {
  const f = await fixture(t, { accessKeys: impressionKey() });
  for (const query of ['date=2026-12-01', 'date=2026-12-01&aggregated=true']) {
    const r = await f.get(query);
    assert.equal(r.status, 200);
    assert.equal((await r.text()).split('\n')[0], 'Ad Unit ID,Placement,Impressions,Revenue');
  }
  assert.ok(f.calls.filter(call => call.url.startsWith('https://r.applovin.com/')).every(call => call.url.includes('&aggregated=true&')));
});

for (const [label, header, rows, columns] of [
  ['a header without the space before Ad Placement', IMPRESSION_HEADER.replace(', Ad Placement', ',Ad Placement'), IMPRESSION_ROWS, IMPRESSION_COLUMNS],
  ['the User Id spelling of the aggregated report', IMPRESSION_HEADER.replace('User ID', 'User Id'), IMPRESSION_ROWS, IMPRESSION_COLUMNS],
  ['the optional Network and Custom Data columns', `${IMPRESSION_HEADER},Network,Custom Data`, IMPRESSION_ROWS.map(row => `${row},TestNetwork,`), ['Ad Unit ID', 'Network', 'Revenue']],
]) test(`impression reports accept ${label}`, async t => {
  const f = await fixture(t, { accessKeys: impressionKey(columns), download: () => csvResponse(impressionCsv(header, rows)) });
  const r = await f.get('date=2026-12-01&aggregated=false');
  assert.equal(r.status, 200);
  const lines = (await r.text()).trim().split('\n');
  assert.equal(lines[0], columns.join(','));
  assert.equal(lines.length, 3);
});

test('identifier columns are returned only when they are granted', async t => {
  const f = await fixture(t, { accessKeys: impressionKey(['Ad Unit ID', 'User ID', 'Revenue']), download: () => csvResponse(impressionCsv()) });
  const r = await f.get('date=2026-12-01&aggregated=false');
  assert.equal(await r.text(), `Ad Unit ID,User ID,Revenue\n${UNIT},test-user-1,0.000079\n${UNIT_2},test-user-2,0.006000\n`);
});

for (const [label, body, columns] of [
  ['a row for an unapproved ad unit', impressionCsv(IMPRESSION_HEADER, [IMPRESSION_ROWS[0], IMPRESSION_ROWS[1].replace(UNIT_2, STRANGER_UNIT)]), IMPRESSION_COLUMNS],
  ['an unknown column', impressionCsv(`${IMPRESSION_HEADER},Country Code`, IMPRESSION_ROWS.map(row => `${row},GB`)), IMPRESSION_COLUMNS],
  ['a missing documented column', impressionCsv(IMPRESSION_HEADER.replace('Waterfall,', ''), IMPRESSION_ROWS.map(row => row.replace(/,(Default|Test) Waterfall/, ''))), IMPRESSION_COLUMNS],
  ['a granted optional column that is absent', impressionCsv(), ['Ad Unit ID', 'Network']],
  ['a malformed impression time', impressionCsv(IMPRESSION_HEADER, [IMPRESSION_ROWS[0].replace('2026-12-01 15:53:07.39', '01/12/2026')]), IMPRESSION_COLUMNS],
  ['a non-numeric revenue', impressionCsv(IMPRESSION_HEADER, [IMPRESSION_ROWS[0].replace('0.000079', 'n/a')]), IMPRESSION_COLUMNS],
  ['a short row', impressionCsv(IMPRESSION_HEADER, [IMPRESSION_ROWS[0].replace(',test-placement-1', '')]), IMPRESSION_COLUMNS],
  ['an aggregated file', [HEADER, ...ROWS].join('\n') + '\n', IMPRESSION_COLUMNS],
]) test(`impression report fails closed on ${label}`, async t => {
  const f = await fixture(t, { accessKeys: impressionKey(columns), download: () => csvResponse(body) });
  await assertRefused(await f.get('date=2026-12-01&aggregated=false'), 502, f.calls, 2);
});

test('an impression file is refused as an aggregated report', async t => {
  const f = await fixture(t, { accessKeys: impressionKey(), download: () => csvResponse(impressionCsv()) });
  await assertRefused(await f.get(), 502, f.calls, 2);
});

// One key for several apps: user_level_report as a list with one section per app pair.
const other = { platform: 'android', package_name: 'com.example.b' };
const IOS_UNIT = 'dddddddddddddddd';
const OTHER_UNIT = 'eeeeeeeeeeeeeeee';
const sections = () => [
  settings(),
  { app: ios, ad_unit_ids: [IOS_UNIT], columns: ['Ad Unit ID', 'Revenue'], impression_columns: ['Ad Unit ID', 'Country'] },
  { app: other, ad_unit_ids: [OTHER_UNIT], columns: ['Ad Unit ID', 'Impressions'] },
];
const sharedKey = (list = sections()) => ({ [KEY]: entry({ apps: [android, ios, other], user_level_report: list }) });
const fileFor = unit => () => csvResponse(`${HEADER}\n${unit},x,,,test-user-1,2,0.5\n`);

for (const [label, list] of [
  ['an empty list', []],
  ['the same app twice', [settings({ ad_unit_ids: [UNIT] }), settings({ ad_unit_ids: [UNIT_2] })]],
  ['an ad unit under two apps', [settings(), settings({ app: ios, ad_unit_ids: [UNIT] })]],
  ['an app the key does not cover', [settings(), settings({ app: { platform: 'ios', package_name: 'com.example.b' }, ad_unit_ids: [IOS_UNIT] })]],
  ['an invalid later section', [settings(), settings({ app: ios, ad_unit_ids: [] })]],
  ['a nested list', [sections()]], ['a null section', [settings(), null]],
]) test(`configuration rejects a user-level list with ${label}`, () => {
  assert.throws(() => validateAccessKeys(sharedKey(list)));
});

for (const [app, unit, body] of [
  [android, UNIT, `Ad Unit ID,Placement,Impressions,Revenue\n${UNIT},x,2,0.5\n`],
  [ios, IOS_UNIT, `Ad Unit ID,Revenue\n${IOS_UNIT},0.5\n`],
  [other, OTHER_UNIT, `Ad Unit ID,Impressions\n${OTHER_UNIT},2\n`],
]) test(`one key returns ${app.platform} ${app.package_name} with that app's own columns`, async t => {
  const f = await fixture(t, { accessKeys: sharedKey(), download: fileFor(unit) });
  const r = await f.get(`date=2026-12-01&platform=${app.platform}&application=${app.package_name}`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), body);
  assert.equal(f.calls[0].url, `https://r.applovin.com/max/userAdRevenueReport?date=2026-12-01&platform=${app.platform}&application=${app.package_name}&aggregated=true&api_key=${SECRET}`);
});

for (const [query, status] of [
  ['date=2026-12-01', 400], ['date=2026-12-01&platform=ios', 400], ['date=2026-12-01&application=com.example.b', 400],
  ['date=2026-12-01&platform=ios&application=com.example.b', 403], ['date=2026-12-01&platform=iOS&application=com.example.a', 403],
  ['date=2026-12-01&platform=android&application=com.example.a&aggregated=false', 403],
  ['date=2026-12-01&platform=android&application=com.example.b&aggregated=false', 403],
]) test(`shared key request "${query}" returns ${status} without an upstream call`, async t => {
  const f = await fixture(t, { accessKeys: sharedKey() });
  await assertRefused(await f.get(query), status, f.calls, 0);
});

test('a shared key refuses a file with an ad unit approved only for another of its apps', async t => {
  const f = await fixture(t, { accessKeys: sharedKey(), download: fileFor(UNIT) });
  await assertRefused(await f.get('date=2026-12-01&platform=ios&application=com.example.a'), 502, f.calls, 2);
});

test('impression access of one app in a shared key uses that app\'s impression columns', async t => {
  const row = IMPRESSION_ROWS[0].replace(UNIT, IOS_UNIT);
  const f = await fixture(t, { accessKeys: sharedKey(), download: () => csvResponse(impressionCsv(IMPRESSION_HEADER, [row])) });
  const r = await f.get('date=2026-12-01&platform=ios&application=com.example.a&aggregated=false');
  assert.equal(r.status, 200);
  assert.equal(await r.text(), `Ad Unit ID,Country\n${IOS_UNIT},gb\n`);
});

test('a list with one section needs no platform or application', async t => {
  const f = await fixture(t, { accessKeys: sharedKey([settings()]) });
  assert.equal((await f.get()).status, 200);
});

test('a shared key covers every app and platform in one /maxReport request', async t => {
  const results = [android, ios, other, { platform: 'ios', package_name: 'com.example.b' }];
  const f = await fixture(t, { accessKeys: sharedKey(), link: () => new Response(JSON.stringify({ code: 200, count: 4, results }), { headers: { 'content-type': 'application/json' } }) });
  const r = await fetch(`${f.base}/maxReport?columns=package_name,platform`, { headers: { 'Api-Key': KEY } });
  assert.deepEqual(await r.json(), { code: 200, count: 3, results: [android, ios, other] });
});

test('a reload from one section to a list takes effect, and an invalid list keeps the previous configuration', async t => {
  const f = await fixture(t, { download: fileFor(IOS_UNIT) });
  const iosQuery = 'date=2026-12-01&platform=ios&application=com.example.a';
  await assertRefused(await f.get(iosQuery), 403, f.calls, 0);
  f.server.replaceAccessKeys(sharedKey());
  assert.equal((await f.get(iosQuery)).status, 200);
  assert.throws(() => f.server.replaceAccessKeys(sharedKey([settings(), settings({ app: ios })])));
  assert.equal((await f.get(iosQuery)).status, 200);
});
