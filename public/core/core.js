import { Store } from './store.js';
import * as P from './providers.js';
import * as Q from './prompts.js';
import { research } from './research.js';
import { importCard, exportCard, fromBase64 } from './cards.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const must = (v, message, status = 404) => { if (!v) throw new HttpError(status, message); return v; };
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

const FIELDS = {
  characters: ['name', 'tagline', 'source', 'age', 'ageGroup', 'realPerson', 'appearance', 'personality', 'voice', 'backstory', 'abilities', 'relationships', 'goals', 'limits', 'greeting', 'examples', 'tags', 'portrait', 'unsure', 'references'],
  worlds: ['name', 'tagline', 'source', 'overview', 'rules', 'tone', 'lore', 'unsure', 'references'],
  scenarios: ['name', 'tagline', 'worldId', 'castIds', 'youId', 'setup', 'goal', 'secret', 'opening', 'tone'],
  connections: ['name', 'kind', 'baseUrl', 'model', 'apiKey', 'contextTokens', 'temperature', 'adultOk'],
};
const LISTS = ['tags', 'unsure', 'references', 'castIds', 'lore'];

function clean(coll, body) {
  const x = pick(body, FIELDS[coll]);
  for (const k of LISTS) if (k in x) x[k] = Array.isArray(x[k]) ? x[k].filter((v) => v != null) : [];
  for (const [k, v] of Object.entries(x)) {
    if (typeof v === 'number' && !['contextTokens', 'temperature'].includes(k)) x[k] = String(v);
  }
  if (x.lore) {
    x.lore = x.lore.map((l) => ({
      title: String(l.title ?? ''), text: String(l.text ?? ''), always: !!l.always,
      keys: (Array.isArray(l.keys) ? l.keys : []).map(String),
    }));
  }
  if (x.portrait && !/^data:image\/(png|jpeg|webp|gif);base64,/.test(x.portrait)) x.portrait = '';
  return x;
}

// The whole app behind one function: handle(method, path, body, query).
// It returns {json}, {file} or {run}, where run(send, signal) streams its progress.
export function createCore({ disk, localApps, canDetect = true }) {
  const db = new Store(disk);
  const busy = new Map(); // chat id -> AbortController
  const abortBusy = (id) => busy.get(id)?.abort();

  const publicConn = ({ apiKey, ...c }) => ({ ...c, hasKey: !!apiKey, local: P.isLocal(c), adultAllowed: Q.adultAllowedOn(c) });
  const defaultConn = () => db.connections.get(db.settings.connectionId) ?? [...db.connections.values()][0] ?? null;

  // Chats keep a copy of each character, so a scene still opens after one is deleted.
  const person = (chat, id) => db.characters.get(id) ?? chat.people?.[id];
  const castOf = (chat) => chat.castIds.map((id) => person(chat, id)).filter(Boolean);
  const youOf = (chat) => person(chat, chat.youId) ?? { name: 'You' };

  const blockFor = (chat) => Q.adultBlock(db.settings, db.connections, [...castOf(chat), youOf(chat)]);

  function chatView(chat) {
    return {
      ...chat, cast: castOf(chat), you: youOf(chat),
      world: db.worlds.get(chat.worldId) ?? null, scenario: db.scenarios.get(chat.scenarioId) ?? null,
      adultBlock: blockFor(chat), busy: busy.has(chat.id),
    };
  }

  function chatSummary(chat) {
    const last = chat.messages.at(-1);
    return {
      id: chat.id, title: chat.title, updatedAt: chat.updatedAt, count: chat.messages.length,
      cast: castOf(chat).map((c) => c.id), names: castOf(chat).map((c) => c.name), you: youOf(chat).name,
      world: db.worlds.get(chat.worldId)?.name ?? '',
      last: last ? Q.activeText(last).replace(/\[\[.*?\]\]/g, '').replace(/\*/g, '').trim().slice(0, 160) : '',
    };
  }

  const state = () => ({
    characters: [...db.characters.values()], worlds: [...db.worlds.values()], scenarios: [...db.scenarios.values()],
    connections: [...db.connections.values()].map(publicConn),
    chats: [...db.chats.values()].map(chatSummary).sort((a, b) => b.updatedAt - a.updatedAt),
    settings: { theme: db.settings.theme, adult: db.settings.adult, connectionId: defaultConn()?.id ?? null }, kinds: P.KINDS,
  });

  // ---------- Scenes ----------

  const message = (role, speakerId, speakerName, text) => ({ id: crypto.randomUUID(), role, speakerId, speakerName, variants: [text], active: 0, at: Date.now() });

  function startChat(body) {
    const scenario = body.scenarioId ? must(db.scenarios.get(body.scenarioId), 'That scenario no longer exists.') : null;
    const castIds = [...new Set(body.castIds ?? scenario?.castIds ?? [])].filter((id) => db.characters.has(id));
    const youId = body.youId ?? scenario?.youId;
    const you = must(db.characters.get(youId), 'Choose the character you want to play.', 400);
    const cast = castIds.filter((id) => id !== youId).map((id) => db.characters.get(id));
    const worldId = body.worldId !== undefined ? body.worldId : scenario?.worldId;
    if (!cast.length && !worldId && !scenario) throw new HttpError(400, 'Choose at least one character or a world.');
    const copy = ({ portrait, references, ...c }) => c;
    const chat = {
      title: String(body.title || scenario?.name || cast.map((c) => c.name).join(', ') || db.worlds.get(worldId)?.name || 'New scene').slice(0, 120),
      scenarioId: scenario?.id ?? null, worldId: worldId || null, castIds: cast.map((c) => c.id), youId,
      people: Object.fromEntries([...cast, you].map((c) => [c.id, copy(c)])),
      length: 'medium', note: String(body.note ?? ''), facts: '', memory: { text: '', through: null }, adult: false, connectionId: null, messages: [],
    };
    const opening = Q.fillOpening(body.opening || scenario?.opening || cast[0]?.greeting || '', you.name, cast[0]?.name ?? '').trim();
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

    const ctx = { ...conn, contextTokens: Number(conn.contextTokens) || P.KINDS[conn.kind].contextTokens };
    const source = mode === 'regenerate' ? chat.messages.slice(0, -1) : chat.messages;
    const recent = Q.transcript(source.slice(-4));
    const lore = Q.triggeredLore(world, recent);
    const system = Q.sceneSystem({ cast, you, world, scenario: db.scenarios.get(chat.scenarioId), chat, adult });
    const tail = Q.turnDirective({ mode, speaker, cast, you, chat, lore });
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
      if (mode === 'suggest') return s.replace(/^\s*\[\[[^\]]*\]\]\s*/, '').split('[[')[0]; // only the user's own part
      // Hold back an unfinished tag at the very end while streaming.
      s = Q.cutAtUser(s, you.name).text;
      return s;
    };
    try {
      for await (const part of P.stream(ctx, req)) {
        if (part.thinking) { if (!text) send({ type: 'status', text: 'Thinking' }); continue; }
        raw += part.text;
        text = tidy(raw);
        if (text) send({ type: 'text', text: text.replace(/\[\[?[^\]]*$/, '') });
        if (mode !== 'suggest' && Q.cutAtUser(P.stripThinking(raw), you.name).cut && text) { inner.abort(); break; }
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
      if (mode === 'continue') {
        last.variants[last.active] = `${last.variants[last.active].trimEnd()}\n\n${text.replace(new RegExp(`^\\[\\[${last.speakerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\]\\s*`), '')}`;
      } else if (mode === 'regenerate') {
        last.variants.push(text);
        last.active = last.variants.length - 1;
      } else {
        const who = speaker === 'narrator' || (speaker === 'auto' && !cast.length) ? { id: null, name: 'Narrator' } : speaker === 'auto' ? cast[0] : speaker;
        chat.messages.push({ ...message('ai', who.id, who.name, text), asked });
      }
      db.saveChat(chat);
    }
    if (failure) throw failure;
    if (!text && !signal.aborted) throw new HttpError(502, 'The AI sent back an empty reply. Try again.');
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
    const conn = { ...stored, contextTokens: Number(stored.contextTokens) || P.KINDS[stored.kind].contextTokens };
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
    return { chat: startChat({ scenarioId: scenario.id }), problems };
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
    if (key === 'GET detect') return json(canDetect ? await P.detectLocal(localApps) : []);
    if (key === 'GET export') {
      const data = { understudy: 1, ...Object.fromEntries(['characters', 'worlds', 'scenarios', 'chats'].map((k) => [k, [...db[k].values()]])) };
      return { file: JSON.stringify(data), name: 'understudy-backup.json' };
    }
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
        const saved = db.put('connections', x);
        if (!db.connections.has(db.settings.connectionId)) { db.settings.connectionId = saved.id; db.saveSettings(); }
        return json(publicConn(saved));
      }
    }

    if (a === 'chats') {
      if (m === 'POST' && !id) return json(chatView(startChat(body)), 201);
      const chat = must(db.chats.get(id), 'That scene no longer exists.');
      if (!c) {
        if (m === 'GET') return json(chatView(chat));
        if (m === 'PUT') {
          Object.assign(chat, pick(body, ['title', 'note', 'facts', 'length', 'adult', 'connectionId', 'worldId']));
          if (body.memoryText !== undefined) chat.memory.text = String(body.memoryText);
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
        delete copy.id; delete copy.createdAt;
        copy.title = `${chat.title} (branch)`;
        copy.messages = copy.messages.slice(0, at + 1);
        forgetIfCut(copy);
        return json(chatView(db.put('chats', copy)), 201);
      }
      if (c === 'messages') {
        idle(chat);
        if (m === 'POST') {
          const text = must(String(body.text ?? '').trim(), 'Write something first.', 400);
          const you = youOf(chat);
          chat.messages.push(message('user', chat.youId, you.name, text));
        } else {
          const at = chat.messages.findIndex((x) => x.id === sub);
          must(at >= 0, 'That turn no longer exists.');
          const msg = chat.messages[at];
          if (m === 'PATCH') {
            if (body.text !== undefined) msg.variants[msg.active] = must(String(body.text).trim(), 'A turn cannot be empty.', 400);
            if (Number.isInteger(body.active) && msg.variants[body.active] !== undefined) msg.active = body.active;
          } else if (m === 'DELETE') {
            chat.messages = query.get('after') === '1' ? chat.messages.slice(0, at) : chat.messages.filter((x) => x !== msg);
            forgetIfCut(chat);
          } else throw new HttpError(405, 'Not supported.');
        }
        db.saveChat(chat);
        return json(chatView(chat));
      }
      if (c === 'generate' && m === 'POST') {
        idle(chat);
        return { run: async (send, signal) => {
          idle(chat);
          const ctl = new AbortController();
          busy.set(chat.id, ctl);
          try {
            const out = await generate(chat, body, send, AbortSignal.any([signal, ctl.signal]));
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
      if (a === 'chats') abortBusy(id);
      must(db.remove(a, id), 'That no longer exists.');
      return json({ ok: true });
    }
    throw new HttpError(404, 'Not found.');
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
