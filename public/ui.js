import { standalone } from './mode.js';

export { standalone };
export const state = { characters: [], worlds: [], scenarios: [], connections: [], chats: [], settings: { adult: {} }, kinds: {} };

// Builds elements. Text is always added as text, never as HTML.
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false && x !== ''));
  return el;
}
// replaceChildren with false or null in the list should add nothing.
const original = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function (...kids) { return original.apply(this, kids.filter((x) => x != null && x !== false && x !== '' && x !== undefined)); };

// On a phone running on its own, the whole app runs inside this page. Otherwise these
// functions talk to the server on the computer.
let core = null;
async function engine() {
  if (!core) {
    core = Promise.all([import('./core/core.js'), import('./core/disk-browser.js')])
      .then(async ([c, d]) => c.createCore({ disk: await d.openDisk(), canDetect: false }));
    core.catch(() => { core = null; });
    navigator.storage?.persist?.().catch(() => {});
  }
  return core;
}
const plain = (v) => JSON.parse(JSON.stringify(v));

// The pairing code stays in the address so that a Home Screen icon keeps it.
const pairKey = 'understudy-pair';
export const setPair = (code) => localStorage.setItem(pairKey, code);
const fromLink = new URLSearchParams(location.search).get('pair');
if (fromLink) setPair(fromLink);

export class NotPaired extends Error {}
const OFF = 'Understudy is not running. Start it on your computer, then reload this page.';

async function call(method, path, body, signal) {
  let res;
  try {
    const pair = localStorage.getItem(pairKey);
    res = await fetch(`api/${path}`, { method, signal, headers: { ...(body && { 'content-type': 'application/json' }), ...(pair && { 'x-pair': pair }) }, body: body && JSON.stringify(body) });
  } catch (e) { if (e.name === 'AbortError') throw e; throw new Error(OFF); }
  if (res.ok) return res;
  const message = (await res.json().catch(() => ({}))).error ?? `Something went wrong (${res.status}).`;
  throw res.status === 401 ? new NotPaired(message) : new Error(message);
}

async function local(method, path, body) {
  const c = await engine();
  const [name, query] = path.split('?');
  try { return await c.handle(method, name, body && plain(body), new URLSearchParams(query)); } catch (e) { throw new Error(c.explain(e)); }
}

export async function api(method, path, body) {
  if (standalone) return plain((await local(method, path, body)).json);
  return (await call(method, path, body)).json();
}

// Start something long. Resolves with its result, and reports progress on the way.
export async function events(path, body, on, signal = new AbortController().signal) {
  if (standalone) {
    const c = await engine();
    const r = await local('POST', path, body);
    try { return plain(await r.run((e) => on?.(e), signal)); } catch (e) { if (signal.aborted) throw e; throw new Error(c.explain(e)); }
  }
  const res = await call('POST', path, body, signal);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop();
    for (const p of parts) {
      if (!p.startsWith('data: ')) continue;
      const e = JSON.parse(p.slice(6));
      if (e.type === 'error') throw new Error(e.message);
      if (e.type === 'done') return e;
      on?.(e);
    }
  }
  throw new Error('The connection to Understudy was lost.');
}

// Save a file. On an iPhone this opens the share sheet, where "Save to Files" is.
export async function download(path, name) {
  let text;
  if (standalone) text = (await local('GET', path)).file;
  else text = await (await call('GET', path)).text();
  await hand(new File([text], name, { type: 'application/json' }));
}

async function hand(file) {
  if (matchMedia('(hover:none)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(file);
  const a = h('a', { href: url, download: file.name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export async function refresh() { Object.assign(state, await api('GET', 'state')); }
export const go = (to) => { location.hash = `#/${to}`; };

export async function savePicture(src, title) {
  if (!src) throw new Error('This picture has not loaded yet.');
  const [head, data] = src.split(',');
  const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: head.slice(5).split(';')[0] });
  const name = `${title.replace(/[^\p{L}\p{N} -]/gu, '').trim() || 'scene'}.${blob.type.split('/')[1].replace('jpeg', 'jpg')}`;
  await hand(new File([blob], name, { type: blob.type }));
}

export const money = (n) => (n === 0 ? '$0' : n < 0.01 ? 'less than 1 cent' : n < 1 ? `${(n * 100).toFixed(n < 0.1 ? 1 : 0)} cents` : `$${n.toFixed(2)}`);

let timer;
export function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(timer);
  timer = setTimeout(() => t.classList.remove('on'), Math.max(3500, text.length * 60));
}

export function ask(title, text, yes) {
  return new Promise((resolve) => {
    const d = h('dialog', { 'aria-label': title }, h('h2', {}, title), h('p', {}, text), h('div', { class: 'row' },
      h('button', { class: 'btn main', onclick: () => d.close('yes') }, yes), h('button', { class: 'btn', onclick: () => d.close('') }, 'Cancel')));
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); d.remove(); });
    document.body.append(d);
    d.showModal();
  });
}

export function gel(c) {
  if (c?.gel != null) return `var(--gel-${c.gel})`;
  let n = 0;
  for (const ch of String(c?.id ?? c?.name ?? '')) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  return `var(--gel-${n % 6})`;
}

// Give everyone in a scene their own colour, as far as six gels go.
export function light(people) {
  const used = new Set();
  return people.map((c) => {
    let g = Number(gel(c).match(/\d/)[0]);
    for (let i = 0; i < 6 && used.has(g); i++) g = (g + 1) % 6;
    used.add(g);
    return { ...c, gel: g };
  });
}

export function face(c, size = 's') {
  return h('span', { class: `face ${size}`, style: `--c:${gel(c)}`, 'aria-hidden': 'true' },
    c?.portrait ? h('img', { src: c.portrait, alt: '' }) : [...(c?.name || '?')][0].toUpperCase());
}

export const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'label' }, label), hint && h('span', { class: 'hint' }, hint), control);
export const textInput = (o, k, props = {}) => h('input', { type: 'text', value: o[k] ?? '', oninput: (e) => { o[k] = e.target.value; }, ...props });
export const textArea = (o, k, props = {}) => h('textarea', { value: o[k] ?? '', oninput: (e) => { o[k] = e.target.value; }, ...props });
export const check = (label, o, k, hint) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o[k], onchange: (e) => { o[k] = e.target.checked; } }),
  h('span', {}, label, hint && h('span', { class: 'soft small', style: 'display:block' }, hint)));
export const needAI = () => h('div', { class: 'notice' }, 'Connect an AI first. ', h('a', { href: '#/settings' }, 'Open Settings'));

// ---------- Codes ----------

async function copyText(text, box) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not allowed on this page: fall back */ }
  box.focus(); box.select(); box.setSelectionRange(0, text.length);
  return document.execCommand('copy');
}

function openDialog(d) {
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

// Shows the code for something that is saved.
export async function showCode(coll, id) {
  let got = await api('GET', `${coll}/${id}/code`);
  const box = h('textarea', { class: 'code', readonly: true, rows: 5, 'aria-label': 'Code', value: got.code, onfocus: () => box.select() });
  const size = h('p', { class: 'soft small', role: 'status' });
  const describe = () => { size.textContent = `${got.code.length.toLocaleString()} characters.${got.code.length > 4000 ? ' Some messaging apps cut off text this long. If yours does, save it as a file and send that.' : ''}`; };
  describe();
  const whole = { character: 'It holds the whole character', world: 'It holds the whole world', scenario: 'It holds the scenario with its world and characters', scene: 'It holds the whole scene so far, with its world and characters' }[got.kind];
  const d = h('dialog', { class: 'wide', 'aria-label': 'Code' }, h('h2', {}, `Code for ${got.name}`),
    h('p', {}, `${whole}, as last saved. On the other device, choose Use a code.${got.hasPictures ? ' Pictures drawn in the scene are left out.' : ''} Anyone with the code can read what is in it.`),
    box, size,
    got.hasPortraits && h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: true, onchange: async (e) => {
      try { got = await api('GET', `${coll}/${id}/code?portraits=${e.target.checked ? 1 : 0}`); box.value = got.code; describe(); } catch (err) { toast(err.message); }
    } }), h('span', {}, 'Include portraits', h('span', { class: 'soft small', style: 'display:block' }, 'Makes the code much longer'))),
    h('div', { class: 'row' },
      h('button', { class: 'btn main', onclick: async (e) => { const b = e.currentTarget; b.textContent = await copyText(got.code, box) ? 'Copied' : 'Select the code and copy it'; } }, 'Copy code'),
      h('button', { class: 'btn', onclick: () => hand(new File([got.code], `${got.name.replace(/[^\p{L}\p{N} -]/gu, '').trim() || got.kind} code.txt`, { type: 'text/plain' })) }, 'Save as a file'), h('button', { class: 'btn', onclick: () => d.close() }, 'Close')));
  openDialog(d);
}

// Takes a code from another device. Nothing already here is changed.
export function enterCode() {
  const box = h('textarea', { class: 'code', rows: 5, 'aria-label': 'Code', placeholder: 'US1.', autocapitalize: 'none', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' });
  const note = h('p', { class: 'small', role: 'status' });
  const file = h('input', { type: 'file', accept: '.txt,text/plain', hidden: true, onchange: async () => { if (file.files[0]) { box.value = await file.files[0].text(); file.value = ''; } } });
  const add = h('button', { class: 'btn main', onclick: async () => {
    if (!box.value.trim()) return box.focus();
    add.disabled = true;
    note.textContent = '';
    try {
      const r = await api('POST', 'codes', { code: box.value });
      const n = Object.values(r.added).reduce((a, b) => a + b, 0);
      d.close();
      toast(n ? `Added ${r.name}` : `${r.name} is already here`);
      go(r.coll === 'chats' ? `chat/${r.id}` : `${r.coll}/${r.id}`);
    } catch (e) { note.textContent = e.message; }
    add.disabled = false;
  } }, 'Add');
  const d = h('dialog', { class: 'wide', 'aria-label': 'Use a code' }, h('h2', {}, 'Use a code'),
    h('p', {}, 'Paste a code from another device. It is added next to what you have. Nothing here is replaced or deleted.'), box, file, note,
    h('div', { class: 'row' }, add, h('button', { class: 'btn', onclick: () => file.click() }, 'Open a code file'), h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel')));
  openDialog(d);
}
