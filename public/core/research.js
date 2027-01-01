// Looks a character or world up on Wikipedia and, if given, a Fandom wiki, so the
// AI writes from real reference text instead of memory alone.

const MAX_CHARS = 14000;

async function api(endpoint, params, signal) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params });
  const res = await fetch(url, {
    // Browsers set their own user agent.
    headers: typeof window === 'undefined' ? { 'user-agent': 'UnderstudyApp/1.0 (local desktop app)' } : {},
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
  });
  if (res.status === 429) throw new Error('is limiting lookups right now, so try again in a minute');
  if (!res.ok) throw new Error('could not be reached');
  return res.json();
}

export function cleanWikitext(t) {
  let s = t.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ref[^>/]*\/>/gi, '')
    .replace(/<ref[\s\S]*?<\/ref>/gi, '')
    .replace(/<gallery[\s\S]*?<\/gallery>/gi, '')
    .replace(/\[\[(?:File|Image|Category):[^\]]*\]\]/gi, '')
    .replace(/\[\[(?:[^\[\]|]*\|)?([^\[\]]+)\]\]/g, '$1');
  // Keep infobox facts ("| species = Elf"), drop other templates, innermost first.
  for (let i = 0; i < 12 && /\{\{[^{}]*\}\}/.test(s); i++) {
    s = s.replace(/\{\{([^{}]*)\}\}/g, (_, body) => {
      const facts = [...body.matchAll(/\|\s*([\w ]{2,30}?)\s*=\s*([^|\n]{2,200})/g)].map((m) => `${m[1].trim()}: ${m[2].trim()}`);
      if (facts.length >= 4) return `\n${facts.join('\n')}\n`;
      const quote = body.match(/^\s*(?:quote|dialogue)[^|]*\|([^|]+)/i);
      return quote ? `"${quote[1].trim()}"` : '';
    });
  }
  return s.replace(/\{\|[\s\S]*?\|\}/g, '')
    .replace(/\[https?:\S+\s?([^\]]*)\]/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/'{2,}/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseFandom(input) {
  const m = String(input ?? '').trim().toLowerCase().match(/^(?:https?:\/\/)?([a-z0-9-]{1,60})(?:\.fandom\.com(?:\/.*)?)?$/);
  return m ? m[1] : null;
}

const words = (t) => String(t ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// "Yoda in exile on Dagobah" is about Yoda. Try the full text, then the part that names someone.
export function namesIn(text) {
  const full = String(text ?? '').trim();
  const short = full.split(/\s+(?:in|at|from|during|as|on|after|before|who|when|while|with)\s+|[,.;:(]/i)[0].trim();
  return [...new Set([full, short])].filter(Boolean);
}

// Wikis keep versions on sub-pages such as "Name/Legends". Use one only when it was asked for.
export function choosePage(titles, name, hint = '') {
  const wanted = new Set(words(`${name} ${hint}`));
  const scored = titles.map((title, i) => {
    const [main, ...version] = title.split('/');
    const asked = version.length && words(version.join(' ')).some((w) => wanted.has(w) && !['series', 'the', 'of'].includes(w));
    const hits = words(main).filter((w) => wanted.has(w)).length;
    return { title, score: hits * 2 - words(main).length * 0.5 - i * 0.2 + (version.length ? (asked ? 4 : -6) : 0) };
  });
  return scored.sort((x, y) => y.score - x.score)[0]?.title;
}

// Long articles bury what matters here. Keep the introduction, then who they are, then the rest.
export function focus(text, limit = MAX_CHARS) {
  if (text.length <= limit) return text;
  const parts = text.split(/\n(?=={2,3}[^=])/);
  const lead = parts.shift().slice(0, limit * 0.3);
  const use = /personal|trait|appearance|physical|description|characteri[sz]ation|abilit|power|skill|relationship|quote|geography|culture|society|government|inhabitants/i;
  const skip = /behind the scenes|trivia|gallery|references|notes|sources|external|see also|appearances|merchandise|reception|credits|non-canon/i;
  const first = [], rest = [];
  for (const p of parts) {
    const title = p.split('\n')[0];
    if (!skip.test(title)) (use.test(title) ? first : rest).push(p);
  }
  let out = lead;
  for (const [list, upTo] of [[first, limit * 0.8], [rest, limit]]) {
    for (const p of list) {
      const room = upTo - out.length;
      if (room < 200) break;
      out += `\n${p.slice(0, Math.min(room, limit * 0.3))}`;
    }
  }
  return out;
}

async function wikipedia(name, source, signal) {
  const api_ = 'https://en.wikipedia.org/w/api.php';
  const short = namesIn(name).at(-1);
  const found = await api(api_, { action: 'query', list: 'search', srsearch: [short, source].filter(Boolean).join(' '), srlimit: '5' }, signal);
  const title = choosePage((found.query?.search ?? []).map((r) => r.title), short);
  if (!title) return null;
  const page = await api(api_, { action: 'query', prop: 'extracts', explaintext: '1', titles: title, redirects: '1' }, signal);
  const text = page.query?.pages?.[0]?.extract;
  return text && { title, text: focus(text), url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replaceAll(' ', '_'))}` };
}

async function fandom(wiki, name, source, signal) {
  const host = `https://${wiki}.fandom.com`;
  const open = async (title) => {
    const j = await api(`${host}/api.php`, { action: 'parse', page: title, prop: 'wikitext', redirects: '1' }, signal);
    const text = j.parse?.wikitext && cleanWikitext(j.parse.wikitext);
    if (!text || text.length < 400) return null; // missing, or only a list of links
    return { title: j.parse.title, text: focus(text), url: `${host}/wiki/${j.parse.title.replaceAll(' ', '_').split('/').map(encodeURIComponent).join('/')}` };
  };
  const versioned = /\b(legends|canon|netflix)\b/i.test(`${name} ${source ?? ''}`);
  if (!versioned) {
    for (const n of namesIn(name)) {
      const page = await open(n);
      if (page) return page;
    }
  }
  const short = namesIn(name).at(-1);
  const found = await api(`${host}/api.php`, { action: 'query', list: 'search', srsearch: short, srlimit: '10' }, signal);
  const title = choosePage((found.query?.search ?? []).map((r) => r.title), name, source);
  return title ? open(title) : null;
}

export async function research({ name, source, wiki, signal }) {
  const sub = parseFandom(wiki);
  const jobs = [['Wikipedia', wikipedia(name, source, signal)]];
  if (sub) jobs.push([`${sub}.fandom.com`, fandom(sub, name, source, signal)]);
  const settled = await Promise.allSettled(jobs.map((j) => j[1]));
  signal?.throwIfAborted();
  const pages = [];
  const problems = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value) pages.push({ site: jobs[i][0], ...r.value });
    else problems.push(r.status === 'rejected' ? `${jobs[i][0]} ${/^is limiting/.test(r.reason?.message) ? r.reason.message : 'could not be reached'}` : `${jobs[i][0]} had no matching page`);
  });
  return { pages, problems };
}
