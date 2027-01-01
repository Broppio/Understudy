import { h, api, events, state, toast, go, ask, face, gel, light, field, textArea, needAI } from './ui.js';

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

  const script = h('div', { class: 'script' });
  const scroll = h('div', { class: 'scroll' }, script);
  const input = h('textarea', { 'aria-label': 'Your turn', rows: 1 });
  const side = h('aside', { class: 'desk', 'aria-label': 'Direction' });
  const controls = h('div', { class: 'row' });
  const title = h('h1', {});
  const toggle = h('button', { class: 'btn', onclick: () => { desk = !desk; drawDesk(); } }, 'Direction');
  const root = h('div', { class: 'chat' },
    h('div', { class: 'stage' }, h('div', { class: 'top' }, h('a', { class: 'btn', href: '#/scenes' }, 'Scenes'), title, toggle), scroll,
      h('div', { class: 'compose' }, h('div', {}, !state.connections.length && needAI(), input, controls))), side);

  const lit = () => light([...chat.cast, chat.you]);
  const find = (name) => lit().find((c) => c?.name.toLowerCase() === name.toLowerCase());
  const part = ({ who, text }) => {
    if (who.toLowerCase() === 'narrator') return h('div', { class: 'part narr' }, h('div', { class: 'lines' }, ...paragraphs(text)));
    const c = find(who);
    const color = `--c:${c ? gel(c) : 'var(--soft)'}`;
    return h('div', { class: 'part', style: color }, h('div', { class: 'who', style: color }, c && face(c), who), h('div', { class: 'lines' }, ...paragraphs(text)));
  };

  const act = async (fn) => { try { chat = await fn(); draw(); } catch (e) { toast(e.message); } };
  const tool = (label, onclick, extra = {}) => h('button', { class: 'link', onclick, ...extra }, label);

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
    el.append(...split(shown, m.speakerName).map(part));
    if (running) return el;
    const n = m.variants.length;
    el.append(h('div', { class: 'tools' },
      last && m.role === 'ai' && n > 1 && h('span', { class: 'swipe' },
        tool('Previous', () => act(() => api('PATCH', `chats/${id}/messages/${m.id}`, { active: m.active - 1 })), { disabled: m.active === 0 }), `${m.active + 1} of ${n}`,
        tool('Next', () => act(() => api('PATCH', `chats/${id}/messages/${m.id}`, { active: m.active + 1 })), { disabled: m.active === n - 1 })),
      last && m.role === 'ai' && chat.messages.length > 1 && tool('Try again', () => run({ mode: 'regenerate' })),
      last && m.role === 'ai' && tool('Keep going', () => run({ mode: 'continue' })),
      tool('Edit', () => { editing = m.id; draw(false); }),
      tool('Read aloud', () => speak(shown)),
      tool('Branch here', () => act(async () => { const c = await api('POST', `chats/${id}/branch`, { messageId: m.id }); toast('Branched. The original is still in your scenes'); go(`chat/${c.id}`); return chat; })),
      tool(last ? 'Delete' : 'Rewind to before this', async () => {
        if (!last && !await ask('Rewind the scene?', `This turn and the ${chat.messages.length - 1 - i} after it will be deleted. To keep them, use Branch first.`, 'Rewind')) return;
        act(() => api('DELETE', `chats/${id}/messages/${m.id}?after=1`));
      })));
    return el;
  }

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
    } else if (!kids.length) kids.push(h('p', { class: 'soft' }, 'The stage is empty. Say something, or let the AI open the scene.'));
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
      while (script.children.length > (running.mode === 'reply' ? n : n - 1)) script.lastChild.remove();
      if (running.mode !== 'reply') script.append(turn(chat.messages[n - 1], n - 1));
      else if (running.text) script.append(h('div', { class: 'turn' }, ...split(running.text, running.who).map(part)));
      if (!running.text) script.append(h('p', { class: 'status' }, running.status));
      if (near) scroll.scrollTop = scroll.scrollHeight;
    });
  }

  function drawControls() {
    input.placeholder = `What does ${chat.you.name} say or do? Put *actions* in asterisks.`;
    if (running) return controls.replaceChildren(h('span', { class: 'soft small' }, running.mode === 'suggest' ? 'Writing a line for you' : 'The AI is writing'), h('button', { class: 'btn push', onclick: stop }, 'Stop'));
    const who = h('select', { 'aria-label': 'Who answers', onchange: (e) => { speaker = e.target.value; } },
      ...[['auto', chat.cast.length > 1 ? 'Anyone answers' : 'Answers naturally'], ...(chat.cast.length > 1 ? chat.cast.map((c) => [c.id, `${c.name} answers`]) : []), ['narrator', 'Narrator answers']]
        .map(([v, l]) => h('option', { value: v, selected: v === speaker }, l)));
    controls.replaceChildren(who, h('button', { class: 'btn', onclick: () => run({ mode: 'suggest' }) }, 'Write my line'),
      h('button', { class: 'btn main push', onclick: send }, input.value.trim() ? 'Send' : 'Let them act'));
  }
  input.addEventListener('input', () => { const b = controls.querySelector('.main'); if (b) b.textContent = input.value.trim() ? 'Send' : 'Let them act'; });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover)').matches) { e.preventDefault(); if (!running) send(); } });

  const stop = () => { api('POST', `chats/${id}/stop`, {}).catch(() => ctl?.abort()); };

  async function send() {
    const text = input.value.trim();
    if (text) {
      try { chat = await api('POST', `chats/${id}/messages`, { text }); } catch (e) { return toast(e.message); }
      input.value = '';
      scroll.scrollTop = scroll.scrollHeight;
    }
    run({ mode: 'reply', speaker });
  }

  async function run(body) {
    if (running) return;
    editing = null;
    const cast = chat.cast.find((c) => c.id === body.speaker) ?? (body.speaker === 'narrator' ? null : chat.cast[0]);
    running = { mode: body.mode, text: '', status: body.mode === 'suggest' ? 'Writing a line for you' : 'Waiting for the AI', who: cast?.name ?? 'Narrator' };
    const before = input.value;
    ctl = new AbortController();
    draw();
    scroll.scrollTop = scroll.scrollHeight;
    try {
      const r = await events(`chats/${id}/generate`, body, (e) => {
        if (e.type === 'status') running.status = e.text;
        if (e.type === 'text') { running.text = e.text; if (body.mode === 'suggest') input.value = e.text; }
        drawLive();
      }, ctl.signal);
      if (body.mode === 'suggest') input.value = r.text || before;
      if (r.chat) chat = r.chat;
    } catch (e) {
      if (gone) return;
      if (e.name !== 'AbortError') toast(e.message);
      if (body.mode === 'suggest') input.value = before;
      try { chat = await api('GET', `chats/${id}`); } catch { /* keep what is on screen */ }
    } finally {
      running = null;
      if (!gone) { draw(); drawDesk(); if (matchMedia('(hover:hover)').matches) input.focus({ preventScroll: true }); }
    }
  }

  const patch = async (p) => { try { chat = await api('PUT', `chats/${id}`, p); } catch (e) { toast(e.message); } };
  const saved = (key, label, hint, rows, from = chat[key]) => field(label, h('textarea', { rows, value: from ?? '', onchange: (e) => patch({ [key]: e.target.value }) }), hint);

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
        h('li', {}, face(lit().at(-1)), h('span', { class: 'name' }, chat.you.name, h('span', { class: 'soft small', style: 'display:block' }, 'Played by you'))),
        ...lit().slice(0, -1).map((c) => h('li', {}, face(c), h('span', { class: 'name' }, c.name), h('button', { class: 'link', 'aria-label': `${c.name} leaves the scene`, onclick: () => recast(chat.castIds.filter((x) => x !== c.id)) }, 'Exit')))),
      others.length > 0 && field('Bring someone in', h('select', { onchange: (e) => e.target.value && recast([...chat.castIds, e.target.value]) }, h('option', { value: '' }, 'Choose a character'), ...others.map((c) => h('option', { value: c.id }, c.name)))),
      saved('note', 'How to write this scene', 'Applies from the next turn', 3),
      field('Length of each turn', h('select', { onchange: (e) => patch({ length: e.target.value }) }, ...[['short', 'Short'], ['medium', 'Medium'], ['long', 'Long']].map(([v, l]) => h('option', { value: v, selected: chat.length === v }, l)))),
      saved('facts', 'Never forget', 'Facts the AI always keeps in mind', 3),
      saved('memoryText', 'The story so far', 'Fills in by itself as the scene gets long. Correct anything that is wrong.', 4, chat.memory?.text),
      state.connections.length > 1 && field('AI for this scene', h('select', { onchange: (e) => patch({ connectionId: e.target.value || null }) }, h('option', { value: '' }, 'The one in Settings'), ...state.connections.map((c) => h('option', { value: c.id, selected: c.id === chat.connectionId }, `${c.name}${c.model ? ` (${c.model})` : ''}`)))),
      state.settings.adult.enabled && h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: chat.adult && !chat.adultBlock, disabled: !!chat.adultBlock, onchange: async (e) => { await patch({ adult: e.target.checked }); drawDesk(); } }),
        h('span', {}, 'Allow explicit content in this scene', h('span', { class: 'soft small', style: 'display:block' }, chat.adultBlock ?? 'Uses your connection for adult scenes'))),
      field('Scene title', h('input', { type: 'text', value: chat.title, onchange: async (e) => { await patch({ title: e.target.value.trim() || chat.title }); title.textContent = chat.title; } })));
  }

  draw();
  drawDesk();
  root.addEventListener('shown', () => { scroll.scrollTop = scroll.scrollHeight; if (matchMedia('(hover:hover)').matches) input.focus({ preventScroll: true }); });
  return { node: root, leave: () => { gone = true; speechSynthesis?.cancel(); ctl?.abort(); } };
}
