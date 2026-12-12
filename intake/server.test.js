'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-'));
const PORT = 18400 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${PORT}`;
let proc;

before(async () => {
  proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { PATH: process.env.PATH, PORT: String(PORT), DATA_DIR: dir },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/contact/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => proc.kill());

const post = (body, ip = '10.0.0.1') =>
  fetch(`${base}/api/contact`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': ip },
    body: JSON.stringify(body),
  });
const good = (o = {}) => ({
  name: 'Pat Example', email: 'pat@example.com', company: 'Example Co',
  need: 'AI or automation', timeline: 'Just exploring',
  message: 'We would like to automate our intake paperwork.', t: Date.now() - 10000, ...o,
});
const lines = () => (fs.existsSync(path.join(dir, 'submissions.jsonl'))
  ? fs.readFileSync(path.join(dir, 'submissions.jsonl'), 'utf8').trim().split('\n').filter(Boolean) : []);

test('stores a valid submission', async () => {
  const r = await post(good());
  assert.strictEqual(r.status, 200);
  const rec = JSON.parse(lines().at(-1));
  assert.strictEqual(rec.email, 'pat@example.com');
  assert.strictEqual(rec.need, 'AI or automation');
});

test('rejects missing fields with per-field errors', async () => {
  const r = await post(good({ name: '', email: 'nope', message: 'hi' }), '10.0.0.2');
  assert.strictEqual(r.status, 422);
  const { errors } = await r.json();
  assert.deepStrictEqual(Object.keys(errors).sort(), ['email', 'message', 'name']);
});

test('rejects options outside the list', async () => {
  const r = await post(good({ need: 'Crypto' }), '10.0.0.3');
  assert.strictEqual(r.status, 422);
});

test('silently drops honeypot and too-fast submissions', async () => {
  const before = lines().length;
  assert.strictEqual((await post(good({ website: 'http://spam' }), '10.0.0.4')).status, 200);
  assert.strictEqual((await post(good({ t: Date.now() }), '10.0.0.4')).status, 200);
  assert.strictEqual(lines().length, before);
});

test('strips newlines from single-line fields', async () => {
  await post(good({ name: 'Pat\r\nBcc: x@evil.test' }), '10.0.0.5');
  assert.ok(!JSON.parse(lines().at(-1)).name.includes('\n'));
});

test('limits each IP to 5 per hour', async () => {
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await post(good(), '10.0.0.9')).status);
  assert.deepStrictEqual(codes, [200, 200, 200, 200, 200, 429]);
});

test('only POST /api/contact is accepted', async () => {
  assert.strictEqual((await fetch(`${base}/api/contact`)).status, 405);
  assert.strictEqual((await fetch(`${base}/other`)).status, 404);
});
