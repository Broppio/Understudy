import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { createCore, HttpError, explain } from './public/core/core.js';
import { ProviderError } from './public/core/providers.js';
import { openDisk } from './disk-node.js';

// Reads a file of the web page, such as "/style.css", from the public folder.
export function folderFiles(root) {
  return (name) => {
    const file = path.join(root, path.normalize(name));
    return file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
  };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };
const MAX_BODY = 60e6;

const newCode = () => Array.from({ length: 10 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[randomInt(31)]).join('');

// Addresses a phone on the same Wi-Fi could use, most likely first.
function lanAddresses() {
  const home = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .map((i) => i.address).sort((a, b) => home(a) - home(b));
}

export function createApp({ dataDir, files, localApps, phonePort = 4748 }) {
  const core = createCore({ disk: openDisk(dataDir), localApps });
  const { db } = core;

  // ---------- Phone access: a second door, closed by default, that needs a code ----------

  let phone = null;
  let misses = [];

  function paired(req) {
    misses = misses.filter((t) => t > Date.now() - 60000);
    if (misses.length >= 20) throw new HttpError(429, 'Too many wrong codes. Wait a minute, then try again.');
    const sent = Buffer.from(String(req.headers['x-pair'] ?? ''));
    const code = Buffer.from(db.settings.phone?.code ?? '');
    if (code.length && sent.length === code.length && timingSafeEqual(sent, code)) return true;
    if (sent.length) misses.push(Date.now());
    return false;
  }

  async function setPhone(on) {
    if (on && !phone) {
      const s = http.createServer((req, res) => answer(req, res, true));
      await new Promise((ok, no) => {
        s.once('error', () => no(new HttpError(500, `Port ${phonePort} is already in use on this computer.`)));
        s.listen(phonePort, '0.0.0.0', ok);
      });
      phone = s;
    } else if (!on && phone) {
      phone.closeAllConnections();
      phone.close();
      phone = null;
    }
  }

  function phoneInfo() {
    const port = phone?.address().port;
    const code = db.settings.phone?.code;
    return { on: !!phone, code: phone ? code : null, links: phone ? lanAddresses().map((ip) => `http://${ip}:${port}/?pair=${code}`) : [] };
  }

  async function phoneRoute(method, body) {
    if (method === 'PUT') {
      await setPhone(!!body.on);
      const old = db.settings.phone;
      db.settings.phone = { on: !!body.on, code: body.newCode || !old?.code ? newCode() : old.code };
      db.saveSettings();
    }
    return { json: phoneInfo() };
  }

  // ---------- HTTP ----------

  async function readJson(req) {
    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
    const chunks = [];
    let size = 0;
    for await (const ch of req) {
      size += ch.length;
      if (size > MAX_BODY) throw new HttpError(413, 'That file is too large.');
      chunks.push(ch);
    }
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (v && typeof v === 'object') return v;
    } catch { /* fall through */ }
    throw new HttpError(400, 'The request could not be read.');
  }

  async function streamEvents(res, run) {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const send = (e) => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(e)}\n\n`); };
    const beat = setInterval(() => res.write(': waiting\n\n'), 15000);
    try {
      send({ type: 'done', ...(await run(send, gone.signal)) });
    } catch (e) {
      if (!gone.signal.aborted) send({ type: 'error', message: explain(e) });
    } finally {
      clearInterval(beat);
      res.end();
    }
  }

  function serveStatic(res, pathname) {
    // The same files run on their own on a phone. Here, the page talks to this server instead.
    if (pathname === '/mode.js') {
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
      return res.end('export const standalone = false;\n');
    }
    const name = pathname === '/' ? '/index.html' : pathname;
    const hidden = /^\/(manifest\.webmanifest|sw\.js)$/.test(name); // only for the standalone app
    const content = hidden ? null : files(name);
    if (!content) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(name)] ?? 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(content);
  }

  async function answer(req, res, fromPhone) {
    try {
      // Other websites can't reach the app, even through a name that points at this computer.
      const host = req.headers.host ?? '';
      const okHost = fromPhone ? /^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(host) : /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
      const origin = req.headers.origin;
      if (!okHost || (origin && origin !== `http://${host}`)) throw new HttpError(403, 'Not allowed.');
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) return serveStatic(res, decodeURIComponent(url.pathname));
      if (fromPhone && !paired(req)) throw new HttpError(401, 'This phone is not paired yet.');

      const name = url.pathname.slice(5);
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {};
      if (name === 'phone' && fromPhone) throw new HttpError(403, 'Change phone access on the computer.');
      const r = name === 'phone' ? await phoneRoute(req.method, body) : await core.handle(req.method, name, body, url.searchParams);
      if (r.run) return await streamEvents(res, r.run);
      const type = { 'content-type': 'application/json', 'cache-control': 'no-store' };
      if (r.file) {
        res.writeHead(200, { ...type, 'content-disposition': `attachment; filename="${r.name}"` });
        return res.end(r.file);
      }
      res.writeHead(r.status ?? 200, type);
      res.end(JSON.stringify(r.json));
    } catch (e) {
      if (res.headersSent) return res.end();
      const status = e instanceof HttpError ? e.status : e instanceof ProviderError ? 502 : e instanceof URIError ? 400 : 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: explain(e) }));
    }
  }

  const server = http.createServer((req, res) => answer(req, res, false));
  return { server, db, setPhone, resumePhone: async () => { if (db.settings.phone?.on) await setPhone(true); } };
}

// Start listening. Resolves with the address, or null if Understudy is already running there.
export async function serve(options, port) {
  const url = `http://localhost:${port}`;
  const app = createApp({ ...options, phonePort: port + 1 });
  try {
    await new Promise((ok, no) => { app.server.once('error', no); app.server.listen(port, '127.0.0.1', ok); });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const page = await fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.text()).catch(() => '');
    if (page.includes('<title>Understudy</title>')) return { url, already: true };
    throw new Error(`Another program is using port ${port} on this computer. Close it, then start Understudy again.`);
  }
  await app.resumePhone().catch((e) => console.error(`Phone access could not start. ${e.message}`));
  return { url, already: false };
}
