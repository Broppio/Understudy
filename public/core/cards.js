// Reads and writes the "Character Card" format other roleplay apps use (JSON or PNG).

export const fromBase64 = (b64) => Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0));
const utf8 = (bytes) => new TextDecoder().decode(bytes);
const latin1 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return s; };
const toBase64 = (bytes) => btoa(latin1(bytes));
const uint32 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;

function pngText(buf) {
  const out = {};
  let p = 8;
  while (p + 12 <= buf.length) {
    const len = uint32(buf, p);
    const type = latin1(buf.subarray(p + 4, p + 8));
    if (p + 12 + len > buf.length) break;
    if (type === 'tEXt') {
      const data = buf.subarray(p + 8, p + 8 + len);
      const z = data.indexOf(0);
      if (z > 0) out[latin1(data.subarray(0, z))] = latin1(data.subarray(z + 1));
    }
    if (type === 'IEND') break;
    p += 12 + len;
  }
  return out;
}

const str = (v) => (typeof v === 'string' ? v : '');
const entriesToLore = (entries) => Object.values(entries ?? {}).filter((e) => e && e.enabled !== false && !e.disable).map((e) => ({
  title: str(e.name) || str(e.comment) || [].concat(e.keys ?? e.key ?? [])[0] || 'Entry',
  keys: [].concat(e.keys ?? e.key ?? []).map(String),
  text: str(e.content),
  always: !!e.constant,
}));

export function importCard(buf, filename = '') {
  let json;
  const isPng = buf.length > 8 && uint32(buf, 0) === 0x89504e47;
  if (isPng) {
    const t = pngText(buf);
    const raw = t.ccv3 ?? t.chara;
    if (!raw) throw new Error('This picture has no character card inside it.');
    json = JSON.parse(utf8(fromBase64(raw)));
  } else {
    try { json = JSON.parse(utf8(buf)); } catch { throw new Error('This file is not a character card. Use a .json or .png card.'); }
  }
  if (json.understudy) return json; // our own export
  const d = json.data ?? json;
  if (!d.name && json.entries) {
    return { world: { name: filename.replace(/\.\w+$/, '') || 'Imported world', overview: '', lore: entriesToLore(json.entries) } };
  }
  if (!d.name) throw new Error('This file does not contain a character name.');
  const character = {
    name: str(d.name), tagline: '', source: str(d.creator) ? `Card by ${d.creator}` : '',
    age: '', ageGroup: 'unknown', realPerson: false,
    appearance: '', personality: [str(d.description), str(d.personality)].filter(Boolean).join('\n\n'),
    voice: '', backstory: str(d.scenario), abilities: '', relationships: '', goals: '',
    limits: str(d.system_prompt), greeting: str(d.first_mes), examples: str(d.mes_example),
    tags: [].concat(d.tags ?? []).map(String).slice(0, 12),
    portrait: isPng && buf.length < 3e6 ? `data:image/png;base64,${toBase64(buf)}` : '',
  };
  const lore = entriesToLore(d.character_book?.entries);
  return { character, ...(lore.length && { world: { name: `${d.name}'s world`, overview: '', lore } }) };
}

export function exportCard(c) {
  const section = (label, v) => (v ? `${label}: ${v}` : '');
  return {
    spec: 'chara_card_v2', spec_version: '2.0',
    data: {
      name: c.name,
      description: [section('Age', c.age), section('Appearance', c.appearance), section('Backstory', c.backstory),
        section('Abilities', c.abilities), section('Relationships', c.relationships), section('Goals', c.goals)].filter(Boolean).join('\n\n'),
      personality: [c.personality, section('Speech', c.voice)].filter(Boolean).join('\n\n'),
      scenario: '', first_mes: c.greeting ?? '', mes_example: c.examples ?? '',
      creator_notes: c.tagline ?? '', system_prompt: c.limits ?? '', post_history_instructions: '',
      alternate_greetings: [], tags: c.tags ?? [], creator: '', character_version: '1', extensions: {},
    },
  };
}
