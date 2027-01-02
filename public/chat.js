import { h, api, events, state, toast, go, ask, face, gel, light, field, textArea, needAI, savePicture, showCode, money } from './ui.js';
import { micButton } from './mic.js';
import { spoken } from './core/tuning.js';
import { say, eventsOf } from './core/game.js';

// *actions* become italics and **stress** becomes bold.
function inline(text) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).filter(Boolean).map((s) =>
    s.length > 4 && s.startsWith('**') ? h('strong', {}, s.slice(2, -2)) : s.length > 2 && s.startsWith('*') && s.endsWith('*') ? h('em', {}, s.slice(1, -1)) : s);
}
// Keep an action that runs over a paragraph break in italics on both sides.
const paragraphs = (t) => t.replace(/\*([^*]+)\*/g, (m, s) => (s.includes('\n\n') ? s.split(/\n{2,}/).map((x) => `*${x.trim()}*`).join('\n\n') : m))
  .split(/\n{2,}/).filter((p) => p.trim()).map((p) => h('p', {}, ...inline(p.trim())));

// One turn can hold several parts: "[[Name]] words [[Other]] words".
export function split(text, speaker) {
  const out = [];
  let who = speaker;
  for (const [i, bit] of text.split(/\[\[\s*([^\]]{1,80}?)\s*\]\]:?/).entries()) {
    if (i % 2) who = bit;
    else if (bit.trim()) {
      const last = out.at(-1);
      if (last?.who === who) last.text += `\n\n${bit.trim()}`;
      else out.push({ who, text: bit.trim() });
    }
  }
  return out;
}

export async function page(id) {
  let chat = await api('GET', `chats/${id}`);
  let running = null; // {mode, text, status}
  let editing = null;
  let ctl = null;
  let gone = false;
  let desk = innerWidth > 1080;
  let speaker = 'auto';
  let turns = 1; // how many turns to play without stopping
  let playing = false;
  let rating = null; // an older turn whose lines are being rated
  let trying = ''; // the stat to roll with the next message
  const shots = new Map(); // picture id -> its data, once loaded

  const script = h('div', { class: 'script' });
  const scroll = h('div', { class: 'scroll' }, script);
  const input = h('textarea', { 'aria-label': 'Your turn', rows: 1 });
  const side = h('aside', { class: 'desk', 'aria-label': 'Direction' });
  const controls = h('div', { class: 'row' });
  const status = h('div', { class: 'belongings' });
  const mic = micButton(input, id);
  const title = h('h1', {});
  const toggle = h('button', { class: 'btn', onclick: () => { desk = !desk; drawDesk(); } }, 'Direction');
  const root = h('div', { class: 'chat' },
    h('div', { class: 'stage' }, h('div', { class: 'top' }, h('a', { class: 'btn', href: '#/scenes' }, 'Scenes'), title, toggle), scroll,
      h('div', { class: 'compose' }, h('div', {}, !state.connections.length && needAI(), status, input, controls))), side);

  const lit = () => light([...chat.cast, chat.you].filter(Boolean));
  const find = (name) => lit().find((c) => c?.name.toLowerCase() === name.toLowerCase());
  const part = ({ who, text }) => {
    if (who.toLowerCase() === 'narrator') return h('div', { class: 'part narr' }, h('div', { class: 'lines' }, ...paragraphs(text)));
    if (who === 'Direction') return h('div', { class: 'part direction' }, h('div', { class: 'who' }, 'You direct'), h('div', { class: 'lines' }, ...paragraphs(text)));
    const c = find(who);
    const color = `--c:${c ? gel(c) : 'var(--soft)'}`;
    return h('div', { class: 'part', style: color }, h('div', { class: 'who', style: color }, c && face(c), who), h('div', { class: 'lines' }, ...paragraphs(text)));
  };

  const act = async (fn) => { try { chat = await fn(); draw(); } catch (e) { toast(e.message); } };
  const tool = (label, onclick, extra = {}) => h('button', { class: 'link', onclick, ...extra }, label);

  // ---------- Tuning how people talk ----------

  const tuningOf = (who) => (find(who) ? find(who).tuning : chat.tuning?.[who.toLowerCase()]);
  const rate = (p, verdict, better) => act(() => api('POST', `chats/${id}/tune`, { who: p.who, text: p.text, verdict, better }));
  function soundsOff(p) {
    const v = { better: '' };
    const d = h('dialog', { class: 'wide', 'aria-label': 'Sounds off' }, h('h2', {}, `${p.who} would not say that`), h('p', {}, spoken(p.text)),
      field('How would they say it?', textArea(v, 'better', { rows: 2 }), 'Optional, but it helps the most.'),
      h('div', { class: 'row' }, h('button', { class: 'btn main', onclick: () => { d.close(); rate(p, 'bad', v.better); } }, 'Save'), h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel')));
    d.addEventListener('close', () => d.remove());
    document.body.append(d);
    d.showModal();
  }
  function rated(p) {
    const el = part(p);
    if (['narrator', 'direction'].includes(p.who.toLowerCase()) || p.who === chat.you?.name) return el;
    const line = spoken(p.text);
    const t = tuningOf(p.who);
    const good = t?.good.includes(line);
    const bad = t?.bad.some((x) => x.text === line);
    el.querySelector('.lines').append(h('div', { class: 'rate' }, good || bad ? h('span', {}, good ? 'Sounds right' : 'Sounds off') : tool('Sounds right', () => rate(p, 'good'), { 'aria-label': `${p.who} sounds right here` }),
      good || bad ? tool('Undo', () => rate(p, 'none')) : tool('Sounds off', () => soundsOff(p), { 'aria-label': `${p.who} sounds off here` })));
    return el;
  }
  const notes = (m) => { const all = chat.game.on ? eventsOf(m).map(say).filter(Boolean) : []; return all.length > 0 && h('ul', { class: 'notes' }, ...all.map((x) => h('li', {}, x))); };

  function turn(m, i) {
    const last = i === chat.messages.length - 1;
    const el = h('div', { class: `turn${last ? ' last' : ''}` });
    const text = running && last && (running.mode === 'regenerate') ? running.text : m.variants[m.active];
    if (editing === m.id) {
      const v = { text };
      const area = textArea(v, 'text', { 'aria-label': 'Edit this turn' });
      el.append(area, h('div', { class: 'row', style: 'margin-top:10px;font-family:var(--ui)' },
        h('button', { class: 'btn main', onclick: () => { editing = null; act(() => api('PATCH', `chats/${id}/messages/${m.id}`, { text: v.text })); } }, 'Save'),
        h('button', { class: 'btn', onclick: () => { editing = null; draw(); } }, 'Cancel')));
      return el;
    }
    const shown = running?.mode === 'continue' && last ? `${text}\n\n${running.text}` : text;
    const rateable = !running && m.role === 'ai' && (last || rating === m.id);
    el.append(...[...split(shown, m.speakerName).map(rateable ? rated : part), notes(m), ...(m.pictures ?? []).map(picture)].filter(Boolean));
    if (running) return el;
    const n = m.variants.length;
    el.append(h('div', { class: 'tools' },
      last && m.role === 'ai' && n > 1 && h('span', { class: 'swipe' },
        tool('Previous', () => act(() => api('PATCH', `chats/${id}/messages/${m.id}`, { active: m.active - 1 })), { disabled: m.active === 0 }), `${m.active + 1} of ${n}`,
        tool('Next', () => act(() => api('PATCH', `chats/${id}/messages/${m.id}`, { active: m.active + 1 })), { disabled: m.active === n - 1 })),
      last && m.role === 'ai' && (chat.messages.length > 1 || m.asked) && tool('Try again', () => run({ mode: 'regenerate' })),
      last && m.role === 'ai' && tool('Keep going', () => run({ mode: 'continue' })),
      chat.pictures.on && !chat.pictureBlock && tool('Draw this', () => run({ mode: 'picture', messageId: m.id })),
      tool('Edit', () => { editing = m.id; draw(false); }),
      m.role === 'ai' && !last && tool(rating === m.id ? 'Done rating' : 'Rate lines', () => { rating = rating === m.id ? null : m.id; draw(false); }),
      tool('Read aloud', () => speak(shown)),
      tool('Branch here', () => act(async () => { const c = await api('POST', `chats/${id}/branch`, { messageId: m.id }); toast('Branched. The original is still in your scenes'); go(`chat/${c.id}`); return chat; })),
      tool(last ? 'Delete' : 'Rewind to before this', async () => {
        if (!last && !await ask('Rewind the scene?', `This turn and the ${chat.messages.length - 1 - i} after it will be deleted. To keep them, use Branch first.`, 'Rewind')) return;
        act(() => api('DELETE', `chats/${id}/messages/${m.id}?after=1`));
      })));
    return el;
  }

  function picture(p) {
    const img = h('img', { alt: p.prompt, src: shots.get(p.id), onload: () => { if (!gone) stick(); } });
    if (!shots.has(p.id)) {
      api('GET', `chats/${id}/pictures/${p.id}`).then((r) => { shots.set(p.id, r.src); img.src = r.src; })
        .catch(() => img.replaceWith(h('p', { class: 'soft small' }, 'This picture is not on this device.')));
    }
    return h('figure', {}, img, !running && h('div', { class: 'tools' },
      tool('Save picture', () => savePicture(shots.get(p.id), chat.title).catch((e) => toast(e.message))),
      tool('Remove picture', () => act(() => api('DELETE', `chats/${id}/pictures/${p.id}`)))));
  }
  let following = true;
  const stick = () => { if (following) scroll.scrollTop = scroll.scrollHeight; };
  scroll.addEventListener('scroll', () => { following = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140; });

  function speak(text) {
    speechSynthesis.cancel();
    const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith(navigator.language.slice(0, 2)));
    for (const p of split(text, 'Narrator')) {
      const u = new SpeechSynthesisUtterance(p.text.replace(/\*/g, ''));
      // A steady voice for each character.
      if (voices.length) u.voice = voices[[...p.who].reduce((n, c) => n + c.charCodeAt(0), 0) % voices.length];
      speechSynthesis.speak(u);
    }
  }

  function draw(follow = true) {
    if (gone) return;
    const near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140;
    title.textContent = chat.title;
    const kids = chat.messages.map(turn);
    if (running) {
      if (running.mode === 'reply' && running.text) kids.push(h('div', { class: 'turn' }, ...split(running.text, running.who).map(part)));
      if (!running.text) kids.push(h('p', { class: 'status' }, running.status));
    } else if (!kids.length) kids.push(h('p', { class: 'soft' }, chat.you ? 'The stage is empty. Say something, or let the AI open the scene.' : chat.cast.length ? 'Everyone is in place. Press Play to begin, or write what should happen first.' : 'The stage is empty. Press Play and the AI will set a scene, or write how it should begin.'));
    script.replaceChildren(...kids);
    drawControls();
    if (follow && near) scroll.scrollTop = scroll.scrollHeight;
  }

  // While text streams in, only the newest turn is redrawn.
  let queued = false;
  function drawLive() {
    if (queued || gone) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!running || gone) return;
      const near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 140;
      const n = chat.messages.length;
      const whole = running.mode === 'reply' || running.mode === 'picture' || running.mode === 'suggest' || running.mode === 'setup';
      while (script.children.length > (whole ? n : n - 1)) script.lastChild.remove();
      if (!whole) script.append(turn(chat.messages[n - 1], n - 1));
      else if (running.mode === 'reply' && running.text) script.append(h('div', { class: 'turn' }, ...split(running.text, running.who).map(part)));
      if (!running.text) script.append(h('p', { class: 'status' }, running.status));
      if (near) scroll.scrollTop = scroll.scrollHeight;
    });
  }

  function drawControls() {
    input.placeholder = chat.you ? `What does ${chat.you.name} say or do? Put *actions* in asterisks.` : 'Optional: make something happen. For example, the lights go out.';
    // Stop stays in place between turns too, so it always works.
    if (running || playing) return controls.replaceChildren(h('span', { class: 'soft small' }, !running ? 'Playing' : running.mode === 'suggest' ? 'Writing a line for you' : running.mode === 'picture' ? 'Drawing a picture' : running.mode === 'setup' ? 'Setting everyone up' : running.left ? `Playing, ${running.left} more after this` : 'The AI is writing'), h('button', { class: 'btn push', onclick: stop }, 'Stop'));
    const who = h('select', { 'aria-label': 'Who answers', onchange: (e) => { speaker = e.target.value; } },
      ...[['auto', chat.cast.length === 1 ? 'Answers naturally' : 'Anyone answers'], ...(chat.cast.length > 1 ? chat.cast.map((c) => [c.id, `${c.name} answers`]) : []), ['narrator', 'Narrator answers']]
        .map(([v, l]) => h('option', { value: v, selected: v === speaker }, l)));
    const count = !chat.you && h('select', { 'aria-label': 'How many turns to play', onchange: (e) => { turns = Number(e.target.value); } },
      ...[1, 3, 5, 10].map((n) => h('option', { value: n, selected: n === turns }, n === 1 ? '1 turn' : `${n} turns`)));
    const check = chat.game.check;
    if (!chat.game.on || !chat.you || !chat.game.stats.includes(trying)) trying = '';
    const mine = chat.you && chat.game.people[chat.you.id];
    const roll = mine && h('select', { 'aria-label': 'Roll the dice for this', onchange: (e) => { trying = e.target.value; drawControls(); } }, h('option', { value: '' }, 'No dice'),
      ...chat.game.stats.map((s) => h('option', { value: s, selected: s === trying }, `Try with ${s} (${mine.stats[s] < 0 ? '' : '+'}${mine.stats[s]})`)));
    status.replaceChildren(mine && h('button', { class: 'link', onclick: () => { desk = true; drawDesk(); side.querySelector('.game')?.scrollIntoView(); } }, `Health ${mine.hp} of ${mine.max}. ${mine.items.length ? `Carrying ${mine.items.map((i) => i.name + (i.qty > 1 ? ` x${i.qty}` : '')).join(', ')}` : 'Carrying nothing'}`),
      check && h('button', { class: 'btn main', onclick: () => { trying = check.stat; send(); } }, `Roll ${check.stat}, needs ${check.need}`));
    controls.replaceChildren(who, count, roll, mic, chat.you && h('button', { class: 'btn', onclick: () => run({ mode: 'suggest' }) }, 'Write my line'),
      h('button', { class: 'btn main push', onclick: send }, label()));
  }
  const label = () => (trying && chat.you ? `Roll ${trying}` : chat.you ? (input.value.trim() ? 'Send' : 'Let them act') : input.value.trim() ? 'Direct and play' : 'Play');
  input.addEventListener('input', () => { const b = controls.querySelector('.main'); if (b && !running) b.textContent = label(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover)').matches) { e.preventDefault(); send(); } });

  const stop = () => { playing = false; api('POST', `chats/${id}/stop`, {}).catch(() => ctl?.abort()); };

  async function send() {
    if (running || playing) return;
    const text = input.value.trim();
    mic.end();
    if (text || trying) {
      try { chat = await api('POST', `chats/${id}/messages`, { text, ...(trying && { roll: trying }) }); } catch (e) { return toast(e.message); }
      input.value = '';
      trying = '';
      scroll.scrollTop = scroll.scrollHeight;
    }
    if (chat.you) return run({ mode: 'reply', speaker });
    playing = true;
    for (let left = turns - 1; left >= 0 && playing && !gone; left--) {
      if (!await run({ mode: 'reply', speaker }, left)) break;
    }
    playing = false;
    if (!gone) drawControls();
  }

  // Resolves to true when the turn finished normally.
  async function run(body, left = 0) {
    if (running) return false;
    let ok = false;
    editing = null;
    const cast = chat.cast.find((c) => c.id === body.speaker) ?? (body.speaker === 'narrator' ? null : chat.cast[0]);
    running = { mode: body.mode, left, text: '', status: body.mode === 'suggest' ? 'Writing a line for you' : 'Waiting for the AI', who: cast?.name ?? 'Narrator' };
    const before = input.value;
    status.replaceChildren();
    ctl = new AbortController();
    draw();
    if (!left || body.mode !== 'reply') scroll.scrollTop = scroll.scrollHeight;
    try {
      const r = await events(`chats/${id}/${['picture', 'setup'].includes(body.mode) ? body.mode : 'generate'}`, body, (e) => {
        if (e.type === 'status') running.status = e.text;
        if (e.type === 'text') { running.text = e.text; if (body.mode === 'suggest') input.value = e.text; }
        drawLive();
      }, ctl.signal);
      if (body.mode === 'suggest') input.value = r.text || before;
      if (r.chat) chat = r.chat;
      ok = true;
    } catch (e) {
      if (gone) return;
      if (e.name !== 'AbortError') toast(e.message);
      if (body.mode === 'suggest') input.value = before;
      try { chat = await api('GET', `chats/${id}`); } catch { /* keep what is on screen */ }
    } finally {
      running = null;
      if (!gone) { draw(); drawDesk(); if (matchMedia('(hover:hover)').matches) input.focus({ preventScroll: true }); }
    }
    return ok;
  }

  const patch = async (p) => { try { chat = await api('PUT', `chats/${id}`, p); } catch (e) { toast(e.message); } };
  const saved = (key, label, hint, rows, from = chat[key]) => field(label, h('textarea', { rows, value: from ?? '', onchange: (e) => patch({ [key]: e.target.value }) }), hint);

  function gameDesk() {
    const g = chat.game;
    const redraw = () => { draw(false); drawDesk(); };
    const set = async (game) => { await patch({ game }); redraw(); };
    const item = async (body) => { try { chat = await api('POST', `chats/${id}/items`, body); } catch (e) { toast(e.message); } redraw(); };
    const people = [chat.you, ...chat.cast].filter((c) => c && g.people[c.id]);
    const sheet = (c) => {
      const p = g.people[c.id];
      const mine = c.id === chat.youId;
      const add = { name: '' };
      const addBox = h('input', { type: 'text', 'aria-label': `Add an item for ${c.name}`, placeholder: 'Add an item, like bullets x6', oninput: (e) => { add.name = e.target.value; } });
      const addIt = () => { const [, name, n] = add.name.trim().match(/^(.*?)(?:\s*x\s*(\d+))?$/i); if (name) item({ do: 'add', who: c.id, item: name, qty: Number(n) || 1 }); };
      return h('details', { class: 'sheet', open: mine || people.length < 3 }, h('summary', {}, c.name, h('span', { class: 'soft small' }, ` health ${p.hp} of ${p.max}`)),
        h('div', { class: 'row' }, h('button', { class: 'btn', 'aria-label': `${c.name} loses 1 health`, disabled: p.hp <= 0, onclick: () => item({ do: 'health', who: c.id, n: -1 }) }, '−'), h('meter', { min: 0, max: p.max, value: p.hp, 'aria-label': `${c.name}'s health` }),
          h('button', { class: 'btn', 'aria-label': `${c.name} recovers 1 health`, disabled: p.hp >= p.max, onclick: () => item({ do: 'health', who: c.id, n: 1 }) }, '+')),
        h('div', { class: 'stats' }, ...g.stats.map((s) => h('label', {}, s, h('input', { type: 'number', min: -5, max: 10, value: p.stats[s], onchange: (e) => set({ person: { id: c.id, stats: { [s]: e.target.value } } }) }))),
          h('label', {}, 'Full health', h('input', { type: 'number', min: 1, max: 999, value: p.max, onchange: (e) => set({ person: { id: c.id, max: e.target.value } }) }))),
        h('ul', { class: 'items' }, ...p.items.map((i) => h('li', {}, h('span', { class: 'name' }, i.name, i.qty > 1 && ` x${i.qty}`),
          mine && h('button', { class: 'link', 'aria-label': `Use ${i.name}`, onclick: () => { input.value = `${input.value.trimEnd()} *uses the ${i.name}* `.trimStart(); if (innerWidth <= 1080) desk = false; redraw(); input.focus(); } }, 'Use'),
          people.length > 1 && h('select', { 'aria-label': `Give ${i.name} to`, onchange: (e) => e.target.value && item({ do: 'give', who: c.id, to: e.target.value, item: i.name }) }, h('option', { value: '' }, 'Give to'), ...people.filter((x) => x.id !== c.id).map((x) => h('option', { value: x.id }, x.name))),
          h('button', { class: 'link', 'aria-label': `${mine ? 'Drop' : 'Remove'} ${i.name}`, onclick: () => item({ do: 'drop', who: c.id, item: i.name }) }, mine ? 'Drop' : 'Remove')))),
        h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); addIt(); } }, addBox, h('button', { class: 'btn' }, 'Add')));
    };
    return h('section', { class: 'game' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: g.on, onchange: (e) => set({ on: e.target.checked }) }),
        h('span', {}, 'Use dice, stats and items in this scene', h('span', { class: 'soft small', style: 'display:block' }, g.on ? 'The app rolls and keeps count. Ammunition, food and the like run out as the story uses them.' : 'Off in every scene until you turn it on.'))),
      g.on && h('div', {}, ...people.map(sheet), !people.length && h('p', { class: 'soft small' }, 'Bring a character in to give them stats and items.'),
        people.length > 0 && state.connections.length > 0 && h('button', { class: 'btn', style: 'margin-bottom:18px', onclick: async () => {
          if (Object.values(chat.game.people).some((p) => p.items.length) && !await ask('Set everyone up again?', 'The AI will choose new starting stats and belongings for everyone in this scene.', 'Set up again')) return;
          run({ mode: 'setup' });
        } }, 'Let the AI set these up'),
        h('div', { class: 'two' }, field('Dice difficulty', h('select', { onchange: (e) => set({ difficulty: Number(e.target.value) }) }, ...[[8, 'Easy'], [12, 'Normal'], [15, 'Hard'], ...([8, 12, 15].includes(g.difficulty) ? [] : [[g.difficulty, `${g.difficulty}`]])].map(([v, l]) => h('option', { value: v, selected: v === g.difficulty }, l)))),
          field('Stats', h('input', { type: 'text', value: g.stats.join(', '), onchange: (e) => set({ stats: e.target.value.split(',') }) })))));
  }

  function costDesk() {
    const u = chat.usage;
    if (!u.requests) return null;
    const total = u.unpriced === u.requests ? 'Price not known' : u.cost === 0 && !u.unpriced ? 'Free, it runs on your computer' : `${u.unpriced ? 'At least' : 'About'} ${money(u.cost)}`;
    return h('div', { class: 'field' }, h('span', { class: 'label' }, 'Cost so far'), h('p', {}, total, u.last > 0 && h('span', { class: 'soft small' }, `. The last request was ${money(u.last)}`)),
      h('p', { class: 'soft small' }, `${u.requests.toLocaleString()} ${u.requests === 1 ? 'request' : 'requests'}, ${u.input.toLocaleString()} tokens read and ${u.output.toLocaleString()} written${u.pictures ? `. Pictures drawn, not priced: ${u.pictures}` : ''}`));
  }

  function pictureDesk() {
    const p = chat.pictures;
    const set = async (pictures) => { await patch({ pictures }); draw(false); drawDesk(); };
    const numbers = [...new Set([5, 10, 25, 50, p.limit])].sort((a, b) => a - b);
    return h('div', {},
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: p.on, disabled: !p.on && !state.settings.images, onchange: (e) => set({ on: e.target.checked }) }),
        h('span', {}, 'Allow pictures in this scene', h('span', { class: 'soft small', style: 'display:block' }, chat.pictureBlock ?? (p.on ? `${p.used} of ${p.limit} used. Press Draw this under any turn.` : 'Off. Nothing is drawn unless you ask.')))),
      p.on && !chat.pictureBlock && h('div', { class: 'two' },
        field('Limit', h('select', { onchange: (e) => set({ limit: Number(e.target.value) }) }, ...numbers.map((n) => h('option', { value: n, selected: n === p.limit }, `${n} pictures`)))),
        field('Art style', h('input', { type: 'text', value: p.style, placeholder: 'Storybook', onchange: (e) => patch({ pictures: { style: e.target.value } }) }))),
      !state.settings.images && h('a', { class: 'small', href: '#/settings', style: 'display:block;margin:-6px 0 18px 29px' }, 'Connect an image service'));
  }

  function drawDesk() {
    root.classList.toggle('wide', !desk);
    side.hidden = !desk;
    toggle.setAttribute('aria-expanded', String(desk));
    if (!desk || side.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') return;
    const others = state.characters.filter((c) => c.id !== chat.youId && !chat.castIds.includes(c.id));
    const recast = async (castIds) => { await patch({ castIds }); draw(false); drawDesk(); };
    side.replaceChildren(
      h('div', { class: 'row end' }, h('h2', {}, 'Direction'), h('button', { class: 'link', onclick: () => { desk = false; drawDesk(); } }, 'Close')),
      h('ul', { class: 'castlist' },
        !chat.you && h('li', {}, h('span', { class: 'name soft' }, 'You are watching. The AI plays everyone.')),
        chat.you && h('li', {}, face(lit().at(-1)), h('span', { class: 'name' }, chat.you.name, h('span', { class: 'soft small', style: 'display:block' }, 'Played by you'))),
        ...lit().slice(0, chat.cast.length).map((c) => h('li', {}, face(c), h('span', { class: 'name' }, c.name), h('button', { class: 'link', 'aria-label': `${c.name} leaves the scene`, onclick: () => recast(chat.castIds.filter((x) => x !== c.id)) }, 'Exit')))),
      others.length > 0 && field('Bring someone in', h('select', { onchange: (e) => e.target.value && recast([...chat.castIds, e.target.value]) }, h('option', { value: '' }, 'Choose a character'), ...others.map((c) => h('option', { value: c.id }, c.name)))),
      field('You play', h('select', { onchange: async (e) => { await patch({ youId: e.target.value || null }); draw(false); drawDesk(); } }, h('option', { value: '', selected: !chat.you }, 'Nobody, I am watching'),
        ...[...chat.cast, ...(chat.you ? [chat.you] : []), ...others].map((c) => h('option', { value: c.id, selected: c.id === chat.youId }, c.name))), 'Step into a role or out of it at any time.'),
      gameDesk(),
      saved('note', 'How to write this scene', 'Applies from the next turn', 3),
      field('Length of each turn', h('select', { onchange: (e) => patch({ length: e.target.value }) }, ...[['short', 'Short'], ['medium', 'Medium'], ['long', 'Long']].map(([v, l]) => h('option', { value: v, selected: chat.length === v }, l)))),
      saved('facts', 'Never forget', 'Facts the AI always keeps in mind', 3),
      saved('memoryText', 'The story so far', 'Fills in by itself as the scene gets long. Correct anything that is wrong.', 4, chat.memory?.text),
      state.connections.length > 1 && field('AI for this scene', h('select', { onchange: (e) => patch({ connectionId: e.target.value || null }) }, h('option', { value: '' }, 'The one in Settings'), ...state.connections.map((c) => h('option', { value: c.id, selected: c.id === chat.connectionId }, `${c.name}${c.model ? ` (${c.model})` : ''}`)))),
      costDesk(),
      pictureDesk(),
      state.settings.adult.enabled && h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: chat.adult && !chat.adultBlock, disabled: !!chat.adultBlock, onchange: async (e) => { await patch({ adult: e.target.checked }); draw(false); drawDesk(); } }),
        h('span', {}, 'Allow explicit content in this scene', h('span', { class: 'soft small', style: 'display:block' }, chat.adultBlock ?? 'Uses your connection for adult scenes'))),
      field('Scene title', h('input', { type: 'text', value: chat.title, onchange: async (e) => { await patch({ title: e.target.value.trim() || chat.title }); title.textContent = chat.title; } })),
      h('button', { class: 'btn', onclick: () => showCode('chats', id).catch((e) => toast(e.message)) }, 'Get a code for this scene'));
  }

  draw();
  drawDesk();
  root.addEventListener('shown', () => { scroll.scrollTop = scroll.scrollHeight; if (matchMedia('(hover:hover)').matches) input.focus({ preventScroll: true }); });
  return { node: root, leave: () => { gone = true; mic.end(); speechSynthesis?.cancel(); ctl?.abort(); } };
}
