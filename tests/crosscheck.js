// Recompute every transition with the browser engine and compare with the Python pipeline's transitions.csv
const E = require('../webapp/engine.js'); const fs = require('fs');
const d = E.demo('traffic'); const N = d.n;
const adj = Array.from({ length: N }, () => new Map());
for (let a = 0; a < N; a++) { const l = []; for (let b = 0; b < N; b++) if (b !== a) l.push([b, Math.hypot(d.coords[a][0] - d.coords[b][0], d.coords[a][1] - d.coords[b][1])]); l.sort((x, y) => x[1] - y[1]); l.slice(0, 3).forEach(([b, w]) => { const set = (u, v) => { const c = adj[u].get(v); if (c == null || w < c) adj[u].set(v, w); }; set(a, b); set(b, a); }); }
const A = adj.map(m => Array.from(m.entries()).sort((x, y) => x[0] - y[0]));
const seen = new Set([0]), q0 = [0], ch = []; let h = 0;
while (h < q0.length && ch.length < 25) { const u = q0[h++]; ch.push(u); A[u].slice().sort((a, b) => a[1] - b[1] || a[0] - b[0]).forEach(([v]) => { if (!seen.has(v)) { seen.add(v); q0.push(v); } }); }
const loc = new Map(ch.map((g, i) => [g, i])); const sadj = ch.map(g => A[g].filter(([v]) => loc.has(v)).map(([v, w]) => [loc.get(v), w]));
const n = 25, X = new Float64Array(d.T * n); for (let t = 0; t < d.T; t++) for (let i = 0; i < n; i++) X[t * n + i] = +d.X[t * N + ch[i]].toFixed(4);
const D = E.allPairs(sadj, n, false);
const gap = new Uint8Array(d.T);
const res = E.run({ X, T: d.T, n, D, neighbors: [], gapBefore: gap, cfg: { q: 48, K: 4, m: 2, center: 'raw', split: { train: .5, tune: .1, cal: .2 }, prospective: false, maxTransitions: 1e9 } });
const js = new Map(res.recs.map(r => [r.t, r]));
const lines = fs.readFileSync('' + (process.argv[2] || 'tests/run_traffic/transitions.csv') + '', 'utf8').trim().split('\n'); const hd = lines[0].split(',');
const col = k => hd.indexOf(k); let cmp = 0, maxRho = 0, agreeElig = 0, agreeP = 0, agreeAct = 0, agreeSet = 0, viol = 0;
const names = ch.map(g => d.names[g]);
for (const ln of lines.slice(1)) {
  const c = ln.split(','); const t = +c[col('t')]; const r = js.get(t); if (!r) continue; cmp++;
  maxRho = Math.max(maxRho, Math.abs(r.rho - +c[col('rho')]));
  const el = c[col('eligible')] === 'True'; if (el === r.eligible) agreeElig++;
  const pc = c[col('Pcert')]; if ((!el && !r.eligible) || (+pc === r.Pcert)) agreeP++;
  if (+c[col('Pact')] === r.Pact) agreeAct++;
  const C = E.combos(n, 2); const s = [C[2 * r.ref], C[2 * r.ref + 1]].map(i => names[i]).join('|'); if (s === c[col('S_t')]) agreeSet++;
  if (r.viol) viol++;
}
console.log(JSON.stringify({ compared: cmp, max_abs_rho_diff: maxRho, eligible_agree: agreeElig, Pcert_agree: agreeP, Pact_agree: agreeAct, S_star_agree: agreeSet, js_violations: viol }));
