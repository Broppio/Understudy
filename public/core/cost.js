// Works out roughly what requests cost. Prices are US dollars per million tokens.
import { isLocal } from './providers.js';

// [model, input, output, cached input]
const ANTHROPIC = [
  [/(fable|mythos)-5-2/, 8, 40, 0.2], [/(fable|mythos)-5-1/, 10, 50, 0.25], [/(fable|mythos)-5/, 10, 50, 1],
  [/opus-5-[56]/, 4, 20, 0.2], [/opus-(5|4-[678])/, 5, 25, 0.5],
  [/sonnet-5-[56]/, 2, 10, 0.1], [/sonnet-5/, 2, 10, 0.2], [/sonnet-4-6/, 3, 15, 0.3],
  [/haiku-5-5/, 0.1, 0.5, 0.01], [/haiku-4-5/, 1, 5, 0.1],
];

export function priceOf(conn, input = 0) {
  if (conn.priceIn != null || conn.priceOut != null) return { in: conn.priceIn ?? 0, out: conn.priceOut ?? 0, cached: conn.priceIn ?? 0 };
  const p = conn.kind === 'anthropic' && ANTHROPIC.find(([m]) => m.test(conn.model));
  if (!p) return isLocal(conn) ? { in: 0, out: 0, cached: 0 } : null;
  const k = /haiku-5-5/.test(conn.model) && input > 100000 ? 5 : 1; // long prompts cost more on this one
  return { in: p[1] * k, out: p[2] * k, cached: p[3] * k };
}

// u: {input, cacheRead, cacheWrite, output, cost?}. Returns null when the price is not known.
export function costOf(conn, u) {
  if (Number.isFinite(u.cost)) return u.cost; // some services say exactly
  const p = priceOf(conn, u.input + u.cacheRead + u.cacheWrite);
  return p && (u.input * p.in + u.cacheWrite * p.in * (conn.kind === 'anthropic' ? 1.25 : 1) + u.cacheRead * p.cached + u.output * p.out) / 1e6;
}

export const blank = () => ({ requests: 0, input: 0, output: 0, cost: 0, unpriced: 0, pictures: 0, recordings: 0 });
export function tally(old, conn, u) {
  const t = { ...blank(), ...old };
  const cost = costOf(conn, u);
  t.requests++;
  t.input += u.input + u.cacheRead + u.cacheWrite;
  t.output += u.output;
  if (cost == null) t.unpriced++; else t.cost += cost;
  t.last = cost;
  return t;
}
