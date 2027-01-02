// Dice, stats, health and items for one scene. The app rolls and keeps count; the AI only tells the story.
// Changes are stored on the turn that caused them and replayed, so retrying, rewinding
// or branching always gives the right totals.
export const STATS = ['Strength', 'Agility', 'Wits', 'Charm'];
const clamp = (n, lo, hi, or = lo) => (Number.isFinite(Number(n)) && n !== '' && n !== null ? Math.min(hi, Math.max(lo, Math.round(Number(n)))) : or);
const line = (v, max) => String(v ?? '').replace(/[<>|[\]\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export const gameOf = (chat) => ({ on: false, difficulty: 12, stats: STATS, people: {}, ...chat.game });
const baseOf = (game, id) => {
  const p = (Object.hasOwn(game.people, id) && game.people[id]) || {};
  const max = clamp(p.max, 1, 999, 10);
  return { max, hp: clamp(p.hp, 0, max, max), stats: Object.fromEntries(game.stats.map((s) => [s, clamp(p.stats?.[s], -5, 10, 1)])), items: (p.items ?? []).map((i) => ({ ...i })) };
};

const plain = (s) => line(s, 60).toLowerCase().replace(/^(a|an|the|some|his|her|their|my|your)\s+/, '').replace(/s$/, '');
const findItem = (items, name) => {
  const want = plain(name);
  const exact = items.find((i) => plain(i.name) === want);
  if (exact || want.length < 3) return exact;
  const near = items.filter((i) => plain(i.name).includes(want) || want.includes(plain(i.name)));
  return near.length === 1 ? near[0] : undefined;
};

export const eventsOf = (m) => [...(m.events?.[m.active] ?? []), ...(m.manual ?? [])];

function apply(p, e) {
  if (e.t === 'gain') {
    const have = p.items.find((i) => plain(i.name) === plain(e.item));
    if (have) have.qty = Math.min(999, have.qty + e.qty); else p.items.push({ name: e.item, qty: e.qty });
  } else if (e.t === 'lose') {
    const have = findItem(p.items, e.item);
    if (have) { have.qty -= e.qty; if (have.qty <= 0) p.items.splice(p.items.indexOf(have), 1); }
  } else if (e.t === 'hp') p.hp = Math.min(p.max, Math.max(0, p.hp + e.n));
}

// Where everyone stands after these turns: {id: {hp, max, stats, items}}
export function standing(chat, people, messages = chat.messages) {
  const game = gameOf(chat);
  const now = Object.fromEntries(people.map((c) => [c.id, baseOf(game, c.id)]));
  for (const m of messages) for (const e of eventsOf(m)) if (Object.hasOwn(now, e.who)) apply(now[e.who], e);
  return now;
}

export function d20() {
  const a = new Uint32Array(1);
  do crypto.getRandomValues(a); while (a[0] >= 4294967280); // keeps every face equally likely
  return 1 + (a[0] % 20);
}
export function roll(person, stat, mod, need) {
  const die = d20();
  return { t: 'roll', who: person.id, name: person.name, stat, die, mod, need, ok: die === 20 || (die !== 1 && die + mod >= need) };
}

// The AI notes changes as <<gain | Name | item | 1>>. Take them out of the text, finished or not.
export const strip = (text) => text.replace(/<<[^<>]*>>/g, '').replace(/<<[^<>]*>?$/, '').replace(/<$/, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();

// ---------- Shots ----------
// The AI is asked to note what gets used up, but models forget. Shots are counted here as well.
const AMMO = /\b(ammo|ammunition|bullets?|rounds?|cartridges?|shells?|slugs?|arrows?|bolts?|quarrels?|darts?|pellets?|rockets?|musket balls?)\b/i;
const SHOT = /\b(fires?|firing|fired|shoots?|shooting|shot|(?:pulls?|squeezes?|pulling|squeezing) the trigger|looses? (?:an? |the |another )?(?:arrow|bolt))\b/i;
const NOT = /\b(not|never|without|almost|nearly|about to|ready to|going to|threatens?|instead of|if|before)\b|n't\b|\bsho(?:ots?|oting|t)\b[^,]*\b(?:look|glance|glare|smile|grin|question|text|message)\b|fires? up|shot (?:of|glass)|(?:the|a|camp|open) fire\b/i;
const TIMES = { twice: 2, two: 2, three: 3, thrice: 3, four: 4, five: 5, six: 6 };

export function shotsIn(text, mine) {
  const said = mine && !text.includes('*') ? [text] : [...text.matchAll(/\*([^*]+)\*/g)].map((m) => m[1]);
  let n = 0;
  for (const bit of said.join('. ').split(/[.!?;\n]+/)) {
    if (!SHOT.test(bit) || NOT.test(bit)) continue;
    if (mine && !text.includes('*') && !/\bI\b|^\s*(fires?|shoots?)/i.test(bit)) continue;
    const many = bit.match(/\b(twice|thrice|two|three|four|five|six)\b(?: (?:times|shots|rounds|arrows|bolts))?/i);
    n += many && (/twice|thrice/i.test(many[1]) || many[0].includes(' ')) ? TIMES[many[1].toLowerCase()] : 1;
  }
  return Math.min(n, 12);
}
function ammoFor(items, text) {
  const all = items.filter((i) => AMMO.test(i.name));
  const like = (re) => all.find((i) => re.test(i.name));
  if (/crossbow/i.test(text)) return like(/bolt|quarrel/i);
  if (/\bbow\b|arrow/i.test(text)) return like(/arrow/i);
  if (/shotgun/i.test(text)) return like(/shell|slug/i) ?? (all.length === 1 ? all[0] : undefined);
  return all.length === 1 ? all[0] : undefined; // with several kinds, leave it to the AI
}
// What the user just did. A shot that needed a check counts once it has been rolled.
function justDone(chat) {
  const ms = chat.messages;
  const ai = ms.findLastIndex((m) => m.role === 'ai');
  const now = ms.slice(ai + 1);
  const words = now.map((m) => m.variants[m.active]);
  if (now.some((m) => eventsOf(m).some((e) => e.t === 'roll')) && ai > 0 && eventsOf(ms[ai]).some((e) => e.t === 'check') && ms[ai - 1].role === 'user') words.push(ms[ai - 1].variants[ms[ai - 1].active]);
  return words;
}
function countShots(text, chat, people, youId, now, out) {
  const did = new Map();
  const add = (id, t, n) => { if (id && n) { const d = did.get(id) ?? { n: 0, text: '' }; did.set(id, { n: d.n + n, text: `${d.text} ${t}` }); } };
  for (const w of justDone(chat)) add(youId, w, shotsIn(w, true));
  const bits = text.split(/\[\[\s*([^\]]{1,80}?)\s*\]\]:?/);
  for (let i = 1; i < bits.length; i += 2) add(people.find((c) => c.id !== youId && c.name.toLowerCase() === bits[i].toLowerCase())?.id, bits[i + 1], shotsIn(bits[i + 1], false));
  for (const [id, { n, text: t }] of did) {
    if (out.some((e) => e.who === id && (e.t === 'check' || (e.t === 'lose' && AMMO.test(e.item))))) continue;
    const ammo = ammoFor(now[id].items, `${t} ${now[id].items.filter((i) => /bow|gun/i.test(i.name)).map((i) => i.name).join(' ')}`);
    if (!ammo) continue;
    const e = { t: 'lose', who: id, name: people.find((c) => c.id === id).name, item: ammo.name, qty: Math.min(n, ammo.qty) };
    apply(now[id], e);
    out.push(e);
  }
}

export function readEvents(text, chat, people, youId) {
  const game = gameOf(chat);
  const now = standing(chat, people);
  const out = [];
  for (const [, inner] of text.matchAll(/<<([^<>]*)>>/g)) {
    const [kind, name, a, b] = inner.split(/[|]/).map((s) => s.trim());
    const who = people.find((c) => c.name.toLowerCase() === (name ?? '').toLowerCase()) ?? people.filter((c) => name && c.name.toLowerCase().split(' ').includes(name.toLowerCase())).find((c, i, all) => all.length === 1);
    if (!who || out.length >= 12) continue;
    const k = kind.toLowerCase();
    const at = { who: who.id, name: who.name };
    if ((k === 'gain' || k === 'lose') && line(a, 60)) {
      const e = { t: k, ...at, item: line(a, 60), qty: clamp(String(b ?? '').replace(/[^\d]/g, ''), 1, 99, 1) };
      if (k === 'lose') { // nobody can lose what they do not have
        const have = findItem(now[who.id].items, e.item);
        if (!have) continue;
        e.item = have.name; e.qty = Math.min(e.qty, have.qty);
      }
      apply(now[who.id], e);
      out.push(e);
    } else if (k === 'health') {
      const n = clamp(a, -99, 99, 0);
      if (n) out.push({ t: 'hp', ...at, n });
    } else if (k === 'check') {
      const stat = game.stats.find((s) => s.toLowerCase() === (a ?? '').toLowerCase());
      if (!stat || out.some((e) => e.who === who.id && ['check', 'roll'].includes(e.t))) continue;
      const need = clamp(b, 5, 25, game.difficulty);
      // The user rolls for their own character. The app rolls for everyone else at once.
      out.push(who.id === youId ? { t: 'check', ...at, stat, need } : roll(who, stat, now[who.id].stats[stat], need));
    }
  }
  countShots(text, chat, people, youId, now, out);
  return out;
}

// A check the user's character has been asked for and has not rolled yet.
export function pending(chat) {
  const last = chat.messages.at(-1);
  return (last?.role === 'ai' && eventsOf(last).find((e) => e.t === 'check' && e.who === chat.youId)) || null;
}

export const say = (e) => ({
  gain: `${e.name} gains ${e.item}${e.qty > 1 ? ` x${e.qty}` : ''}`,
  lose: `${e.name} loses ${e.item}${e.qty > 1 || /[^s]s$/.test(e.item) ? ` x${e.qty}` : ''}`,
  hp: `${e.name} ${e.n > 0 ? 'recovers' : 'loses'} ${Math.abs(e.n)} health`,
  check: `${e.name} needs ${e.need} on ${e.stat}`,
  roll: `${e.name} tries ${e.stat}: rolled ${e.die}${e.mod ? ` ${e.mod < 0 ? '-' : '+'} ${Math.abs(e.mod)} = ${e.die + e.mod}` : ''}, needed ${e.need}. ${e.ok ? 'Success' : 'Failure'}`,
})[e.t] ?? '';

// What the AI is told each turn.
export function brief(chat, people, messages) {
  const game = gameOf(chat);
  const now = standing(chat, people, messages);
  const from = messages.findLastIndex((m) => m.role === 'ai');
  const rolls = messages.slice(Math.max(0, from)).flatMap(eventsOf).filter((e) => e.t === 'roll');
  const d = game.difficulty;
  return [
    'This scene uses dice, health and items. The app keeps count, and this list is always right:',
    ...people.map((c) => { const p = now[c.id]; return `- ${c.name}${c.id === chat.youId ? " (the user's character)" : ''}: health ${p.hp} of ${p.max}${p.hp ? '' : ', down and unable to act until helped'}. ${Object.entries(p.stats).map(([k, v]) => `${k} ${v}`).join(', ')}. Carries ${p.items.length ? p.items.map((i) => i.name + (i.qty > 1 ? ` x${i.qty}` : '')).join(', ') : 'nothing of note'}.`; }),
    rolls.length && `The dice have decided these. Play them out now, and do not soften or change them:\n${rolls.map((e) => `- ${e.name} tried something with ${e.stat} and ${e.ok ? 'succeeded' : 'failed'}${e.die === 20 ? ' brilliantly' : e.die === 1 ? ' badly' : ''}.`).join('\n')}`,
    `Nobody can use or hand over something they do not carry. A weapon needs its ammunition on the list: with none left, it does not fire.
Things get used up. You decide when, from what happens in the last turns, including what the user's character just did: each shot spends ammunition, food is eaten, a potion is drunk, a torch burns out, a rope snaps, a lockpick breaks, coins are paid. Note every one of these as a lose line, with how many were used. Something that only gets used, like a sword or a key, stays.
Never write numbers, dice or totals in the story.
If something really changes in your turn, put one line for each change at the very end, in exactly this form:
<<gain | Name | item | 1>>
<<lose | Name | bullets | 2>>
<<health | Name | -2>>
Handing something over is one lose and one gain. If someone tries something risky and it could go either way, do not decide it. Stop there and end with a check, using one of ${game.stats.join(', ')} and a difficulty from ${d - 4} (easy) through ${d} to ${d + 4} (hard):
<<check | Name | ${game.stats[0]} | ${d}>>
Turns where nothing changes need none of these lines.`,
  ].filter(Boolean).join('\n');
}

export const SETUP = (chat, people, world) => {
  const game = gameOf(chat);
  const S = { type: 'string' };
  const I = { type: 'integer' };
  const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
  return {
    system: 'You set up characters for a light role-playing game. Read who they are and give each one numbers and belongings that fit.',
    messages: [{ role: 'user', content: `${world ? `The world: ${world.name}. ${world.overview ?? ''}\n\n` : ''}${people.map((c) => `## ${c.name}\n${[c.tagline, c.age, c.appearance, c.personality, c.abilities].filter(Boolean).join('\n')}`).join('\n\n')}\n\nFor every character, give a number from -2 (poor) through 1 (ordinary) to 5 (exceptional) for each of: ${game.stats.join(', ')}. Health is 10 for an ordinary adult, from 4 to 30. List two to five things they would really be carrying, with short plain names.` }],
    schema: obj({ people: { type: 'array', items: obj({ name: S, health: I, stats: { type: 'array', items: obj({ stat: { type: 'string', enum: game.stats }, value: I }) }, items: { type: 'array', items: obj({ name: S, qty: I }) } }) } }),
    effort: 'low', maxTokens: 4096,
  };
};

const cleanItems = (v) => (Array.isArray(v) ? v : []).map((i) => ({ name: line(i?.name, 60), qty: clamp(i?.qty, 1, 999, 1) })).filter((i) => i.name).slice(0, 60);
export const cleanStats = (v) => {
  const names = [...new Map((Array.isArray(v) ? v : []).map((s) => line(s, 20)).filter(Boolean).map((s) => [s.toLowerCase(), s])).values()].slice(0, 8);
  return names.length ? names : STATS;
};
export const cleanPerson = (p, stats) => {
  const max = clamp(p?.max, 1, 999, 10);
  return { max, hp: clamp(p?.hp, 0, max, max), stats: Object.fromEntries(stats.map((s) => [s, clamp(p?.stats?.[s], -5, 10, 1)])), items: cleanItems(p?.items) };
};
export const cleanDifficulty = (v) => clamp(v, 5, 20, 12);

// For scenes that arrive in a code. `at` turns an id from there into an id here.
export function cleanGame(g, at) {
  if (!g || typeof g !== 'object') return undefined;
  const stats = cleanStats(g.stats);
  return {
    on: g.on === true, difficulty: cleanDifficulty(g.difficulty), stats,
    people: Object.fromEntries(Object.entries(g.people && typeof g.people === 'object' ? g.people : {}).filter(([id]) => at(id)).map(([id, p]) => [at(id), cleanPerson(p, stats)])),
  };
}
export const cleanEvents = (list, at) => (Array.isArray(list) ? list : []).filter((e) => e && at(e.who)).slice(0, 40).flatMap((e) => {
  const who = { who: at(e.who), name: line(e.name, 80) };
  if (e.t === 'gain' || e.t === 'lose') return line(e.item, 60) ? [{ t: e.t, ...who, item: line(e.item, 60), qty: clamp(e.qty, 1, 999, 1) }] : [];
  if (e.t === 'hp') return [{ t: 'hp', ...who, n: clamp(e.n, -999, 999, 0) }];
  if (e.t === 'check') return [{ t: 'check', ...who, stat: line(e.stat, 20), need: clamp(e.need, 1, 40, 12) }];
  if (e.t === 'roll') return [{ t: 'roll', ...who, stat: line(e.stat, 20), die: clamp(e.die, 1, 20, 1), mod: clamp(e.mod, -5, 10, 0), need: clamp(e.need, 1, 40, 12), ok: e.ok === true }];
  return [];
});
