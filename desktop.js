// Runs Understudy from the single-file program that build/make-exe.js creates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getRawAsset } from 'node:sea';
import { serve } from './app.js';

function files(name) {
  try { return Buffer.from(getRawAsset(name.slice(1))); } catch { return null; }
}

// Scenes live in the user's own app folder, so replacing the program never touches them.
// A "data" folder from the zip version is used instead if it sits beside the program.
function dataFolder() {
  if (process.env.UNDERSTUDY_DATA) return process.env.UNDERSTUDY_DATA;
  const beside = path.join(path.dirname(process.execPath), 'data');
  if (fs.existsSync(path.join(beside, 'library.json'))) return beside;
  return path.join(process.env.APPDATA || path.join(os.homedir(), '.local', 'share'), 'Understudy');
}

function openPage(url) {
  if (process.env.UNDERSTUDY_NO_BROWSER) return;
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => console.log(`Open ${url} in your browser.`)).unref();
}

process.title = 'Understudy';
const dataDir = dataFolder();
serve({ dataDir, files }, Number(process.env.PORT) || 4747).then(({ url, already }) => {
  openPage(url);
  if (already) return console.log('Understudy is already running. Opening it in your browser.');
  console.log(`Understudy is running at ${url}\nYour scenes are saved in ${dataDir}\n\nKeep this window open while you use it. Close it to stop Understudy.`);
}).catch((e) => {
  // Keep the window open long enough to read the message.
  console.error(`${e.message}\n\nPress Enter to close.`);
  process.stdin.once('data', () => process.exit(1));
});
