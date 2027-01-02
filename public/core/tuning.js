// Lines the user marked as sounding right or wrong, kept with the character they belong to.
const KEEP = 12;
// Only the spoken words are kept, unless the line is nothing but action.
export const spoken = (text) => {
  const all = String(text ?? '').replace(/\s+/g, ' ').trim();
  return (all.replace(/\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim() || all).slice(0, 300);
};

export function cleanTuning(t) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const good = list(t?.good).map((x) => (typeof x === 'string' ? spoken(x) : '')).filter(Boolean).slice(-KEEP);
  const bad = list(t?.bad).map((x) => ({ text: typeof x?.text === 'string' ? spoken(x.text) : '', better: typeof x?.better === 'string' ? spoken(x.better) : '' })).filter((x) => x.text).slice(-KEEP);
  return good.length || bad.length ? { good, bad } : null;
}

// verdict: 'good', 'bad', or anything else to forget the line
export function tune(old, text, verdict, better = '') {
  const line = spoken(text);
  const t = { good: (old?.good ?? []).filter((x) => x !== line), bad: (old?.bad ?? []).filter((x) => x.text !== line) };
  if (verdict === 'good') t.good.push(line);
  if (verdict === 'bad') t.bad.push({ text: line, better });
  return cleanTuning(t);
}

export function tuningText(t) {
  if (!t) return '';
  return [
    t.good?.length && `The user says these lines sound exactly right. Match how they sound, without reusing them:\n${t.good.map((x) => `- ${x}`).join('\n')}`,
    t.bad?.length && `The user says these sound wrong. Never talk like this:\n${t.bad.map((x) => `- ${x.text}${x.better ? `\n  They would say: ${x.better}` : ''}`).join('\n')}`,
  ].filter(Boolean).join('\n');
}
