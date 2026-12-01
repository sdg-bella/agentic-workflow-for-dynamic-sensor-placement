const E = require('../webapp/engine.js');
function knn(d, k) { const N = d.n; const adj = Array.from({ length: N }, () => new Map());
  for (let a = 0; a < N; a++) { const l = []; for (let b = 0; b < N; b++) if (b !== a) l.push([b, Math.hypot(d.coords[a][0] - d.coords[b][0], d.coords[a][1] - d.coords[b][1])]); l.sort((x, y) => x[1] - y[1]); l.slice(0, k).forEach(([b, w]) => { adj[a].set(b, w); adj[b].set(a, w); }); }
  return adj.map(m => Array.from(m.entries())); }
function grid4(W, H) { const n = W * H, A = Array.from({ length: n }, () => []); for (let i = 0; i < n; i++) { const r = Math.floor(i / W), c = i % W; if (c + 1 < W) { A[i].push([i + 1, 1]); A[i + 1].push([i, 1]); } if (r + 1 < H) { A[i].push([i + W, 1]); A[i + W].push([i, 1]); } } return A; }
function sub(d, A, nsel) { const seen = new Set([0]), q = [0], ch = []; let h = 0; while (h < q.length && ch.length < nsel) { const u = q[h++]; ch.push(u); A[u].slice().sort((a, b) => a[1] - b[1] || a[0] - b[0]).forEach(([v]) => { if (!seen.has(v)) { seen.add(v); q.push(v); } }); }
  const loc = new Map(ch.map((g, i) => [g, i])); const sadj = ch.map(g => A[g].filter(([v]) => loc.has(v)).map(([v, w]) => [loc.get(v), w])); const n = ch.length; const X = new Float64Array(d.T * n); for (let t = 0; t < d.T; t++) for (let i = 0; i < n; i++) X[t * n + i] = d.X[t * d.n + ch[i]]; return { X, n, D: E.allPairs(sadj, n, false), nb: sadj.map(a => a.map(x => x[0])) }; }
const cases = [['traffic', 48, 4, d => knn(d, 3)], ['ocean', 60, 3, d => grid4(8, 6)], ['regimes', 48, 3, d => Array.from({ length: d.n }, (_, i) => [i > 0 ? [i - 1, 1] : null, i < d.n - 1 ? [i + 1, 1] : null].filter(Boolean))]];
for (const [kind, q, K, g] of cases) {
  const d = E.demo(kind); const s = sub(d, g(d), 25);
  for (const buffer of ['triangle', 'direct']) {
    const t0 = Date.now();
    const res = E.run({ X: s.X, T: d.T, n: s.n, D: s.D, neighbors: s.nb, gapBefore: null, cfg: { q, K, m: 2, center: 'raw', split: { train: .5, tune: .1, cal: .2 }, prospective: true, models: ['persistence', 'ridge', 'graph', 'subspace', 'grassmann'], lags: 3, alpha: .1, calib: 'split', buffer, maxTransitions: 1e9 } });
    const ra = res.retro.all, rt = res.retro.test;
    console.log(`${kind} ${buffer} n=${s.n} T=${d.T} secs=${((Date.now() - t0) / 1000).toFixed(1)} retroAll elig ${ra.eligible}/${ra.usable} nontriv ${ra.nontrivial} moved ${ra.movedAll} viol ${ra.viol} sharp ${ra.sharp} medGapRatio ${ra.medGapRatio.toFixed(2)} | test elig ${rt.eligible}/${rt.usable} nontriv ${rt.nontrivial} moved ${rt.movedAll}`);
    for (const k of res.modelKeys) { const m = res.summaries[k], p = m.pred; console.log(`   ${k.padEnd(11)} rmse ${m.meanRmse.toFixed(3)} medEQ ${m.medEQ.toFixed(4)} zeta ${m.zeta.toFixed(4)} cov ${m.covered}/${m.nTest} issued ${m.issued} nontriv ${m.nontrivial} fail ${m.failures} extra ${m.medExtra} | setFree ${p.freeHit} setRad ${p.conHit} caught ${p.tp}/${p.moved} falseAl ${p.predMoved - p.tp} nom ${p.nomEligible} nomCov ${p.nomCover} changed ${p.conChanged} ${res.models[k].info}`); }
  }
}
