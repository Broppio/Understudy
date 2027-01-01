// Starts the built program and checks that it really works: node build/check-exe.js dist/Understudy.exe
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-check-'));
const url = 'http://localhost:4855';
const env = { ...process.env, UNDERSTUDY_DATA: path.join(dir, 'library'), UNDERSTUDY_NO_BROWSER: '1', PORT: '4855' };
const start = () => {
  const p = spawn(path.resolve(process.argv[2]), { env, cwd: dir });
  p.out = '';
  p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
  p.done = new Promise((r) => p.on('exit', r));
  return p;
};
const ready = async (p) => {
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch(`${url}/api/state`)).json(); } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error(`It did not start. ${p.out}`);
};
const first = start();
try {
  assert.equal((await ready(first)).characters.length, 3);
  for (const f of ['', 'app.js', 'core/core.js', 'style.css', 'fonts/literata-latin-wght-normal.woff2']) assert.equal((await fetch(`${url}/${f}`)).status, 200, f);
  assert.match(await (await fetch(`${url}/mode.js`)).text(), /false/);
  const post = (p, b) => fetch(`${url}/api/${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
  const chat = await post('chats', { scenarioId: 'starter-scenario-eleven' });
  assert.equal(chat.messages.length, 1);
  const second = start(); // opening it twice must not break anything
  await second.done;
  assert.match(second.out, /already running/);
  first.kill(); await first.done;
  const again = start();
  try { assert.equal((await ready(again)).chats[0].id, chat.id, 'scenes survive a restart'); } finally { again.kill(); await again.done; }
  console.log('The program works.');
} finally { first.kill(); await first.done; fs.rmSync(dir, { recursive: true, force: true }); }
