// Turns a recording into text with an OpenAI-style transcription service.
import { call, ProviderError } from './providers.js';
import { fromBase64 } from './cards.js';

export async function transcribe(settings, { audio, type, lang }) {
  const kind = String(type ?? '').split(';')[0];
  const ext = { 'audio/webm': 'webm', 'audio/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' }[kind];
  if (!ext || !audio) throw new ProviderError('That recording could not be used.');
  const form = new FormData();
  form.append('file', new Blob([fromBase64(audio)], { type: kind }), `speech.${ext}`);
  form.append('model', settings.model || 'whisper-1');
  if (/^[a-z]{2}$/.test(lang ?? '')) form.append('language', lang);
  const res = await call({ ...settings, kind: 'openai' }, '/audio/transcriptions', { form, signal: AbortSignal.timeout(60000) });
  return String((await res.json()).text ?? '').trim();
}
