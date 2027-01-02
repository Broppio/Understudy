import { Store } from './store.js';
import * as P from './providers.js';
import * as Q from './prompts.js';
import { research } from './research.js';
import { IMAGE_KINDS, draw, writePrompt, listImageModels } from './images.js';
import { makeCode, readCode } from './codes.js';
import * as G from './game.js';
import { cleanTuning, spoken, tune } from './tuning.js';
import { tally, blank } from './cost.js';
import { createBackups, compare, restore } from './backup.js';
import { transcribe } from './speech.js';
import { importCard, exportCard, fromBase64 } from './cards.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const must = (v, message, status = 404) => { if (!v) throw new HttpError(status, message); return v; };
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

const FIELDS = {
  characters: ['name', 'tagline', 'source', 'age', 'ageGroup', 'realPerson', 'appearance', 'personality', 'voice', 'backstory', 'abilities', 'relationships', 'goals', 'limits', 'greeting', 'examples', 'tags', 'portrait', 'unsure', 'references', 'tuning'],
  worlds: ['name', 'tagline', 'source', 'overview', 'rules', 'tone', 'lore', 'unsure', 'references'],
  scenarios: ['name', 'tagline', 'worldId', 'castIds', 'youId', 'setup', 'goal', 'secret', 'opening', 'tone'],
  connections: ['name', 'kind', 'baseUrl', 'model', 'apiKey', 'contextTokens', 'temperature', 'adultOk', 'app', 'priceIn', 'priceOut'],
};
const KIND_OF = { characters: 'character', worlds: 'world', scenarios: 'scenario', chats: 'scene' };
const LISTS = ['tags', 'unsure', 'references', 'castIds', 'lore'];

function clean(coll, body) {
  const x = pick(body, FIELDS[coll]);
  for (const k of LISTS) if (k in x) x[k] = Array.isArray(x[k]) ? x[k].filter((v) => v != null) : [];
  for (const [k, v] of Object.entries(x)) {
    if (typeof v === 'number' && !['contextTokens', 'temperature', 'priceIn', 'priceOut'].includes(k)) x[k] = String(v);
  }
  if (x.lore) {
    x.lore = x.lore.map((l) => ({
      title: String(l.title ?? ''), text: String(l.text ?? ''), always: !!l.always,
      keys: (Array.isArray(l.keys) ? l.keys : []).map(String),
    }));
  }
  if ('tuning' in x) { x.tuning = cleanTuning(x.tuning); if (!x.tuning) delete x.tuning; }
  if (x.portrait && !/^data:image\/(png|jpeg|webp|gif);base64,/.test(x.portrait)) x.portrait = '';
  return x;
}

// The whole app behind one function: handle(method, path, body, query).
// It returns {json}, {file} or {run}, where run(send, signal) streams its progress.
export function createCore({ disk, localApps, canDetect = true }) {
  const db = new Store(disk);
  const busy = new Map(); // chat id -> AbortController
  const abortBusy = (id) => busy.get(id)?.abort();

  // Everything except keys, settings and drawn pictures, which are too large.
  const snapshot = () => ({
    understudy: 1, ...Object.fromEntries(['characters', 'worlds', 'scenarios'].map((k) => [k, [...db[k].values()]])),
    chats: [...db.chats.values()].map((ch) => ({ ...ch, messages: ch.messages.map(({ pictures, ...x }) => x) })),
  });
  const backups = createBackups({ db, disk, snapshot });

  // ---------- What it costs ----------

  const monthNow = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  function count(chat, change) {
    const m = monthNow();
    db.settings.usage = Object.fromEntries(Object.entries({ ...db.settings.usage, [m]: change(db.settings.usage?.[m]) }).sort().slice(-12));
    db.saveSettings();
    if (chat && db.chats.has(chat.id)) { chat.usage = change(chat.usage); db.saveChat(chat); }
  }
  const metered = (conn, chat) => ({ ...conn, contextTokens: Number(conn.contextTokens) || P.KINDS[conn.kind].contextTokens, meter: (u) => count(chat, (t) => tally(t, conn, u)) });
  const addOne = (k) => (t) => ({ ...blank(), ...t, [k]: (t?.[k] ?? 0) + 1 });

  const publicConn = ({ apiKey, ...c }) => ({ ...c, hasKey: !!apiKey, local: P.isLocal(c), adultAllowed: Q.adultAllowedOn(c) });
  const defaultConn = () => db.connections.get(db.settings.connectionId) ?? [...db.connections.values()][0] ?? null;

  // Chats keep a copy of each character, so a scene still opens after one is deleted.
  const person = (chat, id) => db.characters.get(id) ?? chat.people?.[id];
  const castOf = (chat) => chat.castIds.map((id) => person(chat, id)).filter(Boolean);
  const youOf = (chat) => (chat.youId ? person(chat, chat.youId) ?? { name: 'You' } : null); // null: the user is watching

  const blockFor = (chat) => Q.adultBlock(db.settings, db.connections, [...castOf(chat), youOf(chat)].filter(Boolean));

  // Pictures: off in every scene until the user turns them on there, and capped.
  const picturesOf = (chat) => ({ on: false, limit: 10, used: 0, style: '', ...chat.pictures });
  function pictureBlock(chat) {
    if (!db.settings.images) return 'Connect an image service in Settings first.';
    if (chat.adult) return 'Pictures are not available while explicit content is on in this scene.';
    const real = [...castOf(chat), youOf(chat)].find((c) => c?.realPerson);
    if (real) return `${real.name} is a real person, so this scene has no pictures.`;
    return null;
  }

  // Delete saved pictures, except any that another scene (such as a branch) still shows.
  function dropPictures(messages) {
    const ids = messages.flatMap((m) => m.pictures ?? []).map((p) => p.id);
    if (!ids.length) return;
    const kept = new Set([...db.chats.values()].flatMap((c) => c.messages.flatMap((m) => m.pictures ?? [])).map((p) => p.id));
    for (const id of ids) if (!kept.has(id)) disk.remove(`pictures/${id}`);
  }

  const peopleOf = (chat) => [...castOf(chat), youOf(chat)].filter((c) => c?.id);
  const gameView = (chat) => {
    const { on, difficulty, stats } = G.gameOf(chat);
    return { on, difficulty, stats, people: on ? G.standing(chat, peopleOf(chat)) : {}, check: on ? G.pending(chat) : null };
  };

  function chatView(chat) {
    return {
      ...chat, cast: castOf(chat), you: youOf(chat), game: gameView(chat), usage: { ...blank(), ...chat.usage },
      world: db.worlds.get(chat.worldId) ?? null, scenario: db.scenarios.get(chat.scenarioId) ?? null,
      adultBlock: blockFor(chat), pictures: picturesOf(chat), pictureBlock: pictureBlock(chat), busy: busy.has(chat.id),
    };
  }

  function chatSummary(chat) {
    const last = chat.messages.at(-1);
    return {
      id: chat.id, title: chat.title, updatedAt: chat.updatedAt, count: chat.messages.length,
      cast: castOf(chat).map((c) => c.id), names: castOf(chat).map((c) => c.name), you: youOf(chat)?.name ?? null,
      world: db.worlds.get(chat.worldId)?.name ?? '',
      last: last ? Q.activeText(last).replace(/\[\[.*?\]\]/g, '').replace(/\*/g, '').trim().slice(0, 160) : '',
    };
  }

  const publicService = (i) => i && { kind: i.kind, baseUrl: i.baseUrl, model: i.model, hasKey: !!imageKey(i) };
  const publicImages = () => publicService(db.settings.images);
  // An image service at the same address as a text connection can share its key.
  function imageKey(i) {
    if (i.apiKey) return i.apiKey;
    const origin = new URL(i.baseUrl).origin;
    return [...db.connections.values()].find((c) => c.apiKey && new URL(c.baseUrl).origin === origin)?.apiKey ?? '';
  }
  const imageConn = () => ({ ...must(db.settings.images, 'Connect an image service in Settings first.', 400), apiKey: imageKey(db.settings.images) });

  const state = () => ({
    characters: [...db.characters.values()], worlds: [...db.worlds.values()], scenarios: [...db.scenarios.values()],
    connections: [...db.connections.values()].map(publicConn),
    chats: [...db.chats.values()].map(chatSummary).sort((a, b) => b.updatedAt - a.updatedAt),
    settings: { images: publicImages(), speech: publicService(db.settings.speech), usage: db.settings.usage ?? {}, month: monthNow(), exportedAt: db.settings.exportedAt ?? null, theme: db.settings.theme, adult: db.settings.adult, connectionId: defaultConn()?.id ?? null }, kinds: P.KINDS,
  });

  // ---------- Scenes ----------

  const message = (role, speakerId, speakerName, text) => ({ id: crypto.randomUUID(), role, speakerId, speakerName, variants: [text], active: 0, at: Date.now() });

  function startChat(body) {
    const scenario = body.scenarioId ? must(db.scenarios.get(body.scenarioId), 'That scenario no longer exists.') : null;
    const watch = !!body.watch;
    const lead = db.characters.get(scenario?.youId); // who the scenario was written around
    const castIds = [...new Set(body.castIds ?? [...(scenario?.castIds ?? []), watch && scenario?.youId])].filter((id) => db.characters.has(id));
    // Nobody has to be cast. Without a role, the user directs, and can step in later.
    const youId = watch ? null : body.youId !== undefined ? body.youId || null : lead?.id ?? null;
    const you = youId && must(db.characters.get(youId), 'That character no longer exists.', 400);
    const cast = castIds.filter((id) => id !== youId).map((id) => db.characters.get(id));
    const worldId = body.worldId !== undefined ? body.worldId : scenario?.worldId;
    const copy = ({ portrait, references, ...c }) => c;
    const chat = {
      title: String(body.title || scenario?.name || cast.map((c) => c.name).join(', ') || db.worlds.get(worldId)?.name || 'New scene').slice(0, 120),
      scenarioId: scenario?.id ?? null, worldId: worldId || null, castIds: cast.map((c) => c.id), youId,
      people: Object.fromEntries([...cast, you].filter(Boolean).map((c) => [c.id, copy(c)])),
      length: 'medium', note: String(body.note ?? ''), facts: '', memory: { text: '', through: null }, adult: false, connectionId: null, messages: [],
      lead: you ? null : lead?.name ?? null, pictures: { on: body.pictures === true, limit: 10, used: 0, style: '' },
      ...(body.game === true && { game: { on: true } }),
    };
    // Without the user in it, a scene opens on the scenario's text only if nobody it speaks to is missing.
    const spoken = scenario?.opening ?? '';
    const written = you ? spoken || cast[0]?.greeting : castIds.includes(lead?.id) || !/\{\{user\}\}|<USER>/i.test(spoken) ? spoken : '';
    const opening = Q.fillOpening(body.opening || written || '', you?.name ?? lead?.name ?? 'someone', cast[0]?.name ?? '').trim();
    if (opening) {
      const speaker = scenario || body.opening ? null : cast[0];
      chat.messages.push(message('ai', speaker?.id ?? null, speaker?.name ?? 'Narrator', opening));
    }
    return db.put('chats', chat);
  }

  const idle = (chat) => { if (busy.has(chat.id)) throw new HttpError(409, 'Wait for the current reply to finish, or stop it first.'); };

  function forgetIfCut(chat) {
    if (chat.memory?.through && !chat.messages.some((m) => m.id === chat.memory.through)) chat.memory = { text: '', through: null };
  }

  const unsummarised = (chat, msgs = chat.messages) => {
    const at = chat.memory?.through ? msgs.findIndex((m) => m.id === chat.memory.through) : -1;
    return msgs.slice(at + 1);
  };

  // Fold older turns into the written memory once the history fills the model's space.
  async function keepMemory(chat, conn, budget, history, signal, status) {
    const size = (ms) => ms.reduce((n, m) => n + Q.estimateTokens(Q.tagged(m)), 0);
    for (let pass = 0; pass < 6 && size(history) > budget * 0.85 && history.length > 4; pass++) {
      status('Remembering earlier events');
      const chunk = [];
      const limit = Math.min(conn.contextTokens * 0.55, size(history) - budget * 0.45);
      while (history.length > 4 && (!chunk.length || size(chunk) < limit)) chunk.push(history.shift());
      try {
        const { text } = await P.complete(conn, { ...Q.memoryRequest(chat.memory.text, chunk), signal });
        if (!text.trim()) throw new Error('empty');
        chat.memory = { text: text.trim(), through: chunk.at(-1).id };
        db.saveChat(chat);
      } catch (e) {
        if (signal.aborted) throw e;
        status('Could not update the memory this time');
        break; // oldest turns are simply left out of this request
      }
    }
    while (history.length > 2 && size(history) > budget) history.shift();
    return history;
  }

  async function generate(chat, body, send, signal) {
    const mode = ['reply', 'regenerate', 'continue', 'suggest'].includes(body.mode) ? body.mode : 'reply';
    const cast = castOf(chat);
    const you = youOf(chat);
    if (!you && mode === 'suggest') throw new HttpError(400, 'You are watching this scene. Step into a role first.');
    const world = db.worlds.get(chat.worldId);
    const adult = chat.adult && !blockFor(chat);
    const conn = adult ? Q.adultConnection(db.settings, db.connections) : db.connections.get(chat.connectionId) ?? defaultConn();
    must(conn, 'Connect an AI in Settings first.', 400);

    const last = chat.messages.at(-1);
    if (mode === 'regenerate' || mode === 'continue') {
      if (last?.role !== 'ai') throw new HttpError(400, 'The last turn is not from the AI.');
    }
    let speaker = body.speaker ?? 'auto';
    if (mode === 'regenerate') speaker = last.asked ?? last.speakerId ?? 'auto';
    const asked = speaker;
    if (speaker !== 'auto' && speaker !== 'narrator') speaker = cast.find((c) => c.id === speaker) ?? 'auto';

    const ctx = metered(conn, chat);
    const people = peopleOf(chat);
    const playing = G.gameOf(chat).on && mode !== 'suggest';
    const source = mode === 'regenerate' ? chat.messages.slice(0, -1) : chat.messages;
    const recent = Q.transcript(source.slice(-4));
    const lore = Q.triggeredLore(world, recent);
    const system = Q.sceneSystem({ cast, you, world, scenario: db.scenarios.get(chat.scenarioId), chat, adult });
    const tail = Q.turnDirective({ mode, speaker, cast, you, chat, lore, quiet: quietOne(cast, source), game: playing ? G.brief(chat, people, source) : '' });
    const reserve = Math.min(2048, ctx.contextTokens * 0.2);
    const room = ctx.contextTokens - Q.estimateTokens(system + tail + Q.memoryText(chat)) - reserve;
    const history = await keepMemory(chat, ctx, Math.max(600, room), [...unsummarised(chat, source)], signal, (text) => send({ type: 'status', text }));

    const req = { system, tail, messages: Q.toMessages(history, Q.memoryText(chat)), maxTokens: 2048, signal };
    const inner = new AbortController();
    req.signal = AbortSignal.any([signal, inner.signal]);

    let raw = '';
    let text = '';
    let failure = null;
    const tidy = (t) => {
      let s = P.stripThinking(t);
      if (mode === 'suggest') return Q.unquote(s.replace(/^\s*\[\[[^\]]*\]\]\s*/, '').split('[[')[0]); // only the user's own part
      // Hold back an unfinished tag at the very end while streaming.
      return Q.unquote(G.strip(Q.cutAtUser(s, you?.name).text));
    };
    try {
      for await (const part of P.stream(ctx, req)) {
        if (part.thinking) { if (!text) send({ type: 'status', text: 'Thinking' }); continue; }
        raw += part.text;
        text = tidy(raw);
        if (text) send({ type: 'text', text: text.replace(/\[\[?[^\]]*$/, '') });
        if (mode !== 'suggest' && Q.cutAtUser(P.stripThinking(raw), you?.name).cut && text) { inner.abort(); break; }
      }
    } catch (e) {
      if (!req.signal.aborted) failure = e;
    }
    text = tidy(raw).replace(/\[\[[^\]]*$/, '').trim();
    if (failure?.refusal) text = ''; // a declined reply is incomplete by nature
    if (mode === 'suggest') {
      if (failure) throw failure;
      return { text };
    }
    if (text && db.chats.has(chat.id)) {
      // For a retry, what the old version did no longer counts.
      const changes = playing ? G.readEvents(Q.cutAtUser(P.stripThinking(raw), you?.name).text, { ...chat, messages: source }, people, chat.youId) : [];
      const note = (msg, i) => { if (changes.length) { msg.events = Array.from({ length: msg.variants.length }, (_, k) => msg.events?.[k] ?? []); msg.events[i].push(...changes); } };
      if (mode === 'continue') {
        last.variants[last.active] = `${last.variants[last.active].trimEnd()}\n\n${text.replace(new RegExp(`^\\[\\[${last.speakerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\]\\s*`), '')}`;
        note(last, last.active);
      } else if (mode === 'regenerate') {
        last.variants.push(text);
        last.active = last.variants.length - 1;
        note(last, last.active);
      } else {
        const who = speaker === 'narrator' || (speaker === 'auto' && !cast.length) ? { id: null, name: 'Narrator' } : speaker === 'auto' ? cast[0] : speaker;
        chat.messages.push({ ...message('ai', who.id, who.name, text), asked });
        note(chat.messages.at(-1), 0);
      }
      db.saveChat(chat);
    }
    if (failure) throw failure;
    if (!text && !signal.aborted) throw new HttpError(502, 'The AI sent back an empty reply. Try again.');
    return { chat };
  }

  // Someone in the cast who has not spoken lately, so groups don't narrow to two voices.
  function quietOne(cast, messages) {
    if (cast.length < 3 || messages.length < 4) return null;
    const recent = Q.transcript(messages.slice(-4)).toLowerCase();
    return cast.find((c) => !recent.includes(`[[${c.name.toLowerCase()}]]`))?.name ?? null;
  }

  async function makePicture(chat, messageId, send, signal) {
    const pics = picturesOf(chat);
    if (!pics.on) throw new HttpError(400, 'Turn on pictures for this scene first.');
    const why = pictureBlock(chat);
    if (why) throw new HttpError(400, why);
    if (pics.used >= pics.limit) throw new HttpError(400, `This scene has used all ${pics.limit} of its pictures. You can raise the limit under Direction.`);
    const at = chat.messages.findIndex((m) => m.id === messageId);
    must(at >= 0, 'That turn no longer exists.');
    const msg = chat.messages[at];
    const conn = must(db.connections.get(chat.connectionId) ?? defaultConn(), 'Connect an AI in Settings first.', 400);
    send({ type: 'status', text: 'Composing the picture' });
    const prompt = await writePrompt(metered(conn, chat),
      { cast: castOf(chat), you: youOf(chat), world: db.worlds.get(chat.worldId), messages: chat.messages.slice(Math.max(0, at - 2), at + 1), style: pics.style }, signal);
    send({ type: 'status', text: 'Drawing. This can take a minute' });
    const src = await draw(imageConn(), prompt, signal);
    signal.throwIfAborted();
    count(chat, addOne('pictures'));
    if (!db.chats.has(chat.id)) return { chat: null };
    const id = crypto.randomUUID();
    disk.write(`pictures/${id}`, { src });
    msg.pictures = [...(msg.pictures ?? []), { id, prompt }];
    chat.pictures = { ...picturesOf(chat), used: picturesOf(chat).used + 1 };
    db.saveChat(chat);
    return { chat };
  }

  // ---------- Creating things ----------

  async function makeOne({ kind, conn, signal, send, label, lookup, ...opts }) {
    let pages = [];
    let problems = [];
    if (lookup && opts.source?.toLowerCase() !== 'original') {
      send({ type: 'status', text: `Looking up ${label}` });
      ({ pages, problems } = await research({ name: opts.name || opts.request, source: opts.source, wiki: opts.wiki, signal }));
      // Leave space for the answer on small local models.
      const each = Math.floor(Math.max(0, conn.contextTokens - 5500) * 3 / Math.max(1, pages.length));
      pages = pages.map((p) => ({ ...p, text: p.text.slice(0, each) })).filter((p) => p.text.length > 200);
    }
    send({ type: 'status', text: `Writing ${label}` });
    const made = await P.completeJson(conn, { ...Q.creationRequest({ kind, pages, ...opts }), signal },
      (chars) => send({ type: 'progress', text: `Writing ${label}`, chars }));
    if (kind === 'character' || kind === 'world') made.references = pages.map((p) => ({ title: p.title, site: p.site, url: p.url }));
    return { made, problems };
  }

  async function create(body, send, signal) {
    const stored = must(db.connections.get(body.connectionId) ?? defaultConn(), 'Connect an AI in Settings first.', 400);
    const conn = metered(stored, null);
    const request = must(String(body.request ?? '').trim(), 'Describe what you want to create.', 400);
    const common = { conn, signal, send, wiki: body.wiki, lookup: !!body.lookup };
    const context = [
      body.worldId && db.worlds.get(body.worldId) && worldBrief(db.worlds.get(body.worldId)),
      ...(body.castIds ?? []).map((id) => db.characters.get(id)).filter(Boolean).map((c) => `The AI plays:\n${Q.sheet(c, '{{user}}', { brief: true })}`),
      body.youId && db.characters.get(body.youId) && `The user plays (write {{user}}):\n${Q.sheet(db.characters.get(body.youId), '{{user}}', { brief: true })}`,
    ].filter(Boolean).join('\n\n');

    if (body.kind !== 'scene') {
      must(['character', 'world', 'scenario'].includes(body.kind), 'Unknown kind.', 400);
      const coll = `${body.kind}s`;
      const current = body.current && pick(clean(coll, body.current), Object.keys(Q.SCHEMAS[body.kind].properties));
      const { made, problems } = await makeOne({
        ...common, kind: body.kind, label: `the ${body.kind}`, request, name: body.name, source: body.source, notes: body.notes, context, current,
        lookup: common.lookup && body.kind !== 'scenario' && !current,
      });
      const draft = clean(coll, made);
      if (current) delete draft.references;
      if (body.kind === 'scenario') Object.assign(draft, { worldId: body.worldId ?? null, castIds: body.castIds ?? [], youId: body.youId ?? null });
      return { draft, problems };
    }

    // A whole scene: plan it, then write each part with the plan as context.
    const { made: plan } = await makeOne({ ...common, lookup: false, kind: 'plan', label: 'the plan', request, notes: body.notes, context });
    const problems = [];
    const part = async (kind, spec, label, extra) => {
      const r = await makeOne({ ...common, kind, label, name: spec.name, source: spec.source, request: `${spec.name}. ${spec.brief}`, notes: body.notes, context: extra });
      problems.push(...r.problems.map((p) => `${spec.name}: ${p}`));
      return clean(`${kind}s`, { ...r.made, name: r.made.name || spec.name });
    };
    const premise = `The scene these are for: ${plan.premise}`;
    // Nothing is saved until every part is ready, so a failure leaves no half-made scene.
    const world = db.worlds.get(body.worldId) ?? await part('world', plan.world, plan.world.name, premise);
    const setting = `${premise}\n\n${worldBrief(world)}`;
    const chosen = (body.castIds ?? []).map((id) => db.characters.get(id)).filter(Boolean);
    const cast = [...chosen];
    if (!chosen.length) for (const c of (plan.cast ?? []).slice(0, 3)) cast.push(await part('character', c, c.name, setting));
    const you = db.characters.get(body.youId) ?? await part('character', plan.you, `${plan.you.name}, your character`, setting);
    const { made: sc } = await makeOne({
      ...common, lookup: false, kind: 'scenario', label: 'the opening', request: `${request}\n\n${plan.premise}`, notes: body.notes,
      context: [worldBrief(world), ...cast.map((c) => `The AI plays:\n${Q.sheet(c, '{{user}}', { brief: true })}`), `The user plays (write {{user}}):\n${Q.sheet(you, '{{user}}', { brief: true })}`].join('\n\n'),
    });
    signal.throwIfAborted();
    const save = (coll, x) => (x.id ? x : db.put(coll, { portrait: '', ...x }));
    const w = save('worlds', world);
    const people = cast.map((c) => save('characters', c));
    const me = save('characters', you);
    const scenario = db.put('scenarios', { ...clean('scenarios', sc), worldId: w.id, castIds: people.map((c) => c.id), youId: me.id });
    return { chat: startChat({ scenarioId: scenario.id, watch: body.watch, pictures: body.pictures, game: body.game }), problems };
  }

  const worldBrief = (w) => `The world:\n${w.name}. ${w.overview ?? ''}\n${w.rules ?? ''}\nPlaces and people: ${(w.lore ?? []).map((l) => l.title).join(', ')}`;

  // ---------- Routes ----------

  async function route(m, path, body = {}, query = new URLSearchParams()) {
    const [a, id, c, sub] = path.split('/').map(decodeURIComponent);
    const key = `${m} ${a}`;
    const json = (v, status = 200) => ({ json: v, status });

    if (key === 'GET state') return json(state());
    if (key === 'PUT settings') {
      const s = db.settings;
      if (body.connectionId !== undefined) s.connectionId = body.connectionId;
      if (body.theme) s.theme = body.theme === 'light' ? 'light' : 'dark';
      if (body.adult) {
        if (body.adult.enabled === true && !s.adult.enabled && body.adult.confirmAge !== true) throw new HttpError(400, 'Confirm that you are 18 or older.');
        Object.assign(s.adult, pick(body.adult, ['enabled', 'connectionId']));
      }
      db.saveSettings();
      return json(state().settings);
    }
    if (a === 'images') {
      if (m === 'GET') return json(await listImageModels(imageConn()));
      if (m === 'DELETE') db.settings.images = null;
      else if (m === 'PUT') {
        const old = db.settings.images;
        must(IMAGE_KINDS.includes(body.kind), 'Choose a type of image service.', 400);
        const x = { kind: body.kind, baseUrl: String(body.baseUrl ?? '').trim(), model: String(body.model ?? '').trim(), apiKey: String(body.apiKey ?? '').trim() };
        let u;
        try { u = new URL(x.baseUrl); } catch { /* checked below */ }
        must(u && /^https?:$/.test(u.protocol), 'The address must start with http:// or https://.', 400);
        if (!x.apiKey && old && new URL(old.baseUrl).origin === u.origin) x.apiKey = old.apiKey;
        db.settings.images = x;
      } else throw new HttpError(405, 'Not supported.');
      db.saveSettings();
      return json(publicImages());
    }
    if (a === 'speech') {
      if (m === 'DELETE') db.settings.speech = null;
      else if (m === 'PUT') {
        const old = db.settings.speech;
        const x = { baseUrl: String(body.baseUrl ?? '').trim(), model: String(body.model ?? '').trim(), apiKey: String(body.apiKey ?? '').trim() };
        let u;
        try { u = new URL(x.baseUrl); } catch { /* checked below */ }
        must(u && /^https?:$/.test(u.protocol), 'The address must start with http:// or https://.', 400);
        if (!x.apiKey && old && new URL(old.baseUrl).origin === u.origin) x.apiKey = old.apiKey;
        db.settings.speech = x;
      } else throw new HttpError(405, 'Not supported.');
      db.saveSettings();
      return json(publicService(db.settings.speech));
    }
    if (key === 'POST transcribe') {
      const s = must(db.settings.speech, 'Connect a speech service in Settings first.', 400);
      const text = await transcribe({ ...s, apiKey: imageKey(s) }, body);
      count(db.chats.get(body.chatId), addOne('recordings'));
      return json({ text });
    }
    if (a === 'backups') {
      if (!id && m === 'GET') return json({ list: backups.list(), folder: disk.folder ?? null });
      if (!id && m === 'POST') { await backups.make(); return json({ list: backups.list(), folder: disk.folder ?? null }); }
      const data = must(await backups.read(id), 'That backup could not be read.');
      if (c === 'file' && m === 'GET') { db.settings.exportedAt = Date.now(); db.saveSettings(); return { file: JSON.stringify(data), name: `understudy-${id}.json` }; }
      if (!c && m === 'GET') return json(compare(db, snapshot, data));
      if (c === 'restore' && m === 'POST') return json({ restored: restore(db, data, Array.isArray(body.items) ? body.items : compare(db, snapshot, data).filter((x) => x.state === 'missing')) });
    }
    if (key === 'GET detect') return json(canDetect ? await P.detectLocal(localApps) : []);
    if (key === 'GET export') {
      db.settings.exportedAt = Date.now();
      db.saveSettings();
      return { file: JSON.stringify(snapshot()), name: 'understudy-backup.json' };
    }
    if (key === 'POST codes') return json(await addFromCode(body.code));
    if (key === 'POST import') return json(importFile(body));
    if (key === 'POST create') return { run: (send, signal) => create(body, send, signal) };

    if (a === 'connections') {
      if (id && c && m === 'GET') return json(await P.listModels(must(db.connections.get(id), 'That connection no longer exists.')));
      if (m === 'POST' || m === 'PUT') {
        const old = id ? must(db.connections.get(id), 'That connection no longer exists.') : {};
        const x = { ...old, ...clean('connections', body) };
        must(P.KINDS[x.kind], 'Choose a type of connection.', 400);
        x.baseUrl = String(x.baseUrl || P.KINDS[x.kind].baseUrl).trim();
        let u;
        try { u = new URL(x.baseUrl); } catch { /* checked below */ }
        must(u && /^https?:$/.test(u.protocol), 'The address must start with http:// or https://.', 400);
        // A saved key never follows the connection to a different address.
        if (old.baseUrl && u.origin !== new URL(old.baseUrl).origin && !body.apiKey) x.apiKey = '';
        x.apiKey = String(x.apiKey ?? '').trim();
        x.name = String(x.name || 'My AI').slice(0, 60);
        x.contextTokens = Math.min(1e6, Math.max(2048, Number(x.contextTokens) || P.KINDS[x.kind].contextTokens));
        x.temperature = x.temperature === '' || x.temperature == null ? null : Math.min(2, Math.max(0, Number(x.temperature) || 0));
        for (const k of ['priceIn', 'priceOut']) x[k] = x[k] === '' || x[k] == null || !Number.isFinite(Number(x[k])) ? null : Math.min(1e4, Math.max(0, Number(x[k])));
        x.app = x.app === 'strata' && x.kind === 'openai' ? 'strata' : '';
        if (x.app) { // fill in what Strata says about itself, if it is running
          const s = await P.askStrata(x).catch(() => null);
          if (s) {
            if (!s.models.includes(x.model)) x.model = s.models[0] ?? x.model;
            if (s.contextTokens && !body.contextTokens) x.contextTokens = Math.min(64000, Math.max(2048, s.contextTokens));
          }
        }
        const saved = db.put('connections', x);
        if (!db.connections.has(db.settings.connectionId)) { db.settings.connectionId = saved.id; db.saveSettings(); }
        return json(publicConn(saved));
      }
    }

    if (c === 'code' && m === 'GET') return json(await codeFor(a, id, query.get('portraits') !== '0'));
    if (a === 'chats') {
      if (m === 'POST' && !id) return json(chatView(startChat(body)), 201);
      const chat = must(db.chats.get(id), 'That scene no longer exists.');
      if (!c) {
        if (m === 'GET') return json(chatView(chat));
        if (m === 'PUT') {
          Object.assign(chat, pick(body, ['title', 'note', 'facts', 'length', 'adult', 'connectionId', 'worldId']));
          if (body.memoryText !== undefined) chat.memory.text = String(body.memoryText);
          if (body.pictures) {
            const p = picturesOf(chat);
            if (body.pictures.on !== undefined) p.on = body.pictures.on === true;
            if (body.pictures.limit !== undefined) p.limit = Math.min(50, Math.max(1, Math.round(Number(body.pictures.limit)) || 10));
            if (body.pictures.style !== undefined) p.style = String(body.pictures.style).slice(0, 200);
            chat.pictures = p;
          }
          if (body.game) {
            idle(chat);
            const g = { ...G.gameOf(chat) };
            if (body.game.on !== undefined) g.on = body.game.on === true;
            if (body.game.difficulty !== undefined) g.difficulty = G.cleanDifficulty(body.game.difficulty);
            if (body.game.stats !== undefined) g.stats = G.cleanStats(body.game.stats);
            const p = body.game.person;
            if (p && peopleOf(chat).some((x) => x.id === p.id)) {
              const old = Object.hasOwn(g.people, p.id) ? g.people[p.id] : {};
              const max = p.max ?? old.max;
              // Someone unhurt stays unhurt when their maximum changes.
              const hp = old.hp == null || old.hp === (old.max ?? 10) ? max : old.hp;
              g.people = { ...g.people, [p.id]: G.cleanPerson({ ...old, max, hp, stats: { ...old.stats, ...p.stats } }, g.stats) };
            }
            chat.game = g;
          }
          // Step into a role, or out of it (null) to watch. Whoever you leave is played by the AI.
          if (body.youId !== undefined && body.youId !== chat.youId) {
            idle(chat);
            const next = body.youId ? must(person(chat, body.youId), 'That character no longer exists.') : null;
            chat.castIds = [...new Set([...chat.castIds, chat.youId])].filter((x) => x && x !== next?.id);
            chat.youId = next?.id ?? null;
            if (next) { const { portrait, references, ...copy } = next; chat.people[next.id] = copy; }
          }
          if (body.castIds) {
            idle(chat);
            chat.castIds = body.castIds.filter((x) => x !== chat.youId && person(chat, x));
            for (const x of castOf(chat)) { const { portrait, references, ...copy } = x; chat.people[x.id] = copy; }
          }
          db.saveChat(chat);
          return json(chatView(chat));
        }
      }
      if (c === 'stop' && m === 'POST') { abortBusy(chat.id); return json({ ok: true }); }
      if (c === 'branch' && m === 'POST') {
        const at = chat.messages.findIndex((x) => x.id === body.messageId);
        must(at >= 0, 'That turn no longer exists.');
        const copy = structuredClone(chat);
        delete copy.id; delete copy.createdAt; delete copy.usage;
        copy.title = `${chat.title} (branch)`;
        copy.messages = copy.messages.slice(0, at + 1);
        forgetIfCut(copy);
        return json(chatView(db.put('chats', copy)), 201);
      }
      if (c === 'messages') {
        idle(chat);
        if (m === 'POST') {
          const you = youOf(chat);
          const game = G.gameOf(chat);
          const stat = game.on && you && game.stats.find((s) => s === body.roll);
          const text = must(String(body.text ?? '').trim() || (stat && '*goes for it*'), 'Write something first.', 400);
          const msg = message('user', chat.youId, you?.name ?? 'Direction', text);
          if (stat) {
            const asked = G.pending(chat);
            msg.events = [[G.roll(you, stat, G.standing(chat, [you])[you.id].stats[stat], asked?.stat === stat ? asked.need : game.difficulty)]];
          }
          chat.messages.push(msg);
        } else {
          const at = chat.messages.findIndex((x) => x.id === sub);
          must(at >= 0, 'That turn no longer exists.');
          const msg = chat.messages[at];
          if (m === 'PATCH') {
            if (body.text !== undefined) msg.variants[msg.active] = must(String(body.text).trim(), 'A turn cannot be empty.', 400);
            if (Number.isInteger(body.active) && msg.variants[body.active] !== undefined) msg.active = body.active;
          } else if (m === 'DELETE') {
            const before = chat.messages;
            chat.messages = query.get('after') === '1' ? chat.messages.slice(0, at) : chat.messages.filter((x) => x !== msg);
            dropPictures(before.filter((x) => !chat.messages.includes(x)));
            forgetIfCut(chat);
          } else throw new HttpError(405, 'Not supported.');
        }
        db.saveChat(chat);
        return json(chatView(chat));
      }
      if (c === 'tune' && m === 'POST') {
        const name = must(String(body.who ?? '').trim().slice(0, 80), 'Choose a line first.', 400);
        must(spoken(body.text), 'Choose a line first.', 400);
        const next = (old) => tune(old, body.text, body.verdict, typeof body.better === 'string' ? body.better : '');
        const who = castOf(chat).find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (who && db.characters.has(who.id)) { const { tuning, ...x } = db.characters.get(who.id); const t = next(tuning); db.put('characters', { ...x, ...(t && { tuning: t }) }); }
        else if (who) { const t = next(who.tuning); if (t) who.tuning = t; else delete who.tuning; } // only in this scene now
        else { // somebody the AI brought in
          const k = name.toLowerCase();
          const all = new Map(Object.entries(chat.tuning ?? {}));
          const t = next(all.get(k));
          if (t) all.set(k, { name, ...t }); else all.delete(k);
          chat.tuning = Object.fromEntries(all);
        }
        db.saveChat(chat);
        return json(chatView(chat));
      }
      if (c === 'items' && m === 'POST') {
        idle(chat);
        must(G.gameOf(chat).on, 'Turn on dice and items for this scene first.', 400);
        const people = peopleOf(chat);
        const who = must(people.find((x) => x.id === body.who), 'That character is not in the scene.');
        const ev = [];
        const item = String(body.item ?? '').trim();
        const held = G.standing(chat, people)[who.id].items.find((i) => i.name === item);
        const clean = (list) => G.cleanEvents(list, (x) => (people.some((y) => y.id === x) ? x : null));
        const at = { who: who.id, name: who.name };
        if (body.do === 'add') ev.push({ t: 'gain', ...at, item, qty: body.qty });
        else if (body.do === 'health') ev.push({ t: 'hp', ...at, n: body.n });
        else {
          must(held, 'They are not carrying that.', 400);
          ev.push({ t: 'lose', ...at, item, qty: 1 });
          if (body.do === 'give') { const to = must(people.find((x) => x.id === body.to && x.id !== who.id), 'That character is not in the scene.'); ev.push({ t: 'gain', who: to.id, name: to.name, item, qty: 1 }); }
        }
        const done = must(clean(ev).filter((e) => e.t !== 'hp' || e.n).length && clean(ev), 'Name the item first.', 400);
        const to = done[1]?.name;
        if (who.id === chat.youId && (body.do === 'give' || body.do === 'drop')) {
          // Something you do in the story, so it is a turn of its own.
          chat.messages.push({ ...message('user', who.id, who.name, to ? `*hands ${to} the ${item}*` : `*puts down the ${item}*`), events: [done] });
        } else if (chat.messages.length) { const last = chat.messages.at(-1); last.manual = [...(last.manual ?? []), ...done]; }
        else { // nothing has happened yet, so this is how they start
          const g = G.gameOf(chat);
          chat.game = { ...g, people: { ...g.people, ...Object.fromEntries(Object.entries(G.standing({ ...chat, messages: [] }, people, [{ active: 0, manual: done }])).map(([k, p]) => [k, G.cleanPerson(p, g.stats)])) } };
        }
        db.saveChat(chat);
        return json(chatView(chat));
      }
      if (c === 'setup' && m === 'POST') return { run: async (send, signal) => {
        idle(chat);
        const people = peopleOf(chat);
        must(people.length, 'Add a character first.', 400);
        const conn = must(db.connections.get(chat.connectionId) ?? defaultConn(), 'Connect an AI in Settings first.', 400);
        send({ type: 'status', text: 'Setting everyone up' });
        const made = await P.completeJson(metered(conn, chat), { ...G.SETUP(chat, people, db.worlds.get(chat.worldId)), signal });
        signal.throwIfAborted();
        const g = G.gameOf(chat);
        const next = { ...g.people };
        for (const p of Array.isArray(made.people) ? made.people : []) {
          const who = people.find((x) => x.name.toLowerCase() === String(p?.name ?? '').toLowerCase());
          if (who) next[who.id] = G.cleanPerson({ max: p.health, stats: Object.fromEntries((Array.isArray(p.stats) ? p.stats : []).map((s) => [s?.stat, s?.value])), items: p.items }, g.stats);
        }
        chat.game = { ...g, people: next };
        db.saveChat(chat);
        return { chat: chatView(chat) };
      } };
      if (c === 'pictures' && sub) {
        const owner = must(chat.messages.find((x) => x.pictures?.some((p) => p.id === sub)), 'That picture no longer exists.');
        if (m === 'GET') return json(must(await disk.read(`pictures/${sub}`), 'That picture could not be found.'));
        if (m === 'DELETE') {
          const gone = owner.pictures.filter((p) => p.id === sub);
          owner.pictures = owner.pictures.filter((p) => p.id !== sub);
          dropPictures([{ pictures: gone }]);
          db.saveChat(chat);
          return json(chatView(chat));
        }
      }
      if ((c === 'generate' || c === 'picture') && m === 'POST') {
        idle(chat);
        return { run: async (send, signal) => {
          idle(chat);
          const ctl = new AbortController();
          busy.set(chat.id, ctl);
          try {
            const both = AbortSignal.any([signal, ctl.signal]);
            const out = c === 'picture' ? await makePicture(chat, body.messageId, send, both) : await generate(chat, body, send, both);
            busy.delete(chat.id);
            return out.chat ? { chat: chatView(chat) } : out;
          } finally { busy.delete(chat.id); }
        } };
      }
    }

    if (FIELDS[a] && a !== 'connections') {
      if (m === 'POST' || m === 'PUT') {
        const old = id ? must(db[a].get(id), 'That no longer exists.') : {};
        const x = { ...old, ...clean(a, body) };
        must(String(x.name ?? '').trim(), 'Give it a name first.', 400);
        x.name = String(x.name).replace(/[[\]]/g, '').trim();
        if (a === 'characters' && !['adult', 'minor'].includes(x.ageGroup)) x.ageGroup = 'unknown';
        return json(db.put(a, x));
      }
      if (c === 'card' && m === 'GET' && a === 'characters') {
        const ch = must(db.characters.get(id), 'That character no longer exists.');
        return { file: JSON.stringify(exportCard(ch), null, 2), name: `${ch.name.replace(/[^\w -]/g, '') || 'character'}.json` };
      }
    }
    if ((FIELDS[a] || a === 'chats') && m === 'DELETE' && id && !c) {
      const old = must(db[a].get(id), 'That no longer exists.');
      if (a === 'chats') abortBusy(id);
      db.remove(a, id);
      if (a === 'chats') dropPictures(old.messages);
      return json({ ok: true });
    }
    throw new HttpError(404, 'Not found.');
  }

  // ---------- Codes ----------

  async function codeFor(coll, id, portraits) {
    must(KIND_OF[coll], 'Not found.');
    const item = must(db[coll].get(id), 'That no longer exists.');
    const chat = coll === 'chats' ? item : null;
    const scenario = coll === 'scenarios' ? item : db.scenarios.get(chat?.scenarioId);
    const world = coll === 'worlds' ? item : db.worlds.get(chat?.worldId) ?? null;
    const worlds = [...new Set([world, db.worlds.get(scenario?.worldId)])].filter(Boolean);
    const ids = new Set([coll === 'characters' && id, ...(chat ? [...chat.castIds, chat.youId] : []), ...(scenario ? [...(scenario.castIds ?? []), scenario.youId] : [])].filter(Boolean));
    const people = [...ids].map((x) => db.characters.get(x)).filter(Boolean);
    const strip = (k, x) => {
      const out = { id: x.id, ...clean(k, x) };
      if (!portraits) delete out.portrait;
      return out;
    };
    const data = {
      v: 1, kind: KIND_OF[coll], id,
      characters: people.map((x) => strip('characters', x)), worlds: worlds.map((x) => strip('worlds', x)), scenarios: scenario ? [strip('scenarios', scenario)] : [],
      ...(chat && { chat: {
        ...pick(chat, ['title', 'scenarioId', 'worldId', 'castIds', 'youId', 'length', 'note', 'facts', 'memory', 'lead', 'game', 'tuning']),
        // People who were deleted from the library live on only in the scene.
        people: Object.fromEntries(Object.entries(chat.people ?? {}).filter(([k]) => !db.characters.has(k)).map(([k, x]) => [k, clean('characters', x)])),
        messages: chat.messages.map(({ pictures, ...x }) => x),
      } }),
    };
    return { code: await makeCode(data), name: item.title ?? item.name, kind: data.kind, hasPortraits: people.some((x) => x.portrait), hasPictures: !!chat?.messages.some((x) => x.pictures?.length) };
  }

  // Only ever adds. Something identical that is already here is used as it is.
  async function addFromCode(code) {
    let data;
    try { data = await readCode(code); } catch (e) { throw new HttpError(400, e.message); }
    const coll = Object.keys(KIND_OF).find((k) => KIND_OF[k] === data.kind);
    must(data.v === 1 && coll, 'That code was made by a newer version. Update Understudy on this device first.', 400);
    const listOf = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
    const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
    const ids = new Map(); // id in the code -> id here
    const at = (x) => ids.get(x) ?? null;
    const added = { characters: 0, worlds: 0, scenarios: 0, chats: 0 };

    const safe = (k, x) => {
      const out = clean(k, x);
      for (const [f, v] of Object.entries(out)) {
        if (f === 'realPerson') out[f] = v === true;
        else if (f === 'tags' || f === 'unsure') out[f] = v.map(str).filter(Boolean);
        else if (f === 'references') out[f] = listOf(v).map((r) => ({ title: str(r.title), site: str(r.site), url: str(r.url) }));
        else if (f !== 'tuning' && !LISTS.includes(f)) out[f] = str(v);
      }
      out.name = str(out.name).replace(/[[\]]/g, '').trim();
      if (k === 'characters' && !['adult', 'minor'].includes(out.ageGroup)) out.ageGroup = 'unknown';
      if (k === 'scenarios') Object.assign(out, { worldId: at(x.worldId), youId: at(x.youId), castIds: out.castIds.map(at).filter(Boolean) });
      return out;
    };
    const same = (k, x) => {
      const key = (o) => JSON.stringify(FIELDS[k].filter((f) => f !== 'portrait' || x.portrait).map((f) => { const v = o[f]; return !v || (Array.isArray(v) && !v.length) || v === 'unknown' ? null : v; }));
      const wanted = key(x);
      return [...db[k].values()].find((o) => key(clean(k, o)) === wanted);
    };
    // Check everything before saving anything, so a bad code adds nothing.
    const c = data.chat;
    if (coll === 'chats') must(c && Array.isArray(c.messages) && Array.isArray(c.castIds), 'That code could not be read.', 400);
    else must(listOf(data[coll]).some((x) => x.id === data.id && str(x.name).trim()), 'That code could not be read.', 400);

    for (const k of ['characters', 'worlds', 'scenarios']) {
      for (const raw of listOf(data[k])) {
        const x = safe(k, { castIds: [], ...raw });
        if (!x.name) continue;
        if (k !== 'scenarios') delete x.castIds;
        let here = same(k, x);
        if (!here) { here = db.put(k, x); added[k]++; }
        ids.set(raw.id, here.id);
      }
    }
    if (coll !== 'chats') return { kind: data.kind, coll, id: at(data.id), name: db[coll].get(at(data.id)).name, added };

    const copy = ({ portrait, references, ...x }) => x;
    const people = {};
    for (const [old, raw] of Object.entries(c.people && typeof c.people === 'object' ? c.people : {})) {
      if (ids.has(old) || !raw || typeof raw !== 'object') continue;
      const id = crypto.randomUUID();
      ids.set(old, id);
      people[id] = { ...copy(safe('characters', raw)), id };
    }
    const castIds = [...new Set(c.castIds.map(at).filter(Boolean))];
    const youId = at(c.youId);
    for (const id of [...castIds, youId]) if (db.characters.has(id)) people[id] = copy(db.characters.get(id));
    const turns = new Map();
    const messages = listOf(c.messages).flatMap((x) => {
      const variants = (Array.isArray(x.variants) ? x.variants : []).filter((v) => typeof v === 'string');
      if (!variants.length) return [];
      const id = crypto.randomUUID();
      turns.set(x.id, id);
      return [{
        id, role: x.role === 'user' ? 'user' : 'ai', speakerId: at(x.speakerId), speakerName: str(x.speakerName) || 'Narrator', variants,
        active: Math.min(variants.length - 1, Math.max(0, Math.trunc(Number(x.active)) || 0)), at: Number(x.at) || Date.now(),
        ...(Array.isArray(x.events) && { events: x.events.slice(0, variants.length).map((e) => G.cleanEvents(e, at)) }), ...(x.manual && { manual: G.cleanEvents(x.manual, at) }),
        ...(x.asked && { asked: x.asked === 'narrator' ? 'narrator' : at(x.asked) ?? 'auto' }),
      }];
    });
    const through = turns.get(c.memory?.through) ?? null;
    const saved = db.put('chats', {
      title: str(c.title).slice(0, 120) || 'New scene', scenarioId: at(c.scenarioId), worldId: at(c.worldId), castIds: castIds.filter((x) => x !== youId), youId, people,
      length: ['short', 'medium', 'long'].includes(c.length) ? c.length : 'medium', note: str(c.note), facts: str(c.facts),
      memory: { text: str(c.memory?.text), through }, lead: str(c.lead) || null, messages,
      ...(c.game && { game: G.cleanGame(c.game, at) }),
      ...(c.tuning && typeof c.tuning === 'object' && { tuning: Object.fromEntries(Object.values(c.tuning).flatMap((t) => { const x = cleanTuning(t); const name = str(t?.name).slice(0, 80); return x && name ? [[name.toLowerCase(), { name, ...x }]] : []; })) }),
      // These depend on this device's own settings, so they start off.
      adult: false, connectionId: null, pictures: { on: false, limit: 10, used: 0, style: '' },
    });
    added.chats++;
    return { kind: data.kind, coll, id: saved.id, name: saved.title, added };
  }

  function importFile({ filename, data }) {
    let card;
    try { card = importCard(fromBase64(String(data ?? '')), filename); } catch (e) { throw new HttpError(400, e.message); }
    const added = { characters: 0, worlds: 0, scenarios: 0, chats: 0 };
    if (card.understudy) {
      for (const k of Object.keys(added)) {
        for (const x of Array.isArray(card[k]) ? card[k] : []) {
          if (!x || !/^[\w-]{1,80}$/.test(x.id ?? '') || db[k].has(x.id)) continue; // never overwrite
          if (k === 'chats' && !(Array.isArray(x.messages) && Array.isArray(x.castIds))) continue;
          if (k !== 'chats' && !x.name) continue;
          db.put(k, k === 'chats' ? { memory: { text: '', through: null }, people: {}, ...x } : { ...clean(k, x), id: x.id, createdAt: x.createdAt });
          added[k]++;
        }
      }
      return { added };
    }
    const out = { added };
    if (card.character) { out.character = db.put('characters', card.character); added.characters++; }
    if (card.world) { out.world = db.put('worlds', clean('worlds', card.world)); added.worlds++; }
    return out;
  }

  // Wait for the disk, so "saved" is always true.
  return {
    db, explain,
    async handle(...args) {
      await backups.before(args[0] === 'DELETE');
      const r = await route(...args);
      await disk.flush?.();
      if (!r.run) return r;
      return { run: async (send, signal) => { try { return await r.run(send, signal); } finally { await disk.flush?.(); } } };
    },
  };
}

export function explain(e) {
  if (e instanceof HttpError || e instanceof P.ProviderError) return e.message;
  console.error(e);
  return e.name === 'TimeoutError' ? 'The AI service took too long to answer.' : `Something went wrong. ${e.message ?? ''}`.trim();
}
