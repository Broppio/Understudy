// Codes that carry a whole saved item, so it can be added on another device without a server.
// Form: US1.<base64 of compressed JSON>.<7-character check>
import { fromBase64 } from './cards.js';

const MAX = 40e6; // characters of text, once unpacked

async function squeeze(bytes, Stream, limit = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(new Stream('deflate-raw')).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { reader.cancel().catch(() => {}); throw new Error('That code is too large.'); }
    parts.push(value);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

// Catches a code that was cut short or changed on the way.
function checkOf(text) {
  let a = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) a = Math.imul(a ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return a.toString(36).padStart(7, '0');
}

export async function makeCode(data) {
  const bytes = await squeeze(new TextEncoder().encode(JSON.stringify(data)), CompressionStream);
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const body = btoa(s).replace(/=+$/, '');
  return `US1.${body}.${checkOf(body)}`;
}

export async function readCode(text) {
  const flat = String(text ?? '').replace(/[\s\u200b-\u200d\u2060\ufeff]/g, ''); // messages often break long lines
  const found = flat.match(/US1\.([A-Za-z0-9+/]+)\.([a-z0-9]{7})/);
  if (!found) throw new Error(flat.includes('US1.') ? 'Part of that code is missing. Copy all of it and try again.' : 'That is not an Understudy code. Codes start with US1.');
  if (checkOf(found[1]) !== found[2]) throw new Error('That code was changed or cut short on the way. Copy it again, or send it as a file.');
  let data;
  try { data = JSON.parse(new TextDecoder().decode(await squeeze(fromBase64(found[1]), DecompressionStream, MAX))); } catch (e) {
    throw new Error(/too large/.test(e.message) ? e.message : 'That code could not be read.');
  }
  if (!data || typeof data !== 'object') throw new Error('That code could not be read.');
  return data;
}
