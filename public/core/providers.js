// One streaming interface over Anthropic, OpenAI-compatible services and Ollama.
// stream() yields {text} and {thinking:true}, then returns {stop}.

export class ProviderError extends Error {
  constructor(message, { status, refusal = false } = {}) {
    super(message);
    this.status = status;
    this.refusal = refusal;
  }
}

export const KINDS = {
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-6', contextTokens: 100000 },
  openai: { baseUrl: 'https://api.openai.com/v1', model: '', contextTokens: 32000 },
  ollama: { baseUrl: 'http://127.0.0.1:11434', model: '', contextTokens: 8192 },
};

const inBrowser = typeof window !== 'undefined';

const base = (conn) => conn.baseUrl.replace(/\/+$/, '');

export function isLocal(conn) {
  try {
    const h = new URL(conn.baseUrl).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.local') ||
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  } catch {
    return false;
  }
}

function headers(conn) {
  const h = { 'content-type': 'application/json' };
  if (conn.kind === 'anthropic') {
    h['x-api-key'] = conn.apiKey ?? '';
    h['anthropic-version'] = '2026-10-21';
    if (inBrowser) h['anthropic-dangerous-direct-browser-access'] = 'true'; // the key belongs to this phone's owner
  } else if (conn.apiKey) {
    h.authorization = `Bearer ${conn.apiKey}`;
  }
  return h;
}

export async function call(conn, path, { body, form, signal, extraHeaders } = {}) {
  if (inBrowser && location.protocol === 'https:' && conn.baseUrl.startsWith('http:')) {
    throw new ProviderError('A phone running on its own can only use addresses that start with https://. To use AI on your computer, connect this phone to your computer instead.');
  }
  const head = { ...headers(conn), ...extraHeaders };
  if (form) delete head['content-type']; // the browser sets it, with its own separator
  let res;
  try {
    res = await fetch(base(conn) + path, {
      method: body || form ? 'POST' : 'GET',
      headers: head,
      body: form ?? (body && JSON.stringify(body)),
      signal,
      redirect: 'error', // never carry a key to another host
    });
  } catch (e) {
    if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
    throw new ProviderError(isLocal(conn)
      ? `Nothing answered at ${base(conn)}. Start your local AI app, then try again.`
      : inBrowser ? `Could not reach ${base(conn)}. Check your connection. Some services also refuse requests made straight from a phone; OpenRouter and Anthropic accept them.`
      : `Could not reach ${base(conn)}. Check your internet connection and the address in Settings.`);
  }
  if (res.ok) return res;
  const raw = (await res.text()).slice(0, 2000);
  let detail = raw;
  try {
    const j = JSON.parse(raw);
    detail = j.error?.message ?? (typeof j.error === 'string' ? j.error : null) ?? j.message ?? raw;
  } catch { /* keep the raw text */ }
  const lead = {
    401: 'The API key was not accepted. Check it in Settings.',
    402: 'This account is out of credit.',
    403: 'This key is not allowed to do that.',
    404: 'The model or address was not found. Check both in Settings.',
    429: 'Rate limit or quota reached. Wait a moment, then try again.',
    529: 'The service is overloaded. Try again shortly.',
  }[res.status] ?? `The AI service returned an error (${res.status}).`;
  throw new ProviderError(`${lead} ${String(detail).slice(0, 400)}`.trim(), { status: res.status });
}

async function* lines(res) {
  const dec = new TextDecoder();
  let buf = '';
  const reader = res.body.getReader(); // Safari cannot loop over a body directly
  try {
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const p of parts) if (p.trim()) yield p.trim();
  }
  } finally { reader.cancel().catch(() => {}); }
  buf += dec.decode();
  if (buf.trim()) yield buf.trim();
}

async function* sse(res) {
  for await (const line of lines(res)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return;
    yield JSON.parse(data);
  }
}

// Instructions that change every turn go in `tail`, after the cached history.
function withTail(messages, tail) {
  const out = messages.map((m) => ({ role: m.role, content: m.content }));
  if (!tail) return out;
  const last = out.at(-1);
  if (last?.role === 'user') last.content += `\n\n${tail}`;
  else out.push({ role: 'user', content: tail });
  return out;
}

const REFUSED = 'The AI declined to answer this one. Edit the last message, or switch to another connection for this scene.';

async function* streamAnthropic(conn, { system, messages, tail, schema, effort, signal }) {
  const cache = { type: 'ephemeral' };
  const msgs = messages.map((m) => ({ role: m.role, content: [{ type: 'text', text: m.content }] }));
  if (tail) {
    const last = msgs.at(-1);
    if (last) last.content[0].cache_control = cache;
    const block = { type: 'text', text: tail };
    if (last?.role === 'user') last.content.push(block);
    else msgs.push({ role: 'user', content: [block] });
  }
  // Thinking is left at each model's default. max_tokens leaves room for it.
  const body = {
    model: conn.model, max_tokens: 32000, stream: true,
    system: [{ type: 'text', text: system, cache_control: cache }],
    messages: msgs,
  };
  const output = {};
  if (/(fable|mythos|opus|sonnet|haiku)-5|(opus|sonnet)-4-[678]/.test(conn.model)) output.effort = effort ?? 'low';
  if (schema) output.format = { type: 'json_schema', schema };
  if (Object.keys(output).length) body.output_config = output;

  const extraHeaders = {};
  if (/fable-5-[12]|opus-5|sonnet-5-[56]/.test(conn.model)) {
    body.fallbacks = 'default';
    extraHeaders['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  const res = await call(conn, '/v1/messages', { body, signal, extraHeaders });
  let stop = null;
  for await (const ev of sse(res)) {
    if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') yield { thinking: true };
    else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') yield { text: ev.delta.text };
    else if (ev.type === 'message_start' && ev.message?.usage) {
      const u = ev.message.usage;
      yield { usage: { input: u.input_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens } };
    } else if (ev.type === 'message_delta') {
      stop = ev.delta?.stop_reason ?? stop;
      if (ev.usage?.output_tokens) yield { usage: { output: ev.usage.output_tokens } };
    }
    else if (ev.type === 'error') throw new ProviderError(ev.error?.message ?? 'The reply was interrupted.');
  }
  if (stop === 'refusal') throw new ProviderError(REFUSED, { refusal: true });
  return { stop };
}

async function* streamOpenAI(conn, { system, messages, tail, schema, maxTokens, signal }) {
  const host = new URL(conn.baseUrl).hostname;
  const official = /(^|\.)openai\.com$/.test(host);
  const body = {
    model: conn.model, stream: true,
    messages: [{ role: 'system', content: system }, ...withTail(messages, tail)],
    // Strata counts thinking towards the limit, so leave room for it.
    [official ? 'max_completion_tokens' : 'max_tokens']: official ? 16000 : conn.app === 'strata' ? Math.max(maxTokens, 8192) : maxTokens,
  };
  if (/(^|\.)(openai\.com|openrouter\.ai|deepseek\.com|googleapis\.com|groq\.com)$/.test(host)) body.stream_options = { include_usage: true };
  if (conn.temperature != null) body.temperature = conn.temperature;
  if (schema) body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } };

  let res;
  try {
    res = await call(conn, '/chat/completions', { body, signal });
  } catch (e) {
    // Not every compatible service supports schemas. The prompt asks for JSON as well.
    if (!schema || ![400, 404, 422, 500].includes(e.status)) throw e;
    delete body.response_format;
    res = await call(conn, '/chat/completions', { body, signal });
  }
  let stop = null;
  for await (const ev of sse(res)) {
    if (ev.error) throw new ProviderError(ev.error.message ?? 'The reply was interrupted.');
    if (ev.usage) {
      const cached = ev.usage.prompt_tokens_details?.cached_tokens ?? 0;
      yield { usage: { input: (ev.usage.prompt_tokens ?? 0) - cached, cacheRead: cached, output: ev.usage.completion_tokens, cost: ev.usage.cost } };
    }
    const c = ev.choices?.[0];
    if (!c) continue;
    if (c.delta?.content) yield { text: c.delta.content };
    else if (c.delta?.reasoning || c.delta?.reasoning_content) yield { thinking: true };
    if (c.delta?.refusal) throw new ProviderError(REFUSED, { refusal: true });
    stop = c.finish_reason ?? stop;
  }
  if (stop === 'content_filter') throw new ProviderError(REFUSED, { refusal: true });
  return { stop };
}

async function* streamOllama(conn, { system, messages, tail, schema, maxTokens, signal }) {
  const body = {
    model: conn.model, stream: true,
    messages: [{ role: 'system', content: system }, ...withTail(messages, tail)],
    options: { num_ctx: conn.contextTokens || KINDS.ollama.contextTokens, num_predict: maxTokens },
  };
  if (conn.temperature != null) body.options.temperature = conn.temperature;
  if (schema) body.format = schema;
  const res = await call(conn, '/api/chat', { body, signal });
  let stop = null;
  for await (const line of lines(res)) {
    const ev = JSON.parse(line);
    if (ev.error) throw new ProviderError(ev.error);
    if (ev.message?.content) yield { text: ev.message.content };
    else if (ev.message?.thinking) yield { thinking: true };
    if (ev.done) {
      stop = ev.done_reason ?? 'stop';
      if (ev.eval_count) yield { usage: { input: ev.prompt_eval_count, output: ev.eval_count } };
    }
  }
  return { stop };
}

export function stream(conn, req) {
  if (!conn.model) throw new ProviderError(`Choose a model for "${conn.name}" in Settings.`);
  const r = { maxTokens: 4096, ...req };
  return metered(conn, r, conn.kind === 'anthropic' ? streamAnthropic(conn, r) : conn.kind === 'ollama' ? streamOllama(conn, r) : streamOpenAI(conn, r));
}

// Reports token counts to conn.meter, also when a reply is stopped early. Estimates whatever the service did not say.
async function* metered(conn, req, it) {
  const seen = {};
  let chars = 0;
  let began = false;
  try {
    for (;;) {
      const { value, done } = await it.next();
      if (done) { began = true; return value; }
      began = true;
      if (value.usage) { for (const [k, v] of Object.entries(value.usage)) if (Number.isFinite(v)) seen[k] = v; continue; }
      chars += value.text?.length ?? 0;
      yield value;
    }
  } finally {
    it.return?.().catch(() => {});
    if (began) {
      const sent = [req.system, req.tail, ...req.messages.map((m) => m.content)].join('').length;
      conn.meter?.({ input: Math.ceil(sent / 4), cacheRead: 0, cacheWrite: 0, ...seen, output: Math.max(seen.output ?? 0, Math.ceil(chars / 4)) });
    }
  }
}

// Some local models print their reasoning inline. Drop it.
export const stripThinking = (t) => t.replace(/<think(?:ing)?>[\s\S]*?(<\/think(?:ing)?>|$)/gi, '').trimStart();

export async function complete(conn, req, onProgress) {
  const it = stream(conn, req);
  let text = '';
  for (;;) {
    const { value, done } = await it.next();
    if (done) return { text: stripThinking(text), stop: value?.stop };
    if (value.text) text += value.text;
    onProgress?.(text.length, value.thinking);
  }
}

export function parseJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SyntaxError('No JSON object in the reply');
  return JSON.parse(text.slice(start, end + 1));
}

// Ask for an object matching a schema, retrying once if the reply can't be read.
export async function completeJson(conn, req, onProgress) {
  const ask = { ...req, maxTokens: req.maxTokens ?? 8192 };
  const shape = `Reply with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(req.schema)}`;
  if (conn.kind !== 'anthropic') ask.tail = [req.tail, shape].filter(Boolean).join('\n\n');
  let problem;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { text, stop } = await complete(conn, ask, onProgress);
    try {
      if (stop === 'schema_enforcement_failed') throw new Error('schema');
      const value = parseJson(text);
      const missing = req.schema.required.filter((k) => value[k] === undefined);
      if (missing.length > req.schema.required.length / 2) throw new Error('mostly empty');
      return value;
    } catch {
      problem = stop === 'max_tokens' || stop === 'length'
        ? 'The reply was cut off before it finished. Try a shorter request, or a model with a larger output limit.'
        : 'The AI did not return a usable result. Try again, or use a more capable model.';
    }
  }
  throw new ProviderError(problem);
}

export async function listModels(conn) {
  const signal = AbortSignal.timeout(8000);
  const path = { anthropic: '/v1/models?limit=100', ollama: '/api/tags' }[conn.kind] ?? '/models';
  const j = await (await call(conn, path, { signal })).json();
  return namesOf(j.models ?? j.data ?? []).sort();
}
const draws = (m) => m.architecture?.output_modalities?.length === 1 && m.architecture.output_modalities[0] === 'image';
const namesOf = (list) => list.filter((m) => !draws(m)).map((m) => m.id ?? m.name).filter(Boolean);

// Strata says who it is in its model list, and how much it can hold.
export async function askStrata(conn) {
  const j = await (await call(conn, '/models', { signal: AbortSignal.timeout(5000) })).json().catch(() => null);
  const mine = (Array.isArray(j?.data) ? j.data : []).filter((m) => m.owned_by === 'strata');
  const main = mine.find((m) => !draws(m));
  return mine.length ? { app: 'strata', models: namesOf(mine), contextTokens: Number(main?.context_length) || null, images: mine.find(draws)?.id ?? null } : null;
}

const LOCAL_APPS = [
  { name: 'Ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
  { name: 'LM Studio', kind: 'openai', baseUrl: 'http://127.0.0.1:1234/v1' },
  { name: 'KoboldCpp', kind: 'openai', baseUrl: 'http://127.0.0.1:5001/v1' },
  { name: 'llama.cpp', // or Strata, which uses the same address
    kind: 'openai', baseUrl: 'http://127.0.0.1:8080/v1' },
  { name: 'text-generation-webui', kind: 'openai', baseUrl: 'http://127.0.0.1:5000/v1' },
  { name: 'Jan', kind: 'openai', baseUrl: 'http://127.0.0.1:1337/v1' },
];

export async function detectLocal(apps = LOCAL_APPS) {
  const found = await Promise.all(apps.map(async (app) => {
    try {
      const conn = { ...app, apiKey: '' };
      const path = app.kind === 'ollama' ? '/api/tags' : '/models';
      const j = await (await call(conn, path, { signal: AbortSignal.timeout(1500) })).json();
      const list = j.models ?? j.data;
      if (!Array.isArray(list)) return null;
      const strata = list.find((m) => m.owned_by === 'strata');
      if (strata) return { ...app, name: 'Strata', app: 'strata', models: namesOf(list), images: list.find(draws)?.id ?? null };
      return { ...app, models: namesOf(list) };
    } catch (e) {
      // Strata can be set to ask for a key. This is how it says so.
      if (e.status === 401 && /missing or wrong API key/i.test(e.message)) return { ...app, name: 'Strata', app: 'strata', models: [], needsKey: true };
      return null;
    }
  }));
  return found.filter(Boolean);
}
