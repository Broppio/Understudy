import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp as build, folderFiles } from '../app.js';
import { mock } from './support/mock.js';
import { cleanWikitext, parseFandom, choosePage, namesIn, focus } from '../public/core/research.js';
import { triggeredLore, isConfirmedAdult } from '../public/core/prompts.js';
import { importCard, exportCard } from '../public/core/cards.js';

const files = folderFiles(path.resolve(import.meta.dirname, '../public'));
const createApp = (o) => build({ files, ...o });

async function setup(t, script, kind = 'openai', extra = {}) {
  const ai = await mock(script);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'understudy-'));
  const { server, db, setPhone } = createApp({ dataDir, phonePort: 0, localApps: [{ name: 'Ollama', kind: 'ollama', baseUrl: ai.url }] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); setPhone(false); ai.close(); fs.rmSync(dataDir, { recursive: true }); });
  const api = async (method, p, body) => {
    const r = await fetch(`${url}/api/${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const events = async (p, body) => {
    const r = await fetch(`${url}/api/${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return (await r.text()).split('\n\n').filter((x) => x.startsWith('data: ')).map((x) => JSON.parse(x.slice(6)));
  };
  const conn = (await api('POST', 'connections', { name: 'Test', kind, baseUrl: ai.url, model: kind === 'anthropic' ? 'claude-opus-5-6' : 'm', apiKey: 'sk-secret', ...extra })).body;
  const start = async () => (await api('POST', 'chats', { scenarioId: 'starter-scenario-eleven' })).body;
  return { ai, url, api, events, conn, start, db, dataDir };
}

for (const kind of ['openai', 'anthropic', 'ollama']) {
  test(`${kind}: reply, regenerate, continue`, async (t) => {
    const x = await setup(t, { reply: '[[Pell]] *grins* Technically, yes.' }, kind);
    const chat = await x.start();
    assert.match(chat.messages[0].variants[0], /Rowan Mercer, did you see me/);
    await x.api('POST', `chats/${chat.id}/messages`, { text: 'Is it safe?' });
    let done = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
    assert.equal(done.type, 'done', JSON.stringify(done));
    assert.equal(done.chat.messages.at(-1).variants[0], '[[Pell]] *grins* Technically, yes.');
    done = (await x.events(`chats/${chat.id}/generate`, { mode: 'regenerate' })).at(-1);
    assert.equal(done.chat.messages.at(-1).variants.length, 2);
    assert.equal(done.chat.messages.length, 3);
    done = (await x.events(`chats/${chat.id}/generate`, { mode: 'continue' })).at(-1);
    assert.match(done.chat.messages.at(-1).variants[1], /yes\.\n\n\[\[Pell\]\]/);
    const { body, headers } = x.ai.seen.at(-1);
    const msgs = body.messages.filter((m) => m.role !== 'system');
    assert.equal(msgs[0].role, 'user');
    msgs.forEach((m, i) => i && assert.notEqual(m.role, msgs[i - 1].role));
    assert.equal(msgs.at(-1).role, 'user');
    if (kind === 'anthropic') {
      assert.equal(headers['x-api-key'], 'sk-secret');
      assert.equal(body.output_config.effort, 'low');
      assert.equal(body.temperature, undefined);
      assert.equal(body.fallbacks, 'default');
      assert.match(body.system[0].text, /Ines Calloway/);
    } else if (kind === 'ollama') assert.equal(body.options.num_ctx, 8192);
    else assert.equal(headers.authorization, 'Bearer sk-secret');
  });
}

test('the AI cannot speak for the user', async (t) => {
  const x = await setup(t, { reply: '[[Pell]] After you.\n\n[[Rowan Mercer]] I jump into the hole.' });
  const chat = await x.start();
  const evs = await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  assert.equal(evs.at(-1).chat.messages.at(-1).variants[0], '[[Pell]] After you.');
  assert.ok(!evs.some((e) => e.text?.includes('jump')));
});

test('keys never reach the browser, backup, or a changed address', async (t) => {
  const x = await setup(t, {});
  const state = JSON.stringify((await x.api('GET', 'state')).body);
  assert.ok(!state.includes('sk-secret') && state.includes('"hasKey":true'));
  assert.ok(!JSON.stringify((await x.api('GET', 'export')).body).includes('sk-secret'));
  const moved = (await x.api('PUT', `connections/${x.conn.id}`, { baseUrl: 'https://elsewhere.example/v1' })).body;
  assert.equal(moved.hasKey, false);
  assert.equal(fs.statSync(path.join(x.dataDir, 'settings.json')).mode & 0o777, 0o600);
});

test('other websites are refused', async (t) => {
  const x = await setup(t, {});
  assert.equal((await fetch(`${x.url}/api/state`, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${x.url}/api/chats`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(`${x.url}/..%2fdesktop.js`)).status, 404);
});

test('adult content needs every condition', async (t) => {
  const x = await setup(t, { reply: 'ok' });
  const chat = await x.start();
  const explicit = async () => {
    await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
    return x.ai.seen.at(-1).body.messages[0].content.includes('chosen to allow explicit');
  };
  assert.equal((await x.api('PUT', 'settings', { adult: { enabled: true } })).status, 400, 'needs age confirmation');
  await x.api('PUT', `chats/${chat.id}`, { adult: true });
  assert.equal(await explicit(), false, 'setting off');
  await x.api('PUT', 'settings', { adult: { enabled: true, confirmAge: true } });
  assert.equal(await explicit(), true, 'all adults, local connection');
  await x.api('PUT', 'characters/starter-char-pell', { age: '16' });
  assert.equal(await explicit(), false, 'an age under 18 wins over the label');
  await x.api('PUT', 'characters/starter-char-pell', { age: '29', realPerson: true });
  assert.equal(await explicit(), false, 'real person');
  await x.api('PUT', 'characters/starter-char-pell', { realPerson: false, ageGroup: 'unknown' });
  assert.equal(await explicit(), false, 'age not set');
  await x.api('PUT', 'characters/starter-char-pell', { ageGroup: 'adult' });
  await x.api('PUT', `connections/${x.conn.id}`, { adultOk: false });
  assert.equal(await explicit(), false, 'connection does not allow it');
  assert.equal(isConfirmedAdult({ ageGroup: 'adult', age: 'appears 17' }), false);
});

test('Anthropic is never used for adult scenes', async (t) => {
  const x = await setup(t, { reply: 'ok' }, 'anthropic', { adultOk: true });
  await x.api('PUT', 'settings', { adult: { enabled: true, confirmAge: true } });
  const chat = await x.start();
  assert.match(chat.adultBlock, /connection/);
});

test('long scenes are folded into memory', async (t) => {
  const x = await setup(t, { reply: (b) => (JSON.stringify(b).includes('keep the memory') ? 'MEMORY: they met Tam.' : '[[Pell]] Right.') }, 'ollama', { contextTokens: 5000 });
  const chat = await x.start();
  for (let i = 0; i < 14; i++) await x.api('POST', `chats/${chat.id}/messages`, { text: `Turn ${i}. ${'The water is rising again. '.repeat(40)}` });
  const evs = await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  const done = evs.at(-1);
  assert.equal(done.type, 'done', JSON.stringify(done));
  assert.match(done.chat.memory.text, /MEMORY/);
  const last = JSON.stringify(x.ai.seen.at(-1).body);
  assert.ok(last.includes('MEMORY: they met Tam') && last.includes('Turn 13') && !last.includes('Turn 0.'));
  assert.ok(last.length / 3.6 < 5000, `fits the context (${Math.round(last.length / 3.6)})`);
  // Rewinding past the summary clears it.
  const cut = await x.api('DELETE', `chats/${chat.id}/messages/${done.chat.messages[1].id}?after=1`);
  assert.equal(cut.body.memory.text, '');
});

test('create a character, even when schemas are not supported', async (t) => {
  const fallback = { name: 'Zed', tagline: 't', source: 'Original', age: 30, ageGroup: 'adult', realPerson: false, appearance: 'a', personality: 'p', voice: 'v', backstory: 'b', abilities: 'a', relationships: 'r', goals: 'g', limits: 'l', greeting: 'hi', examples: 'e', tags: ['x'], unsure: [] };
  const x = await setup(t, { rejectSchema: true, fallback });
  const done = (await x.events('create', { kind: 'character', request: 'Zed the wizard' })).at(-1);
  assert.equal(done.draft?.name, 'Zed', JSON.stringify(done));
  assert.equal(done.draft.age, '30');
  assert.ok((await x.api('GET', 'state')).body.characters.every((c) => c.name !== 'Zed'), 'drafts are not saved');
});

for (const kind of ['openai', 'anthropic', 'ollama']) {
  test(`${kind}: build a whole scene`, async (t) => {
    const x = await setup(t, {}, kind);
    const done = (await x.events('create', { kind: 'scene', request: 'A heist on the moon' })).at(-1);
    assert.equal(done.type, 'done', JSON.stringify(done));
    assert.equal(done.chat.messages.length, 1);
    const s = (await x.api('GET', 'state')).body;
    assert.equal(s.characters.length, 5);
    assert.equal(s.worlds.length, 2);
  });
}

test('errors are explained and the scene stays usable', async (t) => {
  const x = await setup(t, { status: 401 });
  const chat = await x.start();
  let e = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
  assert.match(e.message, /key was not accepted/);
  x.ai.script.status = 0; x.ai.script.reply = 'Back.';
  e = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
  assert.equal(e.type, 'done');
});

test('a refusal is reported, not saved', async (t) => {
  const x = await setup(t, { reply: 'I', stop: 'refusal' }, 'anthropic');
  const chat = await x.start();
  const e = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
  assert.match(e.message, /declined/);
  assert.equal((await x.api('GET', `chats/${chat.id}`)).body.messages.length, 1);
});

test('stop keeps what was written', async (t) => {
  const x = await setup(t, { reply: 'word '.repeat(200), delay: 10 });
  const chat = await x.start();
  const p = x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await x.api('POST', `chats/${chat.id}/messages`, { text: 'hey' })).status, 409);
  await x.api('POST', `chats/${chat.id}/stop`, {});
  const done = (await p).at(-1);
  assert.equal(done.type, 'done');
  const text = done.chat.messages.at(-1).variants[0];
  assert.ok(text.length > 10 && text.length < 900);
});

test('finds local AI and lists models', async (t) => {
  const x = await setup(t, {}, 'ollama');
  assert.deepEqual((await x.api('GET', 'detect')).body[0].models, ['llama-test']);
  assert.deepEqual((await x.api('GET', `connections/${x.conn.id}/models`)).body, ['llama-test']);
});

test('data survives a restart; backup restores into a fresh copy', async (t) => {
  const a = await setup(t, {});
  const chat = await a.start();
  assert.ok(createApp({ dataDir: a.dataDir }).db.chats.has(chat.id));
  const backup = Buffer.from(JSON.stringify((await a.api('GET', 'export')).body)).toString('base64');
  const b = await setup(t, {});
  const r = await b.api('POST', 'import', { filename: 'b.json', data: backup });
  assert.deepEqual(r.body.added, { characters: 0, worlds: 0, scenarios: 0, chats: 1 });
  assert.equal((await b.api('GET', `chats/${chat.id}`)).body.messages.length, 1);
});

test('character cards: JSON, PNG, and round trip', () => {
  const card = { spec: 'chara_card_v2', data: { name: 'Vex', description: 'A thief', first_mes: 'Hi {{user}}', character_book: { entries: [{ keys: ['guild'], content: 'The guild' }] } } };
  const got = importCard(Buffer.from(JSON.stringify(card)));
  assert.equal(got.character.greeting, 'Hi {{user}}');
  assert.equal(got.character.ageGroup, 'unknown');
  assert.equal(got.world.lore[0].keys[0], 'guild');
  const data = Buffer.from(`chara\0${Buffer.from(JSON.stringify(card)).toString('base64')}`, 'latin1');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), len, Buffer.from('tEXt'), data, Buffer.alloc(4)]);
  assert.equal(importCard(png).character.name, 'Vex');
  assert.equal(importCard(Buffer.from(JSON.stringify(exportCard(got.character)))).character.name, 'Vex');
  assert.throws(() => importCard(Buffer.from('hello')), /not a character card/);
});

test('lore triggers on whole words; wiki text is cleaned', () => {
  const w = { lore: [{ title: 'Bell', keys: ['bell'], text: 'x' }, { title: 'Ann', keys: ['ann'], text: 'y' }] };
  assert.deepEqual(triggeredLore(w, 'I heard the bells. Annoying.').map((l) => l.title), ['Bell']);
  const out = cleanWikitext("{{Infobox|name = Kira|species = Elf|home = [[The Vale|Vale]]|weapon = Bow}}\n'''Kira''' is an [[elf]].<ref>x</ref> [[File:a.png|thumb]]");
  assert.match(out, /species: Elf/); assert.match(out, /Kira is an elf\./); assert.ok(!/[[{]/.test(out));
  assert.equal(parseFandom('https://starwars.fandom.com/wiki/Yoda'), 'starwars');
  assert.equal(parseFandom('evil.com/x'), null);
});

test('phone access is off by default and needs the code', async (t) => {
  const x = await setup(t, {});
  assert.equal((await x.api('GET', 'phone')).body.on, false);
  const on = (await x.api('PUT', 'phone', { on: true })).body;
  assert.match(on.code, /^[a-z2-9]{10}$/);
  assert.ok(!JSON.stringify((await x.api('GET', 'state')).body).includes(on.code));
  if (!on.links.length) return t.skip('no network on this machine');
  const base = new URL(on.links[0]).origin;
  const get = (p, pair, method = 'GET') => fetch(`${base}/${p}`, { method, headers: pair ? { 'x-pair': pair } : {} }).then((r) => r.status);
  assert.equal(await get(''), 200);
  assert.equal(await get('api/state'), 401);
  assert.equal(await get('api/state', 'wrongwrong'), 401);
  assert.equal(await get('api/state', on.code), 200);
  assert.equal(await get('api/phone', on.code), 403);
  for (let i = 0; i < 20; i++) await get('api/state', 'wrongwrong');
  assert.equal(await get('api/state', 'wrongwrong'), 429);
  const fresh = (await x.api('PUT', 'phone', { on: true, newCode: true })).body;
  assert.notEqual(fresh.code, on.code);
  await x.api('PUT', 'phone', { on: false });
  await assert.rejects(get(''));
});

test('lookup picks the main page unless a version is asked for', () => {
  const t = ['Geralt of Rivia/Netflix series', 'Geralt of Rivia', 'Ciri'];
  assert.equal(choosePage(t, 'Geralt of Rivia', 'The Witcher 3'), 'Geralt of Rivia');
  assert.equal(choosePage(t, 'Geralt', 'Netflix series'), 'Geralt of Rivia/Netflix series');
  assert.deepEqual(namesIn('Yoda in exile on Dagobah'), ['Yoda in exile on Dagobah', 'Yoda']);
  const long = `Intro.\n==Biography==\n${'life '.repeat(4000)}\n==Personality and traits==\nDry and patient.\n==Trivia==\nx`;
  assert.match(focus(long, 5000), /Dry and patient/);
  assert.ok(focus(long, 5000).length <= 5100 && !focus(long, 5000).includes('Trivia'));
});

test('watching: the AI plays the whole group, and the user can step in and out', async (t) => {
  const x = await setup(t, { reply: '[[Ines Calloway]] No.\n\n[[Rowan Mercer]] Yes.' });
  const chat = (await x.api('POST', 'chats', { scenarioId: 'starter-scenario-eleven', watch: true })).body;
  assert.equal(chat.you, null);
  assert.equal(chat.cast.length, 3);
  assert.match(chat.messages[0].variants[0], /Rowan Mercer, did you see me/);
  await x.api('POST', `chats/${chat.id}/messages`, { text: 'The lamp goes out.' });
  const done = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
  assert.match(done.chat.messages.at(-1).variants[0], /Rowan Mercer\]\] Yes/, 'nobody is cut off');
  const sent = x.ai.seen.at(-1).body.messages;
  assert.match(sent[0].content, /The user is not in the story/);
  assert.ok(!sent[0].content.includes("# The user's character"));
  assert.ok(JSON.stringify(sent).includes('[[Direction]] The lamp goes out.'));
  assert.equal((await x.events(`chats/${chat.id}/generate`, { mode: 'suggest' })).at(-1).type, 'error');
  let c = (await x.api('PUT', `chats/${chat.id}`, { youId: 'starter-char-pell' })).body;
  assert.equal(c.you.name, 'Pell'); assert.equal(c.cast.length, 2);
  c = (await x.api('PUT', `chats/${chat.id}`, { youId: null })).body;
  assert.equal(c.you, null); assert.equal(c.cast.length, 3);
  const noLead = (await x.api('POST', 'chats', { scenarioId: 'starter-scenario-eleven', watch: true, castIds: ['starter-char-pell', 'starter-char-ines'] })).body;
  assert.equal(noLead.messages.length, 0, 'no opening written around someone absent');
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

for (const kind of ['openai', 'openrouter', 'sd']) {
  test(`${kind}: pictures are per scene, limited, and cleaned up`, async (t) => {
    const x = await setup(t, { reply: 'A woman with a lamp in a flooded hall.', png: PNG });
    const chat = await x.start();
    const first = chat.messages[0].id;
    const draw = async (id = chat.id) => (await x.events(`chats/${id}/picture`, { messageId: first })).at(-1);
    assert.match((await draw()).message, /Turn on pictures/);
    await x.api('PUT', `chats/${chat.id}`, { pictures: { on: true, limit: 2 } });
    assert.match((await draw()).message, /Connect an image service/);
    await x.api('PUT', 'images', { kind, baseUrl: x.ai.url, model: kind === 'sd' ? '' : 'painter', apiKey: 'sk-image' });
    assert.ok(!JSON.stringify((await x.api('GET', 'state')).body).includes('sk-image'));
    const done = await draw();
    assert.equal(done.type, 'done', JSON.stringify(done));
    const pic = done.chat.messages[0].pictures[0];
    assert.equal((await x.api('GET', `chats/${chat.id}/pictures/${pic.id}`)).body.src, `data:image/png;base64,${PNG}`);
    if (kind === 'sd') assert.match(x.ai.seen.at(-1).body.negative_prompt, /nude/);
    assert.match(JSON.stringify(x.ai.seen.at(-2).body), /fully and ordinarily clothed/);
    await draw();
    assert.match((await draw()).message, /used all 2/);
    assert.equal((await x.start()).pictures.on, false, 'a new scene starts with pictures off');
    const file = path.join(x.dataDir, 'pictures', `${pic.id}.json`);
    const copy = (await x.api('POST', `chats/${chat.id}/branch`, { messageId: first })).body;
    await x.api('DELETE', `chats/${chat.id}`);
    assert.ok(fs.existsSync(file), 'the branch still shows it');
    await x.api('DELETE', `chats/${copy.id}`);
    assert.ok(!fs.existsSync(file));
  });
}

test('no pictures of real people or in explicit scenes', async (t) => {
  const x = await setup(t, { reply: 'x', png: PNG });
  await x.api('PUT', 'images', { kind: 'sd', baseUrl: x.ai.url });
  await x.api('PUT', 'settings', { adult: { enabled: true, confirmAge: true } });
  const chat = await x.start();
  const on = async (p) => (await x.api('PUT', `chats/${chat.id}`, p)).body.pictureBlock;
  assert.equal(await on({ pictures: { on: true } }), null);
  assert.match(await on({ adult: true }), /explicit/);
  assert.match((await x.events(`chats/${chat.id}/picture`, { messageId: chat.messages[0].id })).at(-1).message, /explicit/);
  await x.api('PUT', 'characters/starter-char-pell', { realPerson: true });
  assert.match(await on({ adult: false }), /real person/);
});

test('a scene can start with nobody in it', async (t) => {
  const x = await setup(t, { reply: '[[Narrator]] *A bus stop.*\n\n[[Joan]] You waiting for the 9?' });
  for (const body of [{}, { watch: true }, { castIds: [], youId: null, worldId: null }]) {
    const made = await x.api('POST', 'chats', body);
    assert.ok(made.status < 300, JSON.stringify(made.body));
    assert.equal(made.body.you, null);
    assert.equal(made.body.messages.length, 0);
  }
  const chat = (await x.api('POST', 'chats', {})).body;
  const done = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
  assert.match(done.chat.messages[0].variants[0], /Joan/);
  const sent = JSON.stringify(x.ai.seen.at(-1).body.messages);
  assert.match(sent, /Nobody has been cast yet/);
  assert.match(sent, /How people talk/);
  assert.match(sent, /remember how people talk/);
  await x.api('POST', `chats/${chat.id}/messages`, { text: 'It starts to rain.' });
  const c = (await x.api('PUT', `chats/${chat.id}`, { youId: 'starter-char-pell' })).body;
  assert.equal(c.you.name, 'Pell');
  // Leaving the role empty is respected even when the scenario suggests one.
  const open = (await x.api('POST', 'chats', { scenarioId: 'starter-scenario-eleven', youId: null })).body;
  assert.equal(open.you, null);
  assert.equal(open.messages.length, 0);
  // Explicit content needs a named adult.
  await x.api('PUT', 'settings', { adult: { enabled: true, confirmAge: true } });
  const bare = (await x.api('POST', 'chats', {})).body;
  assert.match(bare.adultBlock, /marked as an adult/);
});

test('quotation marks around speech are removed, and others are kept', async () => {
  const { unquote } = await import('../public/core/prompts.js');
  assert.equal(unquote('[[Dana]] “Keys.” *She waits.* “Now.”\n\n[[Marcus]] "Yeah."'), '[[Dana]] Keys. *She waits.* Now.\n\n[[Marcus]] Yeah.');
  assert.equal(unquote('[[Dana]] “Keys'), '[[Dana]] Keys', 'while streaming');
  const kept = '[[Dana]] He said "no" twice. *The sign says "closed".*';
  assert.equal(unquote(kept), kept);
});

test('starter content is refreshed only where the user has not changed it', async () => {
  const { Store } = await import('../public/core/store.js');
  const { starterContent } = await import('../public/core/starter.js');
  const old = structuredClone(starterContent());
  const [ines, pell] = old.characters;
  ines.examples = 'old'; ines.createdAt = ines.updatedAt = 5;
  pell.examples = 'mine'; pell.updatedAt = pell.createdAt + 1;
  old.characters.length = 2; // Rowan was deleted
  const written = [];
  const disk = { saved: { library: old }, write: (k) => written.push(k), remove() {} };
  const db = new Store(disk);
  assert.notEqual(db.characters.get(ines.id).examples, 'old');
  assert.equal(db.characters.get(ines.id).createdAt, 5);
  assert.equal(db.characters.get(pell.id).examples, 'mine');
  assert.equal(db.characters.size, 2);
  assert.deepEqual(written, ['library']);
});

const PORTRAIT = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='}`;
const everything = (db) => JSON.stringify(['characters', 'worlds', 'scenarios', 'chats'].map((k) => [...db[k].values()]));

test('a code gives the same character, world, scenario and scene on another device', async (t) => {
  const a = await setup(t, { reply: '[[Zoë]] Hm. No.' });
  const b = await setup(t, { reply: '[[Zoë]] Still no.' });
  const world = (await a.api('POST', 'worlds', { name: 'Fenmoor', overview: 'Wet.', lore: [{ title: 'Eel', keys: ['eel'], text: 'Big 鰻', always: true }] })).body;
  const zoe = (await a.api('POST', 'characters', { name: 'Zoë', ageGroup: 'adult', age: '30', voice: 'Flat 🙂', examples: 'Hm.\nNo.', tags: ['x'], portrait: PORTRAIT })).body;
  const gone = (await a.api('POST', 'characters', { name: 'Ghost', voice: 'Faint' })).body;
  const plot = (await a.api('POST', 'scenarios', { name: 'Eels', worldId: world.id, castIds: [zoe.id], youId: 'starter-char-rowan', setup: 'A boat.' })).body;
  const chat = (await a.api('POST', 'chats', { scenarioId: plot.id, castIds: [zoe.id, gone.id], note: 'slow' })).body;
  await a.api('POST', `chats/${chat.id}/messages`, { text: 'Got an eel?' });
  await a.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  await a.events(`chats/${chat.id}/generate`, { mode: 'regenerate' });
  await a.api('PUT', `chats/${chat.id}`, { facts: 'It rains', memoryText: 'They met.' });
  await a.api('DELETE', `characters/${gone.id}`);
  const before = everything(b.db);
  const beforeA = everything(a.db);
  const code = async (p) => (await a.api('GET', `${p}/code`)).body.code;
  const move = async (c, to = b) => (await to.api('POST', 'codes', { code: c })).body;

  const c1 = await code(`characters/${zoe.id}`);
  const r1 = await move(`Here you go:\n${c1.match(/.{1,60}/g).join('\r\n')}\nenjoy`); // as a message app might wrap it
  const bare = ({ id, createdAt, updatedAt, ...x }) => x;
  assert.deepEqual(bare(b.db.characters.get(r1.id)), bare(a.db.characters.get(zoe.id)));
  assert.equal((await move(c1)).id, r1.id, 'adding it twice makes no second copy');
  const r2 = await move(await code(`worlds/${world.id}`));
  assert.deepEqual(bare(b.db.worlds.get(r2.id)), bare(a.db.worlds.get(world.id)));
  const r3 = await move(await code(`scenarios/${plot.id}`));
  const plotB = b.db.scenarios.get(r3.id);
  assert.equal(plotB.worldId, r2.id);
  assert.deepEqual(plotB.castIds, [r1.id]);
  assert.equal(plotB.youId, 'starter-char-rowan', 'identical starter content is reused');

  const sceneCode = await code(`chats/${chat.id}`);
  const r4 = await move(sceneCode);
  const scene = (await b.api('GET', `chats/${r4.id}`)).body;
  const original = (await a.api('GET', `chats/${chat.id}`)).body;
  assert.deepEqual(scene.messages.map((m) => [m.role, m.speakerName, m.variants, m.active]), original.messages.map((m) => [m.role, m.speakerName, m.variants, m.active]));
  assert.deepEqual(scene.cast.map((c) => c.name), ['Zoë', 'Ghost']);
  assert.equal(scene.cast[1].voice, 'Faint');
  assert.equal(scene.you.name, 'Rowan Mercer');
  assert.deepEqual([scene.note, scene.facts, scene.memory.text, scene.worldId, scene.scenarioId], ['slow', 'It rains', 'They met.', r2.id, r3.id]);
  assert.equal((await b.events(`chats/${r4.id}/generate`, { mode: 'reply' })).at(-1).type, 'done', 'the scene carries on');

  // Nothing that was here before has changed or gone, on either device.
  for (const [i, items] of JSON.parse(before).entries()) for (const x of items) assert.deepEqual(b.db[['characters', 'worlds', 'scenarios', 'chats'][i]].get(x.id), x);
  assert.equal(everything(a.db), beforeA);

  // A changed version arrives beside the old one.
  await a.api('PUT', `characters/${zoe.id}`, { voice: 'Loud' });
  const r5 = await move(await code(`characters/${zoe.id}`));
  assert.notEqual(r5.id, r1.id);
  assert.equal(b.db.characters.get(r1.id).voice, 'Flat 🙂');
  const small = (await a.api('GET', `characters/${zoe.id}/code?portraits=0`)).body;
  assert.ok(small.hasPortraits && small.code.length < (await code(`characters/${zoe.id}`)).length);
  assert.equal((await move(small.code)).id, r5.id);
});

test('bad codes add nothing, and codes never carry keys or explicit mode', async (t) => {
  const { makeCode } = await import('../public/core/codes.js');
  const x = await setup(t, { reply: 'x' });
  const chat = await x.start();
  await x.api('PUT', 'settings', { adult: { enabled: true, confirmAge: true } });
  await x.api('PUT', `chats/${chat.id}`, { adult: true });
  const { code } = (await x.api('GET', `chats/${chat.id}/code`)).body;
  const { readCode } = await import('../public/core/codes.js');
  assert.ok(!JSON.stringify(await readCode(code)).includes('sk-secret'));
  const before = everything(x.db);
  const mid = code.length >> 1;
  for (const bad of ['', 'hello', code.slice(0, -4), code.slice(0, mid), code.slice(0, mid) + (code[mid] === 'A' ? 'B' : 'A') + code.slice(mid + 1),
    await makeCode(null), await makeCode({ v: 1, kind: 'scene', chat: { messages: 3 } }), await makeCode({ v: 2, kind: 'character' }), await makeCode({ v: 1, kind: 'character', id: 'a', characters: [{ id: 'a' }] })]) {
    const r = await x.api('POST', 'codes', { code: bad });
    assert.equal(r.status, 400, JSON.stringify(r.body));
  }
  assert.equal(everything(x.db), before);
  const r = (await x.api('POST', 'codes', { code })).body;
  assert.equal(x.db.chats.get(r.id).adult, false);
  const odd = await makeCode({ v: 1, kind: 'character', id: 'a', characters: [{ id: 'a', name: 'Odd [[x]]', voice: { a: 1 }, tags: [{}, 'ok'], portrait: 'https://example.com/x.png', createdAt: 1 }] });
  const o = x.db.characters.get((await x.api('POST', 'codes', { code: odd })).body.id);
  assert.deepEqual([o.name, o.voice, o.tags, o.portrait, o.ageGroup], ['Odd x', '', ['ok'], '', 'unknown']);
});
