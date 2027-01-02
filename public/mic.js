// Microphone input. Uses a connected speech service if there is one, otherwise the browser's own.
import { h, api, state, toast, standalone } from './ui.js';

const NO_MIC = 'Your browser will not let this page use the microphone. Use the microphone key on your keyboard instead.';
const WHY = {
  'not-allowed': 'The microphone is blocked. Allow it for this page in your browser settings.',
  'service-not-allowed': standalone ? 'The iPhone does not offer speech recognition to Home Screen apps. Connect a speech service in Settings, or use the microphone key on your keyboard.' : 'This browser will not turn speech into text. Connect a speech service in Settings.',
  'audio-capture': 'No microphone was found.', network: 'Speech recognition could not reach the internet.',
};
const Browser = window.SpeechRecognition ?? window.webkitSpeechRecognition;

// Each returns a function that stops listening. `heard` gets the text so far; `done` is called once at the end.
function withBrowser(heard, done) {
  const r = new Browser();
  r.lang = navigator.language;
  r.continuous = true;
  r.interimResults = true;
  let problem;
  r.onresult = (e) => heard([...e.results].map((x) => x[0].transcript.trim()).filter(Boolean).join(' '));
  r.onerror = (e) => { if (!['no-speech', 'aborted'].includes(e.error)) problem = WHY[e.error] ?? 'Speech recognition stopped working. Try again.'; };
  r.onend = () => done(problem);
  r.start();
  return () => r.stop();
}

async function withService(heard, done, chatId, busy) {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  const type = ['audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t));
  const rec = new MediaRecorder(mic, type && { mimeType: type });
  const parts = [];
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const limit = setTimeout(() => rec.state !== 'inactive' && rec.stop(), 120000);
  rec.onstop = async () => {
    clearTimeout(limit);
    mic.getTracks().forEach((t) => t.stop());
    busy();
    try {
      const blob = new Blob(parts, { type: rec.mimeType });
      const audio = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1)); r.onerror = no; r.readAsDataURL(blob); });
      const { text } = await api('POST', 'transcribe', { audio, type: blob.type, lang: navigator.language.slice(0, 2), chatId });
      if (text) heard(text); else toast('No speech was heard');
      done();
    } catch (e) { done(e.message); }
  };
  rec.start();
  return () => rec.state !== 'inactive' && rec.stop();
}

// A button that adds what you say to a text box.
export function micButton(box, chatId) {
  let stop = null;
  const show = (label, on = false) => { b.textContent = label; b.setAttribute('aria-pressed', String(on)); };
  const b = h('button', { type: 'button', class: 'btn mic', 'aria-pressed': 'false', onclick: async () => {
    if (stop) return stop();
    const before = box.value.trimEnd();
    const heard = (t) => { box.value = before ? `${before} ${t}` : t; box.dispatchEvent(new Event('input')); };
    const done = (problem) => { stop = null; b.disabled = false; show('Speak'); if (problem) toast(problem); };
    const service = state.settings.speech && navigator.mediaDevices && window.MediaRecorder;
    if (!service && (!Browser || !isSecureContext)) return toast(isSecureContext ? 'This browser cannot turn speech into text. Connect a speech service in Settings, or use the microphone key on your keyboard.' : NO_MIC);
    stop = () => {};
    show('Stop listening', true);
    try { stop = service ? await withService(heard, done, chatId, () => { b.disabled = true; show('Writing it down'); }) : withBrowser(heard, done); } catch (e) { done(e.name === 'NotAllowedError' ? WHY['not-allowed'] : e.name === 'NotFoundError' ? WHY['audio-capture'] : e.message); }
  } }, 'Speak');
  b.end = () => stop?.();
  return b;
}
