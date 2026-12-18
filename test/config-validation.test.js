import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createProxy, validateAccessKeys } from '../server.js';

const android = { platform: 'android', package_name: 'com.example.a' };
const entry = (more = {}) => ({ apps: [android], endpoints: ['GET /maxReport'], ...more });
const credentials = { reportKey: 'real-report-secret' };
const KEY = 'client-proxy-key-0123456789abcdef';
const OTHER_KEY = 'other-proxy-key-0123456789abcdef';
const derivedLabel = key => `key-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
const exampleConfig = JSON.parse(readFileSync(new URL('../access-keys.example.json', import.meta.url), 'utf8'));
const exampleEntry = exampleConfig['replace-with-a-random-proxy-key'];

for (const [label, config] of [
  ['revoke instead of revoked', { 'client-proxy-key-0123456789abcdef': entry({ revoke: true }) }],
  ['expires instead of expires_at', { 'client-proxy-key-0123456789abcdef': entry({ expires: '2020-01-01T00:00:00Z' }) }],
  ['expiresAt instead of expires_at', { 'client-proxy-key-0123456789abcdef': entry({ expiresAt: '2020-01-01T00:00:00Z' }) }],
  ['rate_limit instead of rate_limits', { 'client-proxy-key-0123456789abcdef': entry({ rate_limit: { reporting: { requests: 5, window_seconds: 3600 } } }) }],
  ['an unknown rate limit group', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: { reportng: { requests: 5, window_seconds: 3600 } } }) }],
  ['rate limits written as text', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: '5 per hour' }) }],
  ['null rate limits', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: null }) }],
  ['a null rate limit group', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: { reporting: null } }) }],
  ['an unknown app field', { 'client-proxy-key-0123456789abcdef': { ...entry(), apps: [{ ...android, storeid: '12345' }] } }],
  ['an expiry on February 30', { 'client-proxy-key-0123456789abcdef': entry({ expires_at: '2026-02-30T00:00:00Z' }) }],
  ['an expiry on February 29 of a common year', { 'client-proxy-key-0123456789abcdef': entry({ expires_at: '2026-02-29T12:00:00+02:00' }) }],
  ['the unedited example key', exampleConfig],
  ['a key shorter than 32 characters', { ['k'.repeat(31)]: entry() }],
  ['two keys with the same label', { [KEY]: entry({ label: 'consumer' }), [OTHER_KEY]: entry({ label: 'consumer' }) }],
  ['a label equal to another key\'s derived label', { [KEY]: entry(), [OTHER_KEY]: entry({ label: derivedLabel(KEY) }) }],
]) test(`configuration rejects ${label} at load and at reload`, () => {
  assert.throws(() => validateAccessKeys(config));
  assert.throws(() => createProxy({ ...credentials, accessKeys: config }));
  const server = createProxy({ ...credentials, accessKeys: { 'client-proxy-key-0123456789abcdef': entry() } });
  assert.throws(() => server.replaceAccessKeys(config));
});

test('configuration accepts every documented field, a leap day written with an offset, and the example under a real key', () => {
  const complete = { 'client-proxy-key-0123456789abcdef': { apps: [android, { platform: 'ios', package_name: 'com.example.a' }],
    endpoints: ['GET /maxReport'], revoked: false, expires_at: '2028-02-29T23:30:00-05:00',
    rate_limits: { reporting: { requests: 5, window_seconds: 60 } } } };
  assert.doesNotThrow(() => validateAccessKeys(complete));
  assert.doesNotThrow(() => validateAccessKeys({ 'a-random-proxy-key-0123456789abcdef': exampleEntry }));
  assert.doesNotThrow(() => validateAccessKeys({ [KEY]: entry({ label: 'consumer' }), [OTHER_KEY]: entry({ label: 'consumer-2' }) }));
  const server = createProxy({ ...credentials, accessKeys: { 'client-proxy-key-0123456789abcdef': entry() } });
  assert.doesNotThrow(() => server.replaceAccessKeys(complete));
});

const mediation = { ...credentials, managementKey: 'real-management-secret' };
const oneUnit = { mediation: { requests: 1, window_seconds: 3600 } };
for (const grant of ['GET /mediation/v1/ad_unit/{id}', 'POST /mediation/v1/ad_unit/{id}', 'GET /mediation/v1/ad_unit_experiment/{id}']) {
  test(`a mediation quota of 1 is rejected for ${grant}, which costs 2 units, at load and at reload`, () => {
    const config = { [KEY]: entry({ endpoints: ['GET /mediation/v1/ad_units', grant], rate_limits: oneUnit }) };
    const unusable = /mediation quota of at least 2/;
    assert.throws(() => validateAccessKeys(config), unusable);
    assert.throws(() => createProxy({ ...mediation, accessKeys: config }), unusable);
    const server = createProxy({ ...mediation, accessKeys: { [KEY]: entry() } });
    assert.throws(() => server.replaceAccessKeys(config), unusable);
  });
}

test('a mediation quota of 1 is rejected for a key with only the ad unit list, which costs a page and the closing empty page', () => {
  assert.throws(() => createProxy({ ...mediation, accessKeys: { [KEY]: entry({ endpoints: ['GET /mediation/v1/ad_units'], rate_limits: oneUnit }) } }),
    /mediation quota of at least 2/);
});

test('a mediation quota of 1 is accepted for a key without ad unit grants', () => {
  assert.doesNotThrow(() => validateAccessKeys({ [KEY]: entry({ endpoints: ['GET /maxReport'], rate_limits: oneUnit }) }));
});
