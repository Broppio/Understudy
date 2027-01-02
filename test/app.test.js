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

// ---------- Tuning, dice and items, cost, backups, speech, Strata ----------

const last = (chat) => chat.messages.at(-1);
const person = (chat, id) => chat.game.people[id];

test('lines marked right or wrong shape how the character talks', async (t) => {
  const x = await setup(t, { reply: '[[Pell]] *grins* Technically, yes.' });
  const chat = await x.start();
  const pell = chat.cast.find((c) => c.name === 'Pell');
  const mark = (body) => x.api('POST', `chats/${chat.id}/tune`, { who: 'Pell', ...body });
  await mark({ text: '*grins* Technically, yes.', verdict: 'good' });
  let r = await mark({ text: 'I shall endeavour to assist.', verdict: 'bad', better: 'Yeah, hang on.' });
  assert.deepEqual(r.body.cast.find((c) => c.name === 'Pell').tuning, { good: ['Technically, yes.'], bad: [{ text: 'I shall endeavour to assist.', better: 'Yeah, hang on.' }] });
  await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  const sent = JSON.stringify(x.ai.seen.at(-1).body);
  assert.match(sent, /sound exactly right[^]*Technically, yes\.[^]*Never talk like this[^]*endeavour[^]*They would say: Yeah, hang on\./);
  // it travels with the character, and can be taken back
  const code = (await x.api('GET', `characters/${pell.id}/code`)).body.code;
  const y = await setup(t, {});
  const made = (await y.api('POST', 'codes', { code })).body;
  assert.equal(y.db.characters.get(made.id).tuning.bad[0].better, 'Yeah, hang on.');
  await mark({ text: 'Technically, yes.', verdict: 'none' });
  r = await mark({ text: 'I shall endeavour to assist.', verdict: 'none' });
  assert.equal(r.body.cast.find((c) => c.name === 'Pell').tuning, undefined);
  // someone the AI brought in
  r = await x.api('POST', `chats/${chat.id}/tune`, { who: 'The Guard', text: 'Halt.', verdict: 'good' });
  assert.deepEqual(r.body.tuning['the guard'].good, ['Halt.']);
});

test('items and health follow the story, and a retry or rewind undoes them', async (t) => {
  let reply = '[[Pell]] Here.\n\n<<lose | Pell | brass key | 1>>\n<<gain | Rowan | brass key | 1>>\n<<health | Pell | -3>>\n<<lose | Pell | crown | 1>>\n<<gain | Nobody | sword | 1>>';
  const x = await setup(t, { reply: () => reply });
  let chat = await x.start();
  assert.equal(chat.game.on, false, 'off unless asked for');
  const pell = chat.cast.find((c) => c.name === 'Pell').id;
  const you = chat.youId;
  await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  assert.ok(!JSON.stringify(x.ai.seen.at(-1).body).includes('uses dice'), 'the AI hears nothing about it while off');
  await x.api('DELETE', `chats/${chat.id}/messages/${last((await x.api('GET', `chats/${chat.id}`)).body).id}`);
  await x.api('PUT', `chats/${chat.id}`, { game: { on: true } });
  chat = (await x.api('POST', `chats/${chat.id}/items`, { do: 'add', who: pell, item: 'brass key', qty: 1 })).body;
  assert.deepEqual(person(chat, pell).items, [{ name: 'brass key', qty: 1 }]);

  const evs = await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  chat = evs.at(-1).chat;
  assert.ok(!evs.slice(0, -1).some((e) => e.text?.includes('<')), 'notes never show while streaming');
  assert.equal(last(chat).variants[0], '[[Pell]] Here.');
  assert.match(JSON.stringify(x.ai.seen.at(-1).body), /Carries brass key/);
  assert.deepEqual(person(chat, pell), { max: 10, hp: 7, stats: { Strength: 1, Agility: 1, Wits: 1, Charm: 1 }, items: [] });
  assert.deepEqual(person(chat, you).items, [{ name: 'brass key', qty: 1 }]);
  assert.equal(last(chat).events[0].length, 3, 'things nobody has, and strangers, are ignored');

  reply = '[[Pell]] No.';
  chat = (await x.events(`chats/${chat.id}/generate`, { mode: 'regenerate' })).at(-1).chat;
  assert.equal(person(chat, pell).hp, 10);
  assert.equal(person(chat, pell).items.length, 1);
  chat = (await x.api('PATCH', `chats/${chat.id}/messages/${last(chat).id}`, { active: 0 })).body;
  assert.equal(person(chat, pell).hp, 7);
  chat = (await x.api('POST', `chats/${chat.id}/items`, { do: 'give', who: you, to: pell, item: 'brass key' })).body;
  assert.match(last(chat).variants[0], /^\*hands Pell the brass key\*$/);
  assert.equal(person(chat, pell).items[0].name, 'brass key');
  assert.equal((await x.api('POST', `chats/${chat.id}/items`, { do: 'drop', who: you, item: 'brass key' })).status, 400);

  const code = (await x.api('GET', `chats/${chat.id}/code`)).body.code;
  const y = await setup(t, {});
  const copy = (await y.api('GET', `chats/${(await y.api('POST', 'codes', { code })).body.id}`)).body;
  const pell2 = copy.cast.find((c) => c.name === 'Pell').id;
  assert.deepEqual(person(copy, pell2), person(chat, pell));
});

test('ammunition runs down when somebody fires', async (t) => {
  let reply = '[[Pell]] Down!';
  const x = await setup(t, { reply: () => reply });
  let chat = await x.start();
  const you = chat.youId;
  const pell = chat.cast.find((c) => c.name === 'Pell').id;
  await x.api('PUT', `chats/${chat.id}`, { game: { on: true } });
  for (const who of [you, pell]) await x.api('POST', `chats/${chat.id}/items`, { do: 'add', who, item: 'bullets', qty: 6 });
  const turn = async (text, r) => { reply = r; if (text) await x.api('POST', `chats/${chat.id}/messages`, { text }); chat = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1).chat; };
  const left = (id) => person(chat, id).items.find((i) => i.name === 'bullets')?.qty ?? 0;
  await turn('*I raise the pistol and fire twice at the door*', '[[Pell]] Down!');
  assert.equal(left(you), 4, 'counted even though the AI forgot');
  await turn('*I fire at the lock*', '[[Pell]] Good.\n<<lose | Rowan | bullet | 1>>');
  assert.equal(left(you), 3, 'not counted twice when the AI notes it');
  await turn('', '[[Pell]] *shoots at the ceiling* Move!');
  assert.deepEqual([left(you), left(pell)], [3, 5]);
  await turn('*I almost fire, then lower the gun*', '[[Pell]] *shoots Rowan a look* Well?');
  assert.deepEqual([left(you), left(pell)], [3, 5]);
  await turn('*I empty it. I fire five times*', '[[Pell]] Stop!');
  assert.equal(left(you), 0);
  assert.deepEqual(person(chat, you).items, []);
  chat = (await x.events(`chats/${chat.id}/generate`, { mode: 'regenerate' })).at(-1).chat;
  assert.equal(left(you), 0, 'a retry counts once');
});

test('the app rolls the dice, not the AI', async (t) => {
  let reply = '[[Pell]] *eyes the gap*\n<<check | Rowan Mercer | Agility | 15>>\n<<check | Pell | Wits | 12>>';
  const x = await setup(t, { reply: () => reply });
  let chat = await x.start();
  await x.api('PUT', `chats/${chat.id}`, { game: { on: true, stats: ['Agility', 'Wits'], person: { id: chat.youId, stats: { Agility: 4 } } } });
  chat = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1).chat;
  assert.equal(chat.game.check.need, 15);
  const pells = last(chat).events[0].find((e) => e.t === 'roll');
  assert.ok(pells.die >= 1 && pells.die <= 20);
  chat = (await x.api('POST', `chats/${chat.id}/messages`, { text: '', roll: 'Agility' })).body;
  const mine = last(chat).events[0][0];
  assert.deepEqual([mine.stat, mine.mod, mine.need], ['Agility', 4, 15]);
  assert.equal(mine.ok, mine.die === 20 || (mine.die !== 1 && mine.die + 4 >= 15));
  assert.equal(chat.game.check, null);
  reply = '[[Pell]] Ha.';
  await x.events(`chats/${chat.id}/generate`, { mode: 'reply' });
  const sent = JSON.stringify(x.ai.seen.at(-1).body);
  assert.match(sent, new RegExp(`Rowan Mercer tried something with Agility and ${mine.ok ? 'succeeded' : 'failed'}`));
  assert.match(sent, new RegExp(`Pell tried something with Wits and ${pells.ok ? 'succeeded' : 'failed'}`));
});

test('the AI can hand out starting stats and items', async (t) => {
  const x = await setup(t, { object: (s) => (s.properties.people ? { people: [{ name: 'Pell', health: 8, stats: [{ stat: 'Wits', value: 99 }], items: [{ name: 'lantern', qty: 1 }] }, { name: 'Stranger', health: 5, stats: [], items: [] }] } : null) });
  const chat = await x.start();
  await x.api('PUT', `chats/${chat.id}`, { game: { on: true } });
  const done = (await x.events(`chats/${chat.id}/setup`, {})).at(-1);
  assert.equal(done.type, 'done', JSON.stringify(done));
  const p = person(done.chat, chat.cast.find((c) => c.name === 'Pell').id);
  assert.deepEqual([p.max, p.hp, p.stats.Wits, p.items], [8, 8, 10, [{ name: 'lantern', qty: 1 }]]);
});

test('the cost meter adds up what services report', async (t) => {
  const a = await setup(t, { usage: [1000, 200, 5000] }, 'anthropic');
  const chat = await a.start();
  let done = (await a.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1).chat;
  // 1000 in at $4, 5000 cached at $0.20, 200 out at $20, per million
  assert.ok(Math.abs(done.usage.cost - 0.009) < 1e-9, done.usage.cost);
  assert.deepEqual([done.usage.input, done.usage.output, done.usage.requests], [6000, 200, 1]);
  const s = (await a.api('GET', 'state')).body.settings;
  assert.ok(Math.abs(s.usage[s.month].cost - 0.009) < 1e-9);

  const o = await setup(t, { usage: [100, 10] }, 'ollama'); // on this computer
  done = (await o.events(`chats/${(await o.start()).id}/generate`, { mode: 'reply' })).at(-1).chat;
  assert.deepEqual([done.usage.cost, done.usage.unpriced, done.usage.output], [0, 0, 10]);

  const { costOf } = await import('../public/core/cost.js');
  const u = { input: 1e6, cacheRead: 0, cacheWrite: 0, output: 1e6 };
  const other = { kind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm' };
  assert.equal(costOf(other, u), null);
  assert.equal(costOf({ ...other, priceIn: 1, priceOut: 2 }, u), 3);
  assert.equal(costOf(other, { ...u, cost: 0.5 }), 0.5);
});

test('automatic backups bring back what was deleted and never replace anything', async (t) => {
  const x = await setup(t, {});
  const made = (await x.api('POST', 'characters', { name: 'Mara', ageGroup: 'adult' })).body;
  assert.equal((await x.api('GET', 'backups')).body.list.length, 1, 'one a day');
  const { list } = (await x.api('POST', 'backups', {})).body;
  await x.api('PUT', `characters/${made.id}`, { ...made, tagline: 'Changed' });
  await x.api('POST', 'characters', { name: 'Newer' });
  let diff = (await x.api('GET', `backups/${list[0].id}`)).body;
  assert.deepEqual(diff.map((d) => [d.name, d.state]), [['Mara', 'changed']]);
  await x.api('POST', `backups/${list[0].id}/restore`, { items: diff });
  assert.equal(x.db.characters.get(made.id).tagline, 'Changed');
  assert.ok([...x.db.characters.values()].some((c) => c.name === 'Mara (from backup)'));
  await x.api('DELETE', `characters/${made.id}`);
  diff = (await x.api('GET', `backups/${list[0].id}`)).body;
  assert.equal(diff[0].state, 'missing');
  await x.api('POST', `backups/${list[0].id}/restore`, { items: diff });
  assert.equal(x.db.characters.get(made.id).name, 'Mara');
  assert.ok([...x.db.characters.values()].some((c) => c.name === 'Newer'));
  const onDisk = fs.readdirSync(path.join(x.dataDir, 'backups')).map((f) => fs.readFileSync(path.join(x.dataDir, 'backups', f), 'utf8')).join('');
  assert.ok(onDisk.includes('Mara') && !onDisk.includes('sk-secret'));
  // deleting after an hour makes a fresh copy first
  x.db.settings.backups.forEach((b) => { b.at -= 2 * 36e5; });
  const n = x.db.settings.backups.length;
  await x.api('DELETE', `characters/${made.id}`);
  assert.equal(x.db.settings.backups.length, n + 1);
  assert.ok(JSON.parse(fs.readFileSync(path.join(x.dataDir, 'backups', `${x.db.settings.backups[0].id}.json`))).characters.some((c) => c.id === made.id));
  for (let i = 0; i < 9; i++) await x.api('POST', 'backups', {});
  assert.ok(x.db.settings.backups.length <= 6, 'old ones are cleared');
  assert.equal(fs.readdirSync(path.join(x.dataDir, 'backups')).length, x.db.settings.backups.length);
});

test('speech goes to the connected service and keys stay put', async (t) => {
  const x = await setup(t, {});
  const audio = { audio: Buffer.from('sound').toString('base64'), type: 'audio/webm;codecs=opus', lang: 'en' };
  assert.equal((await x.api('POST', 'transcribe', audio)).status, 400);
  const saved = await x.api('PUT', 'speech', { baseUrl: x.ai.url, model: 'whisper-1', apiKey: 'sk-voice' });
  assert.deepEqual([saved.body.hasKey, JSON.stringify(saved.body).includes('sk-voice')], [true, false]);
  assert.equal((await x.api('POST', 'transcribe', audio)).body.text, 'Hold the door.');
  const { headers, body } = x.ai.seen.at(-1);
  assert.equal(headers.authorization, 'Bearer sk-voice');
  assert.match(body.form, /filename="speech\.webm"[^]*sound[^]*whisper-1/);
  await x.api('PUT', 'speech', { baseUrl: 'https://elsewhere.example/v1', model: 'm', apiKey: '' });
  assert.equal(x.db.settings.speech.apiKey, '', 'a key never follows a changed address');
});

test('Strata is found, named and filled in, with or without a key', async (t) => {
  const { detectLocal } = await import('../public/core/providers.js');
  const ai = await mock({ strata: true, reply: '[[Pell]] Yes.' });
  t.after(() => ai.close());
  const app = [{ name: 'llama.cpp', kind: 'openai', baseUrl: ai.url }];
  let [found] = await detectLocal(app);
  assert.deepEqual([found.name, found.app, found.models], ['Strata', 'strata', ['qwen-q2']]);
  ai.script.needKey = 'sk-strata';
  [found] = await detectLocal(app);
  assert.deepEqual([found.name, found.needsKey], ['Strata', true]);
  const x = await setup(t, {});
  const c = (await x.api('POST', 'connections', { name: 'Strata', app: 'strata', kind: 'openai', baseUrl: ai.url, model: '', apiKey: 'sk-strata', adultOk: true })).body;
  assert.deepEqual([c.model, c.contextTokens], ['qwen-q2', 32768]);
  const chat = await x.start();
  await x.api('PUT', `chats/${chat.id}`, { connectionId: c.id });
  const done = (await x.events(`chats/${chat.id}/generate`, { mode: 'reply' })).at(-1);
  assert.equal(done.type, 'done', JSON.stringify(done));
  assert.ok(ai.seen.at(-1).body.max_tokens >= 8192, 'room for thinking');
  assert.equal(done.chat.usage.cost, 0);
});
