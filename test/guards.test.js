// Fail-closed guards that the endpoint tests do not reach.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy, validateAccessKeys } from '../server.js';
import { reportingQuery } from '../lib/policy.js';

const KEY = 'client-proxy-key-0123456789abcdef';
const app = { platform: 'android', package_name: 'com.example.a' };
const entry = { apps: [app], endpoints: ['GET /maxReport', 'GET /mediation/v1/ad_units'] };

async function call(t, path, upstream) {
  const server = createProxy({ reportKey: 'report-secret', managementKey: 'management-secret', accessKeys: { [KEY]: entry }, fetchImpl: async () => upstream });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'Api-Key': KEY } });
}
const REPORT = '/maxReport?columns=package_name,platform';
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('access keys must be an object', () => {
  for (const config of [null, undefined, [], 'key']) assert.throws(() => validateAccessKeys(config), /must be an object/);
});

test('a key label must be short plain text', () => {
  for (const label of ['', ' padded', 'line\nbreak', 'x'.repeat(65), 7]) {
    assert.throws(() => validateAccessKeys({ [KEY]: { ...entry, label } }), /label must be/);
  }
});

test('a permission without apps never becomes an unfiltered report', () => {
  const query = new Map([['columns', 'package_name,platform']]);
  assert.throws(() => reportingQuery({ apps: [], pairs: new Set() }, query), error => error.status === 403);
});

test('a report row that is not an object is refused', async t => {
  const r = await call(t, REPORT, json({ code: 200, count: 2, results: [app, 'row'] }));
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: 'Cannot verify upstream app scope' });
});

test('an empty successful report stays empty', async t => {
  const r = await call(t, REPORT, new Response(''));
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '');
});

test('a redirect from the ad unit API is refused and its location is not returned', async t => {
  const r = await call(t, '/mediation/v1/ad_units', new Response(null, { status: 302, headers: { location: 'https://example.com/' } }));
  assert.equal(r.status, 502);
  assert.equal(r.headers.get('location'), null);
  assert.deepEqual(await r.json(), { error: 'Unexpected upstream status' });
});
