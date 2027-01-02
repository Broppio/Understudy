// Draws a picture with OpenAI-style image services, OpenRouter, or Stable Diffusion on this computer.
import { call, complete, ProviderError } from './providers.js';
import { activeText } from './prompts.js';

export const IMAGE_KINDS = ['openai', 'openrouter', 'sd'];
const conn = (s) => ({ ...s, kind: 'openai' });

// Pictures are never sexual, whatever the scene's own settings are.
const AVOID = 'nsfw, nude, nudity, naked, topless, lingerie, sexual, suggestive, gore, text, watermark, signature, extra fingers, deformed';

export function picturePrompt({ cast, you, world, messages, style }) {
  const people = [...cast, you].filter(Boolean);
  return {
    system: `You write prompts for an image generator. Describe one still picture of the moment you are given, in at most 110 words.
Name what can be seen: who is there and how they look, what they are doing, the place, the light and the framing. Use the appearance notes, and describe people by how they look, since the generator does not know their names.
Everyone is fully and ordinarily clothed. Nothing sexual, suggestive or gory appears, even if the scene contains it: show the place, the faces or a calmer moment instead. Show characters under 18 only in ordinary, everyday ways. Do not depict or name any real person. No lettering in the picture.
Output only the prompt.`,
    messages: [{
      role: 'user',
      content: [
        `Art style: ${style || 'painterly storybook illustration'}`,
        world && `Setting: ${world.name}. ${world.tagline ?? ''} ${world.tone ?? ''}`,
        people.length && `How people look:\n${people.map((c) => `${c.name}${c.age ? ` (${c.age})` : ''}: ${c.appearance || c.tagline || 'not described'}`).join('\n')}`,
        `The story, with the moment to draw last:\n${messages.map((m) => `${m.speakerName}: ${activeText(m)}`).join('\n\n')}`,
      ].filter(Boolean).join('\n\n'),
    }],
    maxTokens: 1024,
  };
}

const TYPES = [['iVBOR', 'png'], ['/9j/', 'jpeg'], ['UklGR', 'webp']];
function asData(b64) {
  const type = TYPES.find(([start]) => b64.startsWith(start))?.[1];
  if (!type) throw new ProviderError('The image service sent back something that is not a picture.');
  return `data:image/${type};base64,${b64}`;
}

async function fromUrl(url, signal) {
  if (url.startsWith('data:')) return asData(url.slice(url.indexOf(',') + 1));
  if (!url.startsWith('https://')) throw new ProviderError('The image service sent back an address that cannot be opened.');
  const res = await fetch(url, { signal }).catch((e) => { if (signal?.aborted) throw e; });
  if (!res?.ok) throw new ProviderError('The picture was made, but could not be downloaded.');
  let s = '';
  const bytes = new Uint8Array(await res.arrayBuffer());
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return asData(btoa(s));
}

export async function draw(settings, prompt, signal) {
  const c = conn(settings);
  if (settings.kind === 'sd') {
    const res = await call(c, '/sdapi/v1/txt2img', { signal, body: {
      prompt, negative_prompt: AVOID, width: 768, height: 768, steps: 25, batch_size: 1, n_iter: 1,
      ...(settings.model && { override_settings: { sd_model_checkpoint: settings.model } }),
    } });
    const b64 = (await res.json()).images?.[0];
    if (!b64) throw new ProviderError('Stable Diffusion did not return a picture.');
    return asData(b64.slice(b64.indexOf(',') + 1));
  }
  if (!settings.model) throw new ProviderError('Choose an image model in Settings.');
  if (settings.kind === 'openrouter') {
    const res = await call(c, '/chat/completions', { signal, body: { model: settings.model, modalities: ['image', 'text'], messages: [{ role: 'user', content: `Draw this picture. ${prompt}` }] } });
    const url = (await res.json()).choices?.[0]?.message?.images?.[0]?.image_url?.url;
    if (!url) throw new ProviderError('The image service declined, or this model cannot draw. Try another image model.');
    return fromUrl(url, signal);
  }
  const body = { model: settings.model, prompt, n: 1, size: '1024x1024' };
  if (/^gpt-image/.test(settings.model)) Object.assign(body, { quality: 'medium', output_format: 'jpeg' });
  else body.response_format = 'b64_json';
  const item = (await (await call(c, '/images/generations', { signal, body })).json()).data?.[0];
  if (item?.b64_json) return asData(item.b64_json);
  if (item?.url) return fromUrl(item.url, signal);
  throw new ProviderError('The image service did not return a picture.');
}

export async function writePrompt(textConn, scene, signal) {
  const { text } = await complete(textConn, { ...picturePrompt(scene), signal });
  if (!text.trim()) throw new ProviderError('The AI did not describe the picture. Try again.');
  return text.trim().slice(0, 1500);
}

export async function listImageModels(settings) {
  const signal = AbortSignal.timeout(8000);
  const get = async (p) => (await call(conn(settings), p, { signal })).json();
  if (settings.kind === 'sd') return (await get('/sdapi/v1/sd-models')).map((m) => m.title).filter(Boolean);
  const all = (await get('/models')).data ?? [];
  const draws = settings.kind === 'openrouter' || all.some((m) => m.architecture?.output_modalities)
    ? all.filter((m) => m.architecture?.output_modalities?.includes('image'))
    : all.filter((m) => /image|dall|imagen|flux|diffusion/i.test(m.id));
  return (draws.length ? draws : all).map((m) => m.id).sort();
}
