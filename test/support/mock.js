// Stand-in AI services for tests. They speak the three real wire formats.
import http from 'node:http';

const sample = (s) => {
  if (s.enum) return s.enum[0];
  if (s.type === 'boolean') return false;
  if (s.type === 'array') return [sample(s.items)];
  if (s.type === 'object') return Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]));
  return `made ${(s.description ?? '').split(' ').slice(0, 2).join(' ')}`.trim();
};

export async function mock(script = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    for (const [k, v] of [['origin', '*'], ['headers', '*, authorization'], ['methods', '*']]) res.setHeader(`access-control-allow-${k}`, v);
    if (req.method === 'OPTIONS') return res.end();
    let raw = '';
    for await (const c of req) raw += c;
    const form = req.headers['content-type']?.startsWith('multipart/');
    const body = form ? { form: raw } : raw ? JSON.parse(raw) : null;
    seen.push({ url: req.url, headers: req.headers, body });
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'llama-test' }] }));
    if (req.url.includes('sd-models')) return res.end(JSON.stringify([{ title: 'dream.safetensors' }]));
    if (script.strata && script.needKey && req.headers.authorization !== `Bearer ${script.needKey}`) { res.writeHead(401); return res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'missing or wrong API key' } })); }
    if (req.method === 'GET' && script.strata) return res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen-q2', owned_by: 'strata', context_length: 32768, architecture: { output_modalities: ['text'] } }, { id: 'painter', owned_by: 'strata', architecture: { output_modalities: ['image'] } }] }));
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }));
    if (script.status) { res.writeHead(script.status); return res.end(JSON.stringify({ error: { message: 'nope' } })); }
    if (req.url.includes('transcriptions')) return res.end(JSON.stringify({ text: ' Hold the door. ' }));
    if (req.url.includes('txt2img')) return res.end(JSON.stringify({ images: [script.png] }));
    if (req.url.includes('images/generations')) return res.end(JSON.stringify({ data: [{ b64_json: script.png }] }));
    if (body.modalities) return res.end(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${script.png}` } }] } }] }));
    const schema = body.output_config?.format?.schema ?? body.format ?? body.response_format?.json_schema?.schema;
    if (schema && script.rejectSchema && body.response_format) { res.writeHead(400); return res.end('{"error":"no schemas"}'); }
    const all = JSON.stringify(body);
    const inPrompt = !schema && all.includes('must match this JSON Schema');
    let text = typeof script.reply === 'function' ? script.reply(body, seen) : script.reply;
    if (schema) text = JSON.stringify(script.object?.(schema) ?? sample(schema));
    else if (inPrompt) text = 'Sure! ```json\n' + JSON.stringify(script.fallback) + '\n```';
    const u = script.usage;
    if (u && req.url.startsWith('/v1/messages')) res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: u[0], cache_read_input_tokens: u[2] ?? 0, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
    const bits = (text ?? 'Hello there.').match(/[\s\S]{1,7}/g) ?? [];
    for (const [i, b] of bits.entries()) {
      if (res.destroyed) return;
      if (script.delay) await new Promise((r) => setTimeout(r, script.delay));
      if (req.url.startsWith('/v1/messages')) res.write(`event: x\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: b } })}\n\n`);
      else if (req.url.startsWith('/api/chat')) res.write(JSON.stringify({ message: { content: b } }) + '\n');
      else res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: b }, finish_reason: i === bits.length - 1 ? 'stop' : null }] })}\n\n`);
    }
    if (req.url.startsWith('/v1/messages')) res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: script.stop ?? 'end_turn' }, ...(u && { usage: { output_tokens: u[1] } }) })}\n\n`);
    else if (req.url.startsWith('/api/chat')) res.write(JSON.stringify({ done: true, done_reason: 'stop', ...(u && { prompt_eval_count: u[0], eval_count: u[1] }) }) + '\n');
    else res.write((u ? `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: u[0], completion_tokens: u[1] } })}\n\n` : '') + 'data: [DONE]\n\n');
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, script, close: () => { server.closeAllConnections(); server.close(); } };
}
