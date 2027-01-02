import { page as chatPage } from './chat.js';
import { micButton } from './mic.js';
import { h, api, events, state, refresh, toast, go, ask, face, field, textArea, textInput, check, download, needAI, standalone, setPair, NotPaired, showCode, enterCode, money } from './ui.js';

const main = document.getElementById('main');
const nav = document.getElementById('nav');

// ---------- Navigation ----------

const NAV = [['scenes', 'Scenes'], ['characters', 'Characters'], ['worlds', 'Worlds'], ['scenarios', 'Scenarios'], ['settings', 'Settings']];

function drawNav(at) {
  const conn = state.connections.find((c) => c.id === state.settings.connectionId);
  nav.replaceChildren(
    h('a', { class: 'brand', href: '#/scenes' }, 'Understudy'),
    ...NAV.map(([k, label]) => h('a', { class: 'item', href: `#/${k}`, 'aria-current': at === k ? 'page' : null }, label)),
    h('div', { class: 'gap' }),
    h('div', { class: 'conn' }, conn ? `Using ${conn.name}${conn.model ? `: ${conn.model}` : ', no model chosen'}` : 'No AI connected'),
  );
}

let leave = null;
async function route() {
  if (leave) { leave(); leave = null; }
  const [, name = 'scenes', id, extra, more] = decodeURIComponent(location.hash || '#/scenes').split('/');
  await refresh();
  document.documentElement.dataset.theme = state.settings.theme;
  const pages = { scenes, characters: list('characters'), worlds: list('worlds'), scenarios: list('scenarios'), settings, new: newScene, create: createPage, chat: null };
  drawNav({ chat: 'scenes', new: 'scenes', create: `${id}s` }[name] ?? name);
  document.body.classList.toggle('in-chat', name === 'chat');
  let node;
  if (name === 'chat') {
    try { const c = await chatPage(id); node = c.node; leave = c.leave; } catch (e) { toast(e.message); return go('scenes'); }
  } else if (['characters', 'worlds', 'scenarios'].includes(name) && id) {
    const item = id === 'new' ? {} : state[name].find((x) => x.id === id);
    if (!item) return go(name);
    node = editor(name, item);
  } else node = (pages[name] ?? scenes)(id, extra, more);
  main.replaceChildren(node);
  main.scrollTo(0, 0);
  node.dispatchEvent(new Event('shown'));
}
addEventListener('hashchange', () => route().catch(failed));

function failed(e) { if (e instanceof NotPaired) pairing(); else toast(e.message); }

// Shown on a phone that has not been paired with the computer yet.
function pairing() {
  const v = { code: '' };
  const page = pageOf('Pair this phone', 'On your computer, open Understudy, go to Settings, and find the code under Use on your phone.',
    field('Code', textInput(v, 'code', { autocapitalize: 'none', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' })),
    h('button', { class: 'btn main', onclick: async () => { setPair(v.code.trim().toLowerCase()); try { await route(); } catch (e) { toast(e instanceof NotPaired ? 'That code did not match' : e.message); } } }, 'Pair this phone'));
  page.classList.add('narrow');
  nav.replaceChildren();
  main.replaceChildren(page);
}

const pageOf = (title, sub, ...rest) => h('div', { class: 'page' }, h('header', {}, h('h1', {}, title), sub && h('p', {}, sub)), ...rest);

// ---------- Home ----------

const ago = (t) => {
  const d = (Date.now() - t) / 60000;
  if (d < 1) return 'just now';
  if (d < 60) return `${Math.floor(d)} min ago`;
  if (d < 1440) return `${Math.floor(d / 60)} h ago`;
  return new Date(t).toLocaleDateString();
};

function scenes() {
  const box = h('textarea', { 'aria-label': 'Describe a scene or a character', placeholder: 'A detective and a retired vampire share a night train. Or: I am a new student at a school from a book I love.' });
  const begin = (kind) => {
    if (!box.value.trim()) return box.focus();
    sessionStorage.setItem('request', box.value.trim());
    go(`create/${kind}`);
  };
  return h('div', { class: 'page' },
    h('header', {}, h('h1', {}, 'Who is in the scene tonight?')),
    !state.connections.length && h('div', { class: 'notice' }, standalone ? 'Connect an AI to begin. You need an API key from a service such as Anthropic or OpenRouter. ' : 'Connect an AI to begin. It can run on this computer or through an API key. ', h('a', { href: '#/settings' }, 'Open Settings')),
    backupReminder(),
    h('div', { class: 'prompt' }, box, h('div', { class: 'row' },
      h('button', { class: 'btn main', onclick: () => begin('scene') }, 'Build the whole scene'),
      h('button', { class: 'btn', onclick: () => begin('character') }, 'Create a character'),
      h('a', { class: 'btn', href: '#/new' }, 'Use what I have'),
      h('button', { class: 'btn', onclick: async () => { try { go(`chat/${(await api('POST', 'chats', {})).id}`); } catch (e) { toast(e.message); } } }, 'Empty stage'),
      codeButton(), micButton(box))),
    h('section', {}, h('h2', {}, state.chats.length ? 'Your scenes' : 'Try one of these'),
      state.chats.length
        ? h('ul', { class: 'scenes' }, ...state.chats.map((c) => h('li', {},
          h('a', { href: `#/chat/${c.id}` },
            h('div', { class: 'faces' }, ...c.cast.slice(0, 3).map((id, i) => face(state.characters.find((x) => x.id === id) ?? { id, name: c.names[i] }))),
            h('div', { style: 'min-width:0' }, h('h3', {}, c.title), h('p', {}, c.last || 'Nothing said yet'),
              h('p', { class: 'small' }, `${c.you ? `You are ${c.you}` : 'You are watching'}. ${c.count} ${c.count === 1 ? 'turn' : 'turns'}, ${ago(c.updatedAt)}`))),
          h('button', { class: 'link', 'aria-label': `Get a code for ${c.title}`, onclick: () => getCode('chats', c.id) }, 'Get code'),
          h('button', { class: 'link', 'aria-label': `Delete ${c.title}`, onclick: async () => {
            if (await ask(`Delete "${c.title}"?`, 'The whole scene and its memory will be gone.', 'Delete scene')) { await api('DELETE', `chats/${c.id}`); route(); }
          } }, 'Delete'))))
        : scenarioEntries()));
}

// An iPhone keeps everything inside the app, so a copy outside it matters.
function backupReminder() {
  if (!standalone || !(state.chats.length || state.characters.some((c) => !c.id.startsWith('starter-')))) return null;
  const last = state.settings.exportedAt;
  if (Date.now() - (last ?? 0) < 7 * 864e5 || Number(localStorage.getItem('backup-later')) > Date.now()) return null;
  const box = h('div', { class: 'notice' }, h('p', {}, last ? `You last saved a copy outside this app ${Math.floor((Date.now() - last) / 864e5)} days ago.` : 'You have not saved a copy outside this app yet. If the app is deleted, everything in it goes too.'),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn main', onclick: () => download('export', 'understudy-backup.json').then(() => box.remove()).catch((e) => toast(e.message)) }, 'Save a backup'),
      h('button', { class: 'btn', onclick: () => { localStorage.setItem('backup-later', Date.now() + 2 * 864e5); box.remove(); } }, 'Later')));
  return box;
}

const codeButton = () => h('button', { class: 'btn', onclick: enterCode }, 'Use a code');
const getCode = (coll, id) => showCode(coll, id).catch((e) => toast(e.message));

const scenarioEntries = () => h('div', { class: 'entries' }, ...state.scenarios.map((s) => h('a', { class: 'entry', href: `#/scenarios/${s.id}` }, h('h2', {}, s.name), h('p', {}, s.tagline))));

// ---------- Libraries ----------

const ONE = { characters: 'character', worlds: 'world', scenarios: 'scenario' };
const ABOUT = {
  characters: 'Anyone here can be played by the AI or by you.',
  worlds: 'Places with their own rules, people and history. Details surface in a scene when somebody mentions them.',
  scenarios: 'A cast, a place and a situation, ready to start.',
};

const list = (coll) => () => {
  const one = ONE[coll];
  const items = [...state[coll]].sort((a, b) => b.updatedAt - a.updatedAt);
  const grid = h('div', { class: coll === 'characters' ? 'shots' : 'entries' });
  const draw = (q = '') => {
    const hit = items.filter((x) => [x.name, x.tagline, x.source, ...(x.tags ?? [])].join(' ').toLowerCase().includes(q.toLowerCase()));
    grid.replaceChildren(...(hit.length ? hit.map((x) => coll === 'characters'
      ? h('a', { href: `#/characters/${x.id}` }, face(x, 'l'), h('h3', {}, x.name), h('p', {}, x.tagline || x.source))
      : h('a', { class: 'entry', href: `#/${coll}/${x.id}` }, h('h2', {}, x.name), h('p', {}, x.tagline || x.overview || x.setup)))
      : [h('p', { class: 'soft' }, q ? 'Nothing matches that search.' : `No ${coll} yet. Create one above.`)]));
  };
  draw();
  return pageOf(one[0].toUpperCase() + coll.slice(1), ABOUT[coll],
    h('div', { class: 'row', style: 'margin-bottom:28px' },
      h('a', { class: 'btn main', href: `#/create/${one}` }, `Create a ${one} with AI`),
      h('a', { class: 'btn', href: `#/${coll}/new` }, 'Write it myself'),
      coll !== 'scenarios' && importButton(),
      codeButton(),
      items.length > 6 && h('input', { type: 'text', style: 'width:220px', placeholder: `Search ${coll}`, 'aria-label': `Search ${coll}`, oninput: (e) => draw(e.target.value) })),
    grid);
};

function importButton(label = 'Import a file') {
  const input = h('input', { type: 'file', accept: '.json,.png', multiple: true, hidden: true, onchange: async () => {
    const total = {};
    for (const f of input.files) {
      try {
        const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1] ?? ''); r.onerror = no; r.readAsDataURL(f); });
        const r = await api('POST', 'import', { filename: f.name, data });
        for (const [k, v] of Object.entries(r.added)) if (v) total[k] = (total[k] ?? 0) + v;
      } catch (e) { toast(`${f.name}: ${e.message}`); return; }
    }
    input.value = '';
    await route();
    const s = Object.entries(total).map(([k, v]) => `${v} ${v === 1 ? k.slice(0, -1) : k === 'chats' ? 'scenes' : k}`).join(', ');
    toast(s ? `Imported ${s}` : 'Everything in that file was already here');
  } });
  return h('span', {}, input, h('button', { class: 'btn', onclick: () => input.click() }, label));
}

// ---------- Create with AI ----------

const drafts = new Map(); // a generated draft waits here until it is saved

const SIDES = [[false, 'I will play someone'], [true, 'I will watch and direct']];
const sides = (v, redraw) => h('div', { class: 'field', role: 'group', 'aria-label': 'Your part' }, h('span', { class: 'label' }, 'Your part'), h('div', { class: 'row' }, ...SIDES.map(([watch, label]) => h('button', { type: 'button', class: 'btn', 'aria-pressed': String(v.watch === watch), onclick: () => {
  if (watch && !v.watch && v.youId && !v.castIds.includes(v.youId)) v.castIds = [...v.castIds, v.youId]; // the AI takes over your role
  if (watch) v.youId = null;
  v.watch = watch;
  redraw();
} }, label))));
const gameCheck = (v) => check('Use dice, stats and items in this scene', v, 'game', 'The app rolls the dice and keeps track of health and belongings. You can change this during the scene.');
const pictureCheck = (v) => check('Allow pictures in this scene', v, 'pictures', state.settings.images ? 'Up to 10, and only when you ask for one. You can change this during the scene.' : 'Needs an image service, which you can connect in Settings.');

function pickers(values, { you = true, cast = true } = {}) {
  const world = h('select', { onchange: (e) => { values.worldId = e.target.value || null; } },
    h('option', { value: '' }, 'None, or let the AI decide'), ...state.worlds.map((w) => h('option', { value: w.id, selected: values.worldId === w.id }, w.name)));
  const who = h('div');
  const draw = () => {
    const you_ = you && !values.watch;
    const people = [...state.characters].sort((a, b) => a.name.localeCompare(b.name));
    who.replaceChildren(
      cast && h('div', { class: 'field', role: 'group', 'aria-label': 'Played by the AI' }, h('span', { class: 'label' }, 'Played by the AI'),
        h('div', { class: 'picks' }, ...people.filter((c) => c.id !== values.youId).map((c) => h('button', { type: 'button', class: 'pick', 'aria-pressed': String(values.castIds.includes(c.id)), onclick: () => {
          values.castIds = values.castIds.includes(c.id) ? values.castIds.filter((x) => x !== c.id) : [...values.castIds, c.id];
          draw();
        } }, face(c), c.name))), h('p', { class: 'soft small' }, people.length ? 'Optional. With nobody chosen, the AI brings people in as the story needs them.' : 'You have no characters yet. The AI can bring people in as the story needs them.')),
      you_ && h('div', { class: 'field', role: 'group', 'aria-label': 'Played by you' }, h('span', { class: 'label' }, 'Played by you'),
        h('div', { class: 'picks' }, ...people.map((c) => h('button', { type: 'button', class: 'pick', 'aria-pressed': String(values.youId === c.id), onclick: () => {
          values.youId = values.youId === c.id ? null : c.id;
          values.castIds = values.castIds.filter((x) => x !== c.id);
          draw();
        } }, face(c), c.name))), h('p', { class: 'soft small' }, 'Optional. With nobody chosen, you direct the scene, and can step into a role later.')));
  };
  draw();
  return [field('World', world), who];
}

const CREATE = {
  scene: ['Build a scene', 'The AI writes the world, the cast, your character and the opening, then starts the scene.', 'Describe the scene', 'Name the story or setting, who you want to meet, who you want to be, and what is going on.'],
  character: ['Create a character', 'Someone original, or someone from a book, film, show, game or history.', 'Who are they?', 'For example: Sherlock Holmes in the first year at Baker Street. Or: a burnt-out dragon who runs a tax office.'],
  world: ['Create a world', 'Somewhere original, or a place from a story you know.', 'What is this place?', 'For example: a desert where memories are traded as currency. Or: the city from a game, before the events of the story.'],
  scenario: ['Create a scenario', 'Choose who and where, then say what should be happening.', 'What is the situation?', 'For example: we are snowed in at an inn, and one of us has stolen something.'],
};

function createPage(kind) {
  if (!CREATE[kind]) return scenes();
  const [title, sub, label, hint] = CREATE[kind];
  const v = { watch: false, pictures: false, request: sessionStorage.getItem('request') ?? '', source: '', wiki: '', notes: '', lookup: kind !== 'scenario', castIds: [], youId: null, worldId: null };
  sessionStorage.removeItem('request');
  const status = h('div');
  const parts = h('div');
  const drawParts = () => parts.replaceChildren(sides(v, drawParts), gameCheck(v), pictureCheck(v));
  drawParts();
  const button = h('button', { class: 'btn main' }, kind === 'scene' ? 'Build the scene' : `Create the ${kind}`);
  const stop = h('button', { class: 'btn', hidden: true }, 'Stop');
  let ctl;
  stop.onclick = () => ctl?.abort();
  const node = pageOf(title, sub,
    !state.connections.length && needAI(),
    field(label, textArea(v, 'request', { placeholder: hint, rows: 4 })),
    kind !== 'scenario' && h('div', { class: 'two' },
      field('From which story?', textInput(v, 'source', { placeholder: 'Title, version or season' }), 'Leave empty for something original.'),
      field('Fandom wiki', textInput(v, 'wiki', { placeholder: 'For example: starwars' }), 'The first part of the wiki address, if it has one.')),
    kind !== 'scenario' && check('Look up facts on Wikipedia and the Fandom wiki first', v, 'lookup', 'Makes characters and places from existing stories more accurate. Only the name and story title are sent.'),
    (kind === 'scene' || kind === 'scenario') && (kind === 'scenario'
      ? h('div', {}, ...pickers(v))
      : h('details', { class: 'field' }, h('summary', {}, 'Use characters or a world I already have'), h('div', { style: 'margin-top:14px' }, ...pickers(v)))),
    kind === 'scene' && parts,
    field('Notes the AI must follow', textArea(v, 'notes', { rows: 2, placeholder: 'Facts, corrections or limits. These beat everything else.' })),
    status, h('div', { class: 'row' }, button, stop));
  node.classList.add('narrow');
  button.onclick = async () => {
    if (!v.request.trim()) return toast('Describe what you want first');
    ctl = new AbortController();
    button.disabled = true; stop.hidden = false;
    const line = h('p', { class: 'status', style: 'padding:0;margin-bottom:16px' }, 'Starting');
    status.replaceChildren(line);
    try {
      const lookup = v.lookup && (!!v.source.trim() || !!v.wiki.trim() || kind === 'scene');
      const r = await events('create', { ...v, kind, lookup, name: kind === 'scene' ? undefined : v.request.split(/[.,\n]/)[0].slice(0, 80) }, (e) => {
        line.textContent = e.chars ? `${e.text}, ${Math.max(1, Math.round(e.chars / 5.5))} words so far` : e.text;
      }, ctl.signal);
      if (!node.isConnected) return;
      if (r.problems?.length) toast(`Lookup: ${r.problems.join('. ')}. The AI used its own knowledge there.`);
      if (kind === 'scene') return go(`chat/${r.chat.id}`);
      drafts.set(`${kind}s`, r.draft);
      go(`${kind}s/new`);
    } catch (e) {
      status.replaceChildren(h('div', { class: 'notice bad', role: 'alert' }, ctl.signal.aborted ? 'Stopped. Nothing was saved.' : e.message));
    } finally { button.disabled = false; stop.hidden = true; }
  };
  node.addEventListener('shown', () => node.querySelector('textarea').focus());
  return node;
}

// ---------- Editors ----------

const FORM = {
  characters: [['personality', 'Personality', 'What drives them, and how they treat people'], ['voice', 'How they speak', 'Rhythm, vocabulary, habits. This does the most to make them recognisable'],
    ['appearance', 'Appearance'], ['backstory', 'Backstory'], ['abilities', 'Abilities and knowledge', 'Include what they do not know'], ['relationships', 'Relationships'],
    ['goals', 'What they want'], ['limits', 'Never does', 'Things that would be out of character'], ['greeting', 'Opening line', 'How they begin when you meet. {{user}} becomes your character’s name'], ['examples', 'Sample lines', 'One per line']],
  worlds: [['overview', 'Overview'], ['rules', 'How it works', 'Magic, technology, power, money, law'], ['tone', 'Tone']],
  scenarios: [['setup', 'The situation'], ['goal', 'What your character is after'], ['opening', 'Opening', 'Put a name in [[double brackets]] before each part. {{user}} becomes your character’s name'], ['tone', 'Tone']],
};

function editor(coll, saved) {
  const one = ONE[coll];
  const draft = !saved.id && drafts.get(coll);
  let v = { castIds: [], lore: [], tags: [], ageGroup: 'unknown', ...structuredClone(saved), ...(draft ? structuredClone(draft) : {}) };
  const body = h('div');
  const change = { text: '' };

  const draw = () => {
    body.replaceChildren(...[
      v.unsure?.length && h('div', { class: 'notice' }, 'The AI was not sure about these. Check them before you rely on them.', h('ul', {}, ...v.unsure.map((u) => h('li', {}, u))),
        h('button', { class: 'link', onclick: () => { v.unsure = []; draw(); } }, 'Mark as checked')),
      coll === 'characters' ? h('div', { class: 'head' }, portrait(), h('div', {}, field('Name', textInput(v, 'name')), field('In a few words', textInput(v, 'tagline')))) : h('div', {}, field('Name', textInput(v, 'name')), field('In a few words', textInput(v, 'tagline'))),
      coll !== 'scenarios' && field('From', textInput(v, 'source', { placeholder: 'Story title and version, or Original' })),
      coll === 'characters' && h('div', { class: 'two' }, field('Age', textInput(v, 'age')),
        field('Adult or minor', h('select', { onchange: (e) => { v.ageGroup = e.target.value; } }, ...[['unknown', 'Not set'], ['adult', 'Adult, 18 or over'], ['minor', 'Under 18']].map(([k, l]) => h('option', { value: k, selected: v.ageGroup === k }, l))))),
      coll === 'characters' && check('This is a real person', v, 'realPerson'),
      coll === 'scenarios' && h('div', {}, ...pickers(v)),
      ...FORM[coll].map(([k, label, hint]) => field(label, textArea(v, k, { rows: 3 }), hint)),
      coll === 'scenarios' && secretField(),
      coll === 'characters' && field('Tags', h('input', { type: 'text', value: (v.tags ?? []).join(', '), oninput: (e) => { v.tags = e.target.value.split(',').map((t) => t.trim()).filter(Boolean); } }), 'Separate with commas'),
      coll === 'characters' && tunedLines(),
      coll === 'worlds' && loreFields(),
      v.references?.length && h('p', { class: 'soft small' }, 'Based on ', ...v.references.flatMap((r, i) => [i ? ', ' : '', h('a', { href: /^https:\/\//.test(r.url) ? r.url : '#', target: '_blank', rel: 'noreferrer' }, `${r.title} (${r.site})`)])),
      refine(),
    ].filter(Boolean));
  };

  function portrait() {
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async () => {
      try { v.portrait = await shrink(input.files[0]); draw(); } catch { toast('That picture could not be read'); }
    } });
    return h('div', {}, face({ ...v, id: v.id ?? v.name }, 'l'), input, h('div', { class: 'row', style: 'gap:2px 12px;margin-top:6px' }, h('button', { class: 'link', onclick: () => input.click() }, v.portrait ? 'Change picture' : 'Add picture'),
      v.portrait && h('button', { class: 'link', onclick: () => { v.portrait = ''; draw(); } }, 'Remove')));
  }

  function tunedLines() {
    const t = v.tuning;
    if (!t) return null;
    const row = (text, key, x, better) => h('li', {}, h('span', {}, text, better && h('span', { class: 'soft small', style: 'display:block' }, `They would say: ${better}`)),
      h('button', { class: 'link', 'aria-label': `Forget "${text}"`, onclick: () => { v.tuning = { ...t, [key]: t[key].filter((y) => y !== x) }; draw(); } }, 'Forget'));
    return h('section', { class: 'tuned' }, h('h2', {}, 'How you have tuned their voice'),
      t.good.length > 0 && h('div', {}, h('p', { class: 'label' }, 'Sounds right'), h('ul', {}, ...t.good.map((x) => row(x, 'good', x)))),
      t.bad.length > 0 && h('div', {}, h('p', { class: 'label' }, 'Sounds off'), h('ul', {}, ...t.bad.map((x) => row(x.text, 'bad', x, x.better)))));
  }

  function secretField() {
    const area = textArea(v, 'secret', { rows: 3, class: v.secret ? 'hidden-text' : '' });
    const show = v.secret && h('button', { class: 'link', onclick: () => { area.classList.remove('hidden-text'); show.remove(); } }, 'Show the secret');
    return h('div', {}, field('Secret', area, 'Something the AI knows and you find out by playing'), show);
  }

  function loreFields() {
    return h('section', {}, h('h2', {}, 'Places, people and history'),
      ...v.lore.map((l, i) => h('div', { class: 'lore' },
        h('div', { class: 'two' }, field('Title', textInput(l, 'title')),
          field('Comes up when someone mentions', h('input', { type: 'text', value: (l.keys ?? []).join(', '), oninput: (e) => { l.keys = e.target.value.split(',').map((t) => t.trim()).filter(Boolean); } }))),
        field('Details', textArea(l, 'text', { rows: 2 })),
        h('div', { class: 'row end' }, check('Always keep in mind', l, 'always'), h('button', { class: 'link', onclick: () => { v.lore.splice(i, 1); draw(); } }, 'Remove entry')))),
      h('button', { class: 'btn', onclick: () => { v.lore.push({ title: '', keys: [], text: '', always: false }); draw(); } }, 'Add an entry'));
  }

  function refine() {
    const btn = h('button', { class: 'btn' }, 'Apply the change');
    const out = h('span', { class: 'soft small' });
    btn.onclick = async () => {
      if (!change.text.trim()) return;
      btn.disabled = true;
      try {
        const r = await events('create', { kind: one, request: change.text, current: v, worldId: v.worldId, castIds: coll === 'scenarios' ? v.castIds : [], youId: v.youId }, (e) => { out.textContent = e.text; });
        if (!body.isConnected) return;
        const keep = { portrait: v.portrait, worldId: v.worldId, castIds: v.castIds, youId: v.youId, references: v.references, tuning: v.tuning };
        v = { ...v, ...r.draft, ...keep };
        change.text = '';
        draw();
        toast('Changed. Save to keep it');
      } catch (e) { out.textContent = e.message; btn.disabled = false; }
    };
    return h('section', {}, h('h2', {}, 'Change it with AI'), field('What should be different?', textArea(change, 'text', { rows: 2, placeholder: 'For example: make the humour drier, and add a rival.' })), h('div', { class: 'row' }, btn, out));
  }

  const save = async () => {
    const r = await api(v.id ? 'PUT' : 'POST', v.id ? `${coll}/${v.id}` : coll, v);
    drafts.delete(coll);
    v.id = r.id;
    return r;
  };
  const guard = (fn) => async () => { try { await fn(); } catch (e) { toast(e.message); } };
  draw();
  const page = pageOf(saved.id ? saved.name : draft ? `Your new ${one}` : `New ${one}`, null, body,
    h('div', { class: 'bar' },
      h('button', { class: 'btn main', onclick: guard(async () => { await save(); toast('Saved'); go(coll); }) }, 'Save'),
      h('button', { class: 'btn', onclick: guard(async () => {
        const r = await save();
        if (coll === 'scenarios' && r.youId) { const c = await api('POST', 'chats', { scenarioId: r.id }); return go(`chat/${c.id}`); }
        go(`new/${coll}/${r.id}`);
      }) }, 'Save and start a scene'),
      coll === 'scenarios' && h('button', { class: 'btn', onclick: guard(async () => { const r = await save(); go(`new/scenarios/${r.id}/watch`); }) }, 'Watch it'),
      v.id && h('button', { class: 'btn', onclick: () => getCode(coll, v.id) }, 'Get code'),
      coll === 'characters' && v.id && h('button', { class: 'btn', onclick: guard(() => download(`characters/${v.id}/card`, `${v.name}.json`)) }, 'Export'),
      !v.id && draft && h('button', { class: 'btn danger', onclick: () => { drafts.delete(coll); go(coll); } }, 'Discard'),
      v.id && h('button', { class: 'btn danger', onclick: guard(async () => {
        if (await ask(`Delete ${v.name}?`, 'Scenes you have already started will keep working.', `Delete ${one}`)) { await api('DELETE', `${coll}/${v.id}`); go(coll); }
      }) }, 'Delete')));
  page.classList.add('narrow');
  return page;
}

async function shrink(file) {
  const img = await createImageBitmap(file);
  const w = 480, ht = 600;
  const s = Math.max(w / img.width, ht / img.height);
  const c = h('canvas', { width: w, height: ht });
  c.getContext('2d').drawImage(img, (w - img.width * s) / 2, (ht - img.height * s) / 3, img.width * s, img.height * s);
  return c.toDataURL('image/webp', 0.85);
}

// ---------- New scene ----------

function newScene(coll, id, extra) {
  const sc = coll === 'scenarios' && state.scenarios.find((s) => s.id === id);
  const v = { watch: false, pictures: false, castIds: coll === 'characters' ? [id] : sc ? [...sc.castIds] : [], worldId: coll === 'worlds' ? id : sc?.worldId ?? null, youId: sc?.youId ?? null, scenarioId: sc?.id, opening: '', note: '' };
  if (extra === 'watch') { v.watch = true; if (v.youId) v.castIds.push(v.youId); v.youId = null; }
  const who = h('div');
  const drawWho = () => who.replaceChildren(sides(v, drawWho), ...pickers(v));
  drawWho();
  const page = pageOf('Start a scene', 'Everything here is optional. Choose who and where, or start with an empty stage and see who turns up.',
    who,
    field('How does it open?', textArea(v, 'opening', { rows: 3, placeholder: 'Optional. For example: a night bus, nearly empty, the last stop already passed.' })),
    field('Direction for the AI', textArea(v, 'note', { rows: 2, placeholder: 'Optional. For example: slow burn, lots of dialogue, present tense.' })),
    gameCheck(v),
    pictureCheck(v),
    h('div', { class: 'row' }, h('button', { class: 'btn main', onclick: async () => {
      try { const c = await api('POST', 'chats', v); go(`chat/${c.id}`); } catch (e) { toast(e.message); }
    } }, 'Start the scene')));
  page.classList.add('narrow');
  return page;
}

// ---------- Settings ----------

const PRESETS = [
  ['Anthropic', 'anthropic', 'https://api.anthropic.com'], ['OpenAI', 'openai', 'https://api.openai.com/v1'], ['OpenRouter', 'openai', 'https://openrouter.ai/api/v1'],
  ['Google Gemini', 'openai', 'https://generativelanguage.googleapis.com/v1beta/openai'], ['Mistral', 'openai', 'https://api.mistral.ai/v1'], ['DeepSeek', 'openai', 'https://api.deepseek.com/v1'],
  ['Ollama', 'ollama', 'http://127.0.0.1:11434'], ['Strata', 'openai', 'http://127.0.0.1:8080/v1', 'strata'], ['LM Studio', 'openai', 'http://127.0.0.1:1234/v1'], ['Another service', 'openai', ''],
];

// A phone on its own can only reach secure addresses, so local apps are left out there.
const presets = PRESETS.filter((p) => !standalone || !p[2].startsWith('http:') || p[3]);

// Strata answers only on its own computer, so a phone reaches it through Understudy there.
const linkStrata = () => {
  const d = h('dialog', { class: 'wide', 'aria-label': 'Use Strata on this phone' }, h('h2', {}, 'Use Strata on this phone'),
    h('p', {}, 'Strata runs on your computer and does not accept requests straight from a phone app. Link this phone to Understudy on the same computer instead:'),
    h('ol', { class: 'steps' }, h('li', {}, 'On the computer, start Strata and open Understudy.'), h('li', {}, 'In Understudy’s Settings there, connect Strata, then press Turn on phone access.'), h('li', {}, 'Scan the code it shows with this phone’s camera, while both are on the same Wi-Fi.')),
    h('p', { class: 'soft small' }, 'That opens the computer’s own library on this phone. To bring over something saved here, use Get code.'),
    h('button', { class: 'btn main', onclick: () => d.close() }, 'Close'));
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
};

function phoneSection() {
  const box = h('div');
  const set = async (body) => { try { draw(await api('PUT', 'phone', body)); } catch (e) { toast(e.message); } };
  const draw = async (p) => {
    if (!p.on) return box.replaceChildren(h('p', { class: 'soft', style: 'margin-bottom:14px' }, 'Your phone can share this library and use the AI on this computer while both are on the same Wi-Fi and this computer is awake.'), h('button', { class: 'btn', onclick: () => set({ on: true }) }, 'Turn on phone access'));
    const { default: qrcode } = await import('./core/qrcode.js');
    const qr = p.links[0] && qrcode(0, 'M');
    if (qr) { qr.addData(p.links[0]); qr.make(); }
    box.replaceChildren(
      qr ? h('div', { class: 'row', style: 'align-items:flex-start;gap:22px;flex-wrap:nowrap' }, h('img', { src: qr.createDataURL(6, 12), alt: 'Code to scan with your phone camera', style: 'width:172px;border-radius:8px;image-rendering:pixelated' }),
        h('div', {}, h('p', {}, 'Scan this with your phone’s camera. In Safari, use Share, then Add to Home Screen.'), h('p', { class: 'soft small', style: 'margin-top:10px;overflow-wrap:anywhere' }, `Or open ${p.links[0].split('/?')[0]} and enter the code ${p.code}`),
          p.links.length > 1 && h('p', { class: 'soft small', style: 'margin-top:6px' }, `If that does not open, try ${p.links.slice(1).map((l) => l.split('/?')[0]).join(' or ')}`)))
        : h('p', { class: 'notice' }, 'This computer is not on a network.'),
      h('p', { class: 'soft small', style: 'margin:14px 0' }, 'If your computer asks, allow access on private networks. Anyone with the code can read your scenes, and traffic on the Wi-Fi is not encrypted, so use this only on a network you trust.'),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => set({ on: false }) }, 'Turn off phone access'), h('button', { class: 'btn', onclick: () => set({ on: true, newCode: true }) }, 'Make a new code')));
  };
  api('GET', 'phone').then(draw).catch(() => box.closest('section')?.remove()); // not offered on the phone itself
  return h('section', {}, h('h2', {}, 'Use on your phone'), box);
}

const plural = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

function costSection() {
  const { usage, month } = state.settings;
  const row = ([m, u]) => h('li', { class: 'row end' }, h('span', {}, new Date(`${m}-15`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }), h('span', { class: 'soft small', style: 'display:block' },
    `${plural(u.requests, 'request')}, ${u.input.toLocaleString()} tokens read and ${u.output.toLocaleString()} written${u.pictures ? `, ${plural(u.pictures, 'picture')}` : ''}${u.recordings ? `, ${plural(u.recordings, 'recording')}` : ''}`)),
    h('strong', {}, u.unpriced && u.unpriced === u.requests ? 'Price not known' : !u.unpriced && !u.cost ? 'Free' : `${u.unpriced ? 'At least ' : 'About '}${money(u.cost)}`));
  const all = Object.entries(usage).sort().reverse();
  return h('section', {}, h('h2', {}, 'Cost'), h('p', { class: 'soft', style: 'margin-bottom:14px' }, 'An estimate from what each service reports. Your service’s own bill is the one that counts. AI on your computer is free, and pictures and recordings are counted but not priced.'),
    all.length ? h('ul', { class: 'costs' }, ...all.slice(0, 6).map(row)) : h('p', { class: 'soft small' }, 'Nothing used yet.'),
    all.some(([, u]) => u.unpriced) && h('p', { class: 'soft small' }, 'Some requests used a service whose price is not known. Add it under Edit, More options on that connection.'));
}

const SPEECH_PRESETS = [['OpenAI', 'https://api.openai.com/v1', 'whisper-1'], ['Groq', 'https://api.groq.com/openai/v1', 'whisper-large-v3-turbo'], ['Another service', '', 'whisper-1']];
function micSection() {
  const now = state.settings.speech;
  const box = h('div');
  const edit = (v) => {
    const note = h('p', { class: 'soft small', role: 'status' });
    box.replaceChildren(field('Address', textInput(v, 'baseUrl'), 'Any service with OpenAI-style transcription, including one on your computer.'),
      field('API key', h('input', { type: 'password', autocomplete: 'off', placeholder: now?.hasKey ? 'Saved. Type to replace it' : 'Leave empty to use the key from a connection to the same service', oninput: (e) => { v.apiKey = e.target.value; } })),
      field('Model', textInput(v, 'model')), note,
      h('div', { class: 'row' }, h('button', { class: 'btn main', onclick: async () => { try { await api('PUT', 'speech', v); toast('Speech service saved'); route(); } catch (e) { note.textContent = e.message; } } }, 'Save speech service'), h('button', { class: 'btn', onclick: () => route() }, 'Cancel')));
  };
  box.replaceChildren(now ? h('div', { class: 'row end' }, h('span', { style: 'overflow-wrap:anywhere' }, `${now.baseUrl.split('/')[2]}, ${now.model}`), h('span', { class: 'row' },
    h('button', { class: 'link', onclick: () => edit({ ...now, apiKey: '' }) }, 'Edit'), h('button', { class: 'link', onclick: async () => { await api('DELETE', 'speech'); route(); } }, 'Remove')))
    : h('div', { class: 'row' }, ...SPEECH_PRESETS.map(([name, baseUrl, model]) => h('button', { class: 'btn', onclick: () => edit({ baseUrl, model, apiKey: '' }) }, name))));
  return h('section', {}, h('h2', {}, 'Microphone'), h('p', { class: 'soft', style: 'margin-bottom:14px' },
    `Press Speak to talk instead of typing. ${now ? 'Recordings go to the service below to be written down.' : 'It uses your browser’s own speech recognition, which may send the sound to the browser’s maker.'} ${standalone ? 'On an iPhone Home Screen app, that often does not work, so a speech service is more reliable.' : 'Connect a speech service if your browser has none.'}`), box);
}

function backupSection() {
  const box = h('div', { style: 'margin-top:26px' });
  const when = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const open = async (b) => {
    const found = await api('GET', `backups/${b.id}`);
    const bring = async (items, label) => { try { const r = await api('POST', `backups/${b.id}/restore`, { items }); toast(`Brought back ${label ?? plural(r.restored, 'item')}`); d.close(); route(); } catch (e) { toast(e.message); } };
    const missing = found.filter((x) => x.state === 'missing');
    const name = { characters: 'Character', worlds: 'World', scenarios: 'Scenario', chats: 'Scene' };
    const d = h('dialog', { class: 'wide', 'aria-label': 'Backup' }, h('h2', {}, when(b.at)),
      h('p', {}, found.length ? 'These are not in your library now, or have changed since. Bringing one back never replaces what you have: an older version arrives as a copy.' : 'Everything in this backup is in your library, unchanged.'),
      h('ul', { class: 'costs' }, ...found.map((x) => h('li', { class: 'row end' }, h('span', {}, x.name, h('span', { class: 'soft small', style: 'display:block' }, `${name[x.coll]}, ${x.state === 'missing' ? 'no longer here' : 'changed since'}`)),
        h('button', { class: 'link', 'aria-label': `Bring back ${x.name}`, onclick: () => bring([x], x.name) }, 'Bring back')))),
      h('div', { class: 'row' }, missing.length > 1 && h('button', { class: 'btn main', onclick: () => bring(missing) }, 'Bring back everything missing'),
        h('button', { class: 'btn', onclick: () => download(`backups/${b.id}/file`, `understudy-${b.id}.json`).catch((e) => toast(e.message)) }, 'Save as a file'), h('button', { class: 'btn', onclick: () => d.close() }, 'Close')));
    d.addEventListener('close', () => d.remove());
    document.body.append(d);
    d.showModal();
  };
  const show = ({ list, folder }) => box.replaceChildren(h('h3', {}, 'Automatic backups'),
    h('p', { class: 'soft small', style: 'margin:4px 0 12px' }, standalone ? 'Made every day you use the app, and before you delete something. They protect against mistakes, but they live inside this app, so also save one to Files now and then.' : 'Made every day you use the app, and before you delete something. The oldest are cleared after about two weeks.'),
    h('ul', { class: 'costs' }, ...list.map((b) => h('li', { class: 'row end' }, h('span', {}, when(b.at), h('span', { class: 'soft small', style: 'display:block' }, `${plural(b.characters, 'character')}, ${plural(b.worlds, 'world')}, ${plural(b.chats, 'scene')}`)),
      h('button', { class: 'link', 'aria-label': `Open the backup from ${when(b.at)}`, onclick: () => open(b).catch((e) => toast(e.message)) }, 'Open')))),
    h('button', { class: 'btn', onclick: () => api('POST', 'backups', {}).then(show).catch((e) => toast(e.message)) }, 'Back up now'),
    folder && h('p', { class: 'soft small', style: 'margin-top:12px;overflow-wrap:anywhere' }, `Kept in the backups folder inside ${folder}`));
  api('GET', 'backups').then(show).catch((e) => toast(e.message));
  return box;
}

const IMAGE_PRESETS = [['OpenRouter', 'openrouter', 'https://openrouter.ai/api/v1'], ['OpenAI', 'openai', 'https://api.openai.com/v1'],
  ['Stable Diffusion on this computer', 'sd', 'http://127.0.0.1:7860'], ['Strata', 'openai', 'http://127.0.0.1:8080/v1'], ['Another service', 'openai', '']].filter((p) => !standalone || !p[2].startsWith('http:'));

function imageSection() {
  const now = state.settings.images;
  const box = h('div');
  const edit = (v, name) => {
    const models = h('datalist', { id: 'image-models' });
    const note = h('p', { class: 'soft small', role: 'status', style: 'margin:0 0 16px' });
    const persist = () => api('PUT', 'images', v);
    const shared = state.connections.some((c) => c.hasKey && v.baseUrl && c.baseUrl.split('/')[2] === v.baseUrl.split('/')[2]);
    box.replaceChildren(
      field('Address', textInput(v, 'baseUrl'), v.kind === 'sd' ? 'Works with AUTOMATIC1111 and Forge. Start them with the --api option.' : 'The service must have an OpenAI-style image API.'),
      v.kind !== 'sd' && field('API key', h('input', { type: 'password', autocomplete: 'off', placeholder: now?.hasKey || shared ? 'Saved. Type to replace it' : 'Paste your key', oninput: (e) => { v.apiKey = e.target.value; } }), shared ? `Leave empty to use the key from your ${name} connection.` : null),
      field('Image model', textInput(v, 'model', { list: 'image-models' }), v.kind === 'sd' ? 'Leave empty to use whichever model is loaded.' : null), models, note,
      h('div', { class: 'row' }, h('button', { class: 'btn main', onclick: async () => { try { await persist(); toast('Image service saved'); route(); } catch (e) { note.textContent = e.message; } } }, 'Save image service'),
        h('button', { class: 'btn', onclick: async () => {
          note.textContent = 'Asking the service';
          try { await persist(); const m = await api('GET', 'images'); models.replaceChildren(...m.map((x) => h('option', { value: x }))); note.textContent = m.length ? `It works. Image models found: ${m.length}. Click the model box to choose.` : 'It works, but there are no image models.'; } catch (e) { note.textContent = e.message; }
        } }, 'Test and list models'), h('button', { class: 'btn', onclick: () => route() }, 'Cancel')));
  };
  const show = () => box.replaceChildren(now
    ? h('div', { class: 'row end' }, h('span', { style: 'overflow-wrap:anywhere' }, `${now.baseUrl.split('/')[2]}${now.model ? `, ${now.model}` : ''}`), h('span', { class: 'row' },
      h('button', { class: 'link', onclick: () => edit({ kind: now.kind, baseUrl: now.baseUrl, model: now.model, apiKey: '' }, 'existing') }, 'Edit'),
      h('button', { class: 'link', onclick: async () => { await api('DELETE', 'images'); route(); } }, 'Remove')))
    : h('div', { class: 'row' }, ...IMAGE_PRESETS.map(([name, kind, baseUrl]) => h('button', { class: 'btn', onclick: () => edit({ kind, baseUrl, model: '', apiKey: '' }, name) }, name))));
  show();
  return h('section', {}, h('h2', {}, 'Pictures'), h('p', { class: 'soft', style: 'margin-bottom:14px' }, 'Connect a service that can draw. You still switch pictures on in each scene, and each has its own limit. Online services charge for every picture. Pictures are never explicit.'), box);
}

function settings() {
  const s = state.settings;
  const local = h('div', {}, h('p', { class: 'soft' }, 'Looking for AI apps on this computer'));
  const form = h('div');
  const put = async (patch) => { try { await api('PUT', 'settings', patch); } catch (e) { toast(e.message); } await route(); };

  const scan = async () => {
    if (standalone) return local.replaceChildren(h('p', { class: 'soft small' }, 'This phone is running on its own, so it needs a service with an API key. To use AI on your computer, pair with it from Understudy on the computer.'));
    try {
      const found = await api('GET', 'detect');
      const fresh = found.filter((f) => !state.connections.some((c) => c.baseUrl.replace('localhost', '127.0.0.1') === f.baseUrl));
      local.replaceChildren(...(fresh.length ? fresh.map((f) => h('div', { class: 'notice row end' },
        h('span', {}, f.needsKey ? `${f.name} is running here and asks for its API key` : `${f.name} is running here${f.models.length ? ` with ${f.models.length} ${f.models.length === 1 ? 'model' : 'models'}` : ', but it has no models yet'}`),
        h('button', { class: 'btn main', onclick: async () => {
          if (f.needsKey) return edit({ name: f.name, app: f.app, kind: f.kind, baseUrl: f.baseUrl, model: '', adultOk: true });
          try { await api('POST', 'connections', { name: f.name, app: f.app, kind: f.kind, baseUrl: f.baseUrl, model: f.models[0] ?? '' }); toast(`Connected ${f.name}`); } catch (e) { toast(e.message); }
          route();
        } }, `Connect ${f.name}`)))
        : [h('p', { class: 'soft small' }, found.length ? '' : 'No AI app is running on this computer right now. Ollama, LM Studio and Strata are free: start one, then ', !found.length && h('button', { class: 'link', onclick: scan }, 'look again'))]));
    } catch (e) { local.replaceChildren(h('p', { class: 'soft' }, e.message)); }
  };

  const edit = (c) => {
    const v = { name: '', kind: 'openai', baseUrl: '', model: '', apiKey: '', contextTokens: '', temperature: '', adultOk: false, ...c, ...(c.id && { adultOk: c.adultAllowed }) };
    const models = h('datalist', { id: 'models' });
    const note = h('p', { class: 'soft small', role: 'status', style: 'margin:-8px 0 16px' });
    const persist = async () => {
      const b = { ...v };
      if (!b.apiKey) delete b.apiKey;
      if (b.contextTokens === '') delete b.contextTokens;
      const r = await api(v.id ? 'PUT' : 'POST', v.id ? `connections/${v.id}` : 'connections', b);
      v.id = r.id; v.hasKey = r.hasKey;
      if (v.app) { v.model = r.model; const box = form.querySelector('input[list=models]'); if (box) box.value = r.model; }
      return r;
    };
    form.replaceChildren(h('section', {}, h('h2', {}, c.id ? `Edit ${c.name}` : `Connect ${c.name || 'a service'}`),
      field('Name', textInput(v, 'name')),
      field('Address', textInput(v, 'baseUrl', { placeholder: 'https://example.com/v1' }), v.app === 'strata' ? 'The address Strata shows when it starts, with /v1 at the end. Start a model in Strata first.' : v.kind === 'openai' ? 'Any service that works like the OpenAI API. Usually ends in /v1.' : null),
      field('API key', h('input', { type: 'password', autocomplete: 'off', placeholder: v.hasKey ? 'Saved. Type to replace it' : standalone ? 'Paste your key' : 'Leave empty for AI on this computer', oninput: (e) => { v.apiKey = e.target.value; } }), `Kept on this ${standalone ? 'phone' : 'computer'} and sent only to the address above.`),
      field('Model', textInput(v, 'model', { list: 'models' })), models,
      h('div', { class: 'row', style: 'margin:-6px 0 18px' }, h('button', { class: 'btn', onclick: async () => {
        note.textContent = 'Asking the service';
        try {
          await persist();
          const m = await api('GET', `connections/${v.id}/models`);
          models.replaceChildren(...m.map((x) => h('option', { value: x })));
          note.textContent = m.length ? `It works. ${m.length} models are available: click the model box to choose.` : 'It works, but there are no models yet.';
        } catch (e) { note.textContent = e.message; }
      } }, 'Test and list models')), note,
      h('details', { class: 'field' }, h('summary', {}, 'More options'), h('div', { class: 'two', style: 'margin-top:14px' },
        field('Context size in tokens', textInput(v, 'contextTokens'), 'How much story it can hold at once. Higher needs more memory or costs more.'),
        v.kind !== 'anthropic' && field('Temperature', textInput(v, 'temperature', { placeholder: 'Service default' }), '0 is steady, 1 and up is wilder.'),
        field('Price of a million tokens read', textInput(v, 'priceIn', { inputmode: 'decimal', placeholder: 'In dollars' }), v.kind === 'anthropic' ? 'Leave empty to use the prices built into this version.' : 'For the cost meter. Your service lists its prices. AI on your computer and OpenRouter need nothing here.'),
        field('Price of a million tokens written', textInput(v, 'priceOut', { inputmode: 'decimal', placeholder: 'In dollars' })))),
      v.kind !== 'anthropic' ? check('This service allows adult content', v, 'adultOk', 'Tick this only if its terms allow it. Many hosted services do not.') : h('p', { class: 'soft small field' }, 'Anthropic does not allow explicit sexual content, so adult scenes never use this connection.'),
      h('div', { class: 'row' }, h('button', { class: 'btn main', onclick: async () => { try { await persist(); toast('Connection saved'); route(); } catch (e) { toast(e.message); } } }, 'Save connection'),
        h('button', { class: 'btn', onclick: () => route() }, 'Cancel'))));
    form.scrollIntoView({ block: 'start' });
  };

  const confirmAdult = async () => {
    if (await ask('Turn on adult content?', 'This allows explicit scenes between you and characters marked as adults. Confirm that you are 18 or older, and that adult content is legal where you live.', 'I am 18 or older')) put({ adult: { enabled: true, confirmAge: true } });
    else route();
  };
  const okConns = state.connections.filter((c) => c.adultAllowed);

  const node = pageOf('Settings', null,
    h('section', { style: 'margin-top:0' }, h('h2', {}, 'AI connections'), local,
      h('ul', { class: 'scenes' }, ...state.connections.map((c) => h('li', { class: 'row', style: 'padding:12px 4px' },
        h('div', { style: 'flex:1;min-width:180px' }, h('h3', {}, c.name), h('p', {}, `${c.model || 'No model chosen'}${c.local && !standalone ? ', on this computer' : ''}`)),
        c.id === s.connectionId ? h('span', { class: 'small' }, 'In use') : h('button', { class: 'link', onclick: () => put({ connectionId: c.id }) }, 'Use this'),
        h('button', { class: 'link', onclick: () => edit(c) }, 'Edit'),
        h('button', { class: 'link', onclick: async () => { if (await ask(`Remove ${c.name}?`, 'Its saved key will be deleted too.', 'Remove connection')) { await api('DELETE', `connections/${c.id}`); route(); } } }, 'Remove')))),
      h('p', { style: 'margin:22px 0 10px;font-weight:600' }, 'Connect a service'),
      h('div', { class: 'row' }, ...presets.map(([name, kind, baseUrl, app]) => h('button', { class: 'btn', onclick: () => (app && standalone ? linkStrata() : edit({ name: baseUrl ? name : '', app, kind, baseUrl, model: state.kinds[kind].model, adultOk: /127\.0\.0\.1/.test(baseUrl) })) }, name)))),
    form,
    costSection(),
    micSection(),
    imageSection(),
    h('section', {}, h('h2', {}, 'Adult content'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.adult.enabled, onchange: (e) => (e.target.checked ? confirmAdult() : put({ adult: { enabled: false } })) }),
        h('span', {}, 'Allow explicit scenes', h('span', { class: 'soft small', style: 'display:block' }, 'Off: romance and mentions are fine, and scenes cut away before anything explicit. On: you can switch it on for a single scene, when everyone in it is a fictional adult.'))),
      s.adult.enabled && (okConns.length
        ? field('Connection for adult scenes', h('select', { onchange: (e) => put({ adult: { connectionId: e.target.value } }) }, ...okConns.map((c) => h('option', { value: c.id, selected: c.id === s.adult.connectionId }, `${c.name} (${c.model || 'no model'})`))))
        : h('div', { class: 'notice' }, 'None of your connections allow adult content yet. Use one whose terms permit it, or AI running on your computer.'))),
    h('section', {}, h('h2', {}, 'Lighting'), h('div', { class: 'row' }, ...[['dark', 'Lights down'], ['light', 'Lights up']].map(([k, l]) => h('button', { class: 'btn', 'aria-pressed': String(s.theme === k), style: s.theme === k ? 'border-color:var(--lamp)' : '', onclick: () => put({ theme: k }) }, l)))),
    !standalone && phoneSection(),
    h('section', {}, h('h2', {}, 'Your data'), h('p', { class: 'soft', style: 'margin-bottom:14px' }, `Everything is stored on ${standalone ? 'this phone. Deleting the app deletes it too, so save a backup now and then' : 'the computer running Understudy'}. A backup holds your characters, worlds, scenarios and scenes. It leaves out API keys and pictures, and can be restored on another device.`),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => download('export', 'understudy-backup.json').catch((e) => toast(e.message)) }, 'Save a backup'), importButton('Restore or import'), codeButton()),
      backupSection()));
  node.classList.add('narrow');
  node.addEventListener('shown', scan);
  return node;
}

// Keep the page above the on-screen keyboard on iPhone.
if (window.visualViewport && matchMedia('(hover:none)').matches) {
  const fit = () => { document.body.style.height = `${visualViewport.height}px`; scrollTo(0, 0); };
  visualViewport.addEventListener('resize', fit);
}
if (standalone && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

route().catch((e) => { if (e instanceof NotPaired) pairing(); else main.replaceChildren(h('div', { class: 'page' }, h('div', { class: 'notice bad' }, e.message))); });
