import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const entry = { apps: [{ platform: 'android', package_name: 'com.example.a' }], endpoints: ['GET /maxReport'] };

test('CLI atomically reloads access on SIGHUP and keeps secrets out of parse errors', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'max-wrapper-cli-'));
  const path = join(directory, 'access-keys.json');
  await writeFile(path, JSON.stringify({ 'client-proxy-key-0123456789abcdef': entry }), { mode: 0o600 });
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { PATH: process.env.PATH, APPLOVIN_REPORT_KEY: 'test-report-credential',
      ACCESS_KEYS_FILE: path, PORT: String(port), HOST: '127.0.0.1', BASE_PATH: '/proxy' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(String(chunk)));
  child.stderr.on('data', chunk => chunks.push(String(chunk)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    await rm(directory, { recursive: true, force: true });
  });
  const message = async text => {
    if (chunks.join('').includes(text)) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('Expected CLI message did not arrive')); }, 3000);
      const check = () => { if (chunks.join('').includes(text)) { cleanup(); resolve(); } };
      const cleanup = () => { clearTimeout(timer); child.stdout.off('data', check); child.stderr.off('data', check); };
      child.stdout.on('data', check); child.stderr.on('data', check);
    });
  };
  await message('Listening on port');
  const base = `http://127.0.0.1:${port}/proxy`;
  assert.equal((await fetch(base + '/_proxy/health')).status, 200);
  // No AppLovin requests: a valid key receives a local endpoint-scope denial.
  assert.equal((await fetch(base + '/not-granted', { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } })).status, 403);
  await writeFile(path + '.new', JSON.stringify({ 'client-proxy-key-0123456789abcdef': { ...entry, revoked: true } }), { mode: 0o600 });
  await rename(path + '.new', path); child.kill('SIGHUP'); await message('Access configuration reloaded');
  const revoked = await fetch(base + '/maxReport', { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } });
  assert.equal(revoked.status, 401); assert.match((await revoked.json()).error, /revoked/);
  await writeFile(path, '{"secret":"test-report-credential" invalid-json'); child.kill('SIGHUP');
  await message('Access configuration reload rejected');
  assert.equal((await fetch(base + '/maxReport', { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } })).status, 401);
  assert.ok(!chunks.join('').includes('test-report-credential'));
});

for (const [label, managementKey] of [['is absent', undefined], ['is empty', '']]) {
  test(`CLI refuses mediation grants when the Management Key ${label}`, { timeout: 10000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'max-wrapper-cli-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'access-keys.json');
    const mediation = { ...entry, endpoints: ['GET /maxReport', 'GET /mediation/v1/ad_units'] };
    await writeFile(path, JSON.stringify({ 'client-proxy-key-0123456789abcdef': mediation }), { mode: 0o600 });
    const env = { PATH: process.env.PATH, APPLOVIN_REPORT_KEY: 'test-report-credential', ACCESS_KEYS_FILE: path, PORT: '0', HOST: '127.0.0.1' };
    if (managementKey !== undefined) env.APPLOVIN_MANAGEMENT_KEY = managementKey;
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
    assert.match(output, /Startup failed/);
    assert.ok(!output.includes('Listening'));
    assert.ok(!output.includes('test-report-credential'));
  });
}

test('CLI with a Management Key serves mediation grants and never prints either AppLovin key', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'max-wrapper-cli-'));
  const path = join(directory, 'access-keys.json');
  const mediation = { ...entry, endpoints: ['GET /maxReport', 'GET /mediation/v1/ad_units'] };
  await writeFile(path, JSON.stringify({ 'client-proxy-key-0123456789abcdef': mediation }), { mode: 0o600 });
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { PATH: process.env.PATH, APPLOVIN_REPORT_KEY: 'test-report-credential', APPLOVIN_MANAGEMENT_KEY: 'test-management-credential',
      ACCESS_KEYS_FILE: path, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    await rm(directory, { recursive: true, force: true });
  });
  const waitFor = async text => { for (let i = 0; i < 60 && !output.includes(text); i++) await new Promise(r => setTimeout(r, 50)); assert.ok(output.includes(text)); };
  await waitFor('Listening on port');
  const base = `http://127.0.0.1:${port}`;
  // Denied locally, so no AppLovin request is made.
  assert.equal((await fetch(base + '/mediation/v1/ad_unit/0123456789abcdef', { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } })).status, 403);
  // A rejected reload whose file contains the key must not echo it.
  await writeFile(path, '{"oops":"test-management-credential" invalid'); child.kill('SIGHUP');
  await waitFor('Access configuration reload rejected');
  assert.ok(!output.includes('test-management-credential') && !output.includes('test-report-credential'));
});
