// Builds the single-file program: node build/make-exe.js [win|linux]
// It is the official Node.js program with Understudy packed inside it.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { inject } from 'postject';
import * as ResEdit from 'resedit';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist');
const target = process.argv[2] ?? 'win';
const version = process.version; // the packed code must match the Node.js that runs it
const { version: appVersion } = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
fs.mkdirSync(out, { recursive: true });

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const pub = path.join(root, 'public');

await build({ entryPoints: [path.join(root, 'desktop.js')], bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: path.join(out, 'app.cjs') });
// Relative names in a fixed order, so every computer builds exactly the same program.
fs.writeFileSync(path.join(out, 'sea.json'), JSON.stringify({
  main: 'app.cjs', output: 'app.blob', disableExperimentalSEAWarning: true,
  assets: Object.fromEntries(walk(pub).map((f) => [path.relative(pub, f).replaceAll(path.sep, '/'), path.relative(out, f).replaceAll(path.sep, '/')]).sort((a, b) => (a[0] < b[0] ? -1 : 1))),
}));
execFileSync(process.execPath, ['--experimental-sea-config', 'sea.json'], { stdio: 'inherit', cwd: out });

async function officialWindowsNode() {
  const site = `https://nodejs.org/dist/${version}`;
  const get = async (p) => { const r = await fetch(`${site}/${p}`); if (!r.ok) throw new Error(`${p}: ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
  const [exe, sums] = await Promise.all([get('win-x64/node.exe'), get('SHASUMS256.txt')]);
  const want = sums.toString().split('\n').find((l) => l.endsWith(' win-x64/node.exe'))?.split(' ')[0];
  if (!want || createHash('sha256').update(exe).digest('hex') !== want) throw new Error('The Node.js download does not match its published checksum.');
  return exe;
}

// Node looks for this marker to know that an app is packed inside it.
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const blob = fs.readFileSync(path.join(out, 'app.blob'));

function lightFuse(exe) {
  const at = exe.indexOf(`${FUSE}:0`);
  if (at < 0 || exe.indexOf(`${FUSE}:0`, at + 1) >= 0) throw new Error('This Node.js version cannot be packed.');
  exe[at + FUSE.length + 1] = '1'.charCodeAt(0);
  return exe;
}

// Pack the app in as a Windows resource, with its own name and icon. This also drops Node's signature, which no longer applies.
function packWindows(exe) {
  const pe = ResEdit.NtExecutable.from(exe, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(pe);
  const png = fs.readFileSync(path.join(root, 'build/icon-256.png'));
  const icon = ResEdit.Data.RawIconItem.from(png, 256, 256, 32);
  for (const group of ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)) ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, [icon]);
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const [major, minor, patch] = appVersion.split('.').map(Number);
  info.setFileVersion(major, minor, patch, 0);
  info.setProductVersion(major, minor, patch, 0);
  for (const lang of info.getAllLanguagesForStringValues()) {
    info.setStringValues(lang, { ProductName: 'Understudy', FileDescription: 'Understudy', OriginalFilename: 'Understudy.exe', InternalName: 'Understudy', CompanyName: 'Understudy' });
  }
  info.outputToResourceEntries(res.entries);
  const RCDATA = 10;
  res.entries.push({ type: RCDATA, id: 'NODE_SEA_BLOB', lang: 1033, codepage: 1200, bin: new Uint8Array(blob).buffer });
  res.outputResource(pe);
  return lightFuse(Buffer.from(pe.generate()));
}

const file = path.join(out, target === 'win' ? 'Understudy.exe' : 'understudy');
if (target === 'win') fs.writeFileSync(file, packWindows(await officialWindowsNode()));
else {
  fs.writeFileSync(file, fs.readFileSync(process.execPath), { mode: 0o755 });
  await inject(file, 'NODE_SEA_BLOB', blob, { sentinelFuse: FUSE });
}
console.log(`${file} ${(fs.statSync(file).size / 1e6).toFixed(0)} MB`);
