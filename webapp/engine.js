/* Movement-certificate engine.
   Retrospective certificate (Paper 1, Thm 3.4) and forecast-assisted
   prospective certificate (Paper 2, Thm 3.1). Runs in a Web Worker or in Node. */
(function (root) {
'use strict';

const Eng = {};

/* ---------------- small utilities ---------------- */
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  let u = 0; while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}
function median(a) { return quantile(a, 0.5); }
function quantile(arr, p) {
  const a = arr.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return NaN;
  const h = (a.length - 1) * p, lo = Math.floor(h), hi = Math.ceil(h);
  return a[lo] + (a[hi] - a[lo]) * (h - lo);
}
/* finite-sample split-conformal quantile: the ceil((n+1)(1-alpha))-th smallest */
function conformalQuantile(errs, alpha) {
  const a = errs.filter(Number.isFinite).slice().sort((x, y) => x - y);
  const n = a.length;
  if (alpha <= 0) return Infinity;
  if (alpha >= 1) return 0;
  const k = Math.ceil((n + 1) * (1 - alpha));
  if (k > n || n === 0) return Infinity;
  return a[Math.max(0, k - 1)];
}
Eng.mulberry32 = mulberry32; Eng.gauss = gauss; Eng.median = median;
Eng.quantile = quantile; Eng.conformalQuantile = conformalQuantile;

/* ---------------- linear algebra ---------------- */
/* Cyclic Jacobi for a symmetric n x n matrix (row-major Float64Array).
   warm: optional orthogonal basis (row-major, columns are vectors) close to
   the eigenbasis; the iteration then starts from W^T A W, which is nearly diagonal. */
function symEig(Ain, n, warm) {
  let A, V;
  if (warm) {
    const T = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) {
      let s = 0; for (let j = 0; j < n; j++) s += Ain[i * n + j] * warm[j * n + k];
      T[i * n + k] = s;
    }
    A = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let k = i; k < n; k++) {
      let s = 0; for (let j = 0; j < n; j++) s += warm[j * n + i] * T[j * n + k];
      A[i * n + k] = s; A[k * n + i] = s;
    }
    V = Float64Array.from(warm);
  } else {
    A = Float64Array.from(Ain);
    V = new Float64Array(n * n); for (let i = 0; i < n; i++) V[i * n + i] = 1;
  }
  let total = 0; for (let i = 0; i < n * n; i++) total += A[i] * A[i];
  for (let sweep = 0; sweep < 80; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p * n + q] * A[p * n + q];
    if (off <= 1e-30 * total || off === 0) break;
    for (let p = 0; p < n - 1; p++) for (let q = p + 1; q < n; q++) {
      const apq = A[p * n + q];
      if (Math.abs(apq) < 1e-300) continue;
      const app = A[p * n + p], aqq = A[q * n + q];
      const theta = (aqq - app) / (2 * apq);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) {
        const akp = A[k * n + p], akq = A[k * n + q];
        A[k * n + p] = c * akp - s * akq; A[k * n + q] = s * akp + c * akq;
      }
      for (let k = 0; k < n; k++) {
        const apk = A[p * n + k], aqk = A[q * n + k];
        A[p * n + k] = c * apk - s * aqk; A[q * n + k] = s * apk + c * aqk;
      }
      A[p * n + q] = 0; A[q * n + p] = 0;
      for (let k = 0; k < n; k++) {
        const vkp = V[k * n + p], vkq = V[k * n + q];
        V[k * n + p] = c * vkp - s * vkq; V[k * n + q] = s * vkp + c * vkq;
      }
    }
  }
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => A[b * n + b] - A[a * n + a]);
  const vals = new Float64Array(n), vecs = new Float64Array(n * n);
  idx.forEach((src, dst) => {
    vals[dst] = A[src * n + src];
    for (let k = 0; k < n; k++) vecs[k * n + dst] = V[k * n + src];
  });
  return { vals, vecs };
}
Eng.symEig = symEig;

/* first K columns of a row-major n x n basis -> n x K */
function leadCols(vecs, n, K) {
  const V = new Float64Array(n * K);
  for (let i = 0; i < n; i++) for (let k = 0; k < K; k++) V[i * K + k] = vecs[i * n + k];
  return V;
}
/* ||P_a - P_b||_2 for equal-rank orthogonal projectors = ||(I - Va Va^T) Vb||_2 (sine of largest principal angle) */
function projDist(Va, Vb, n, K) {
  const M = new Float64Array(K * K);
  for (let a = 0; a < K; a++) for (let b = 0; b < K; b++) {
    let s = 0; for (let i = 0; i < n; i++) s += Va[i * K + a] * Vb[i * K + b];
    M[a * K + b] = s;
  }
  const R = new Float64Array(n * K);
  for (let i = 0; i < n; i++) for (let b = 0; b < K; b++) {
    let s = Vb[i * K + b];
    for (let a = 0; a < K; a++) s -= Va[i * K + a] * M[a * K + b];
    R[i * K + b] = s;
  }
  const RtR = new Float64Array(K * K);
  for (let a = 0; a < K; a++) for (let b = a; b < K; b++) {
    let s = 0; for (let i = 0; i < n; i++) s += R[i * K + a] * R[i * K + b];
    RtR[a * K + b] = s; RtR[b * K + a] = s;
  }
  const e = symEig(RtR, K);
  return Math.min(1, Math.sqrt(Math.max(0, e.vals[0])));
}
Eng.projDist = projDist;

function projector(V, n, K) {
  const Q = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
    let s = 0; for (let k = 0; k < K; k++) s += V[i * K + k] * V[j * K + k];
    Q[i * n + j] = s; Q[j * n + i] = s;
  }
  return Q;
}
Eng.projector = projector;

function orthonormalize(V, n, K) {
  const U = Float64Array.from(V);
  for (let k = 0; k < K; k++) {
    for (let pass = 0; pass < 2; pass++) for (let j = 0; j < k; j++) {
      let d = 0; for (let i = 0; i < n; i++) d += U[i * K + k] * U[i * K + j];
      for (let i = 0; i < n; i++) U[i * K + k] -= d * U[i * K + j];
    }
    let nr = 0; for (let i = 0; i < n; i++) nr += U[i * K + k] * U[i * K + k];
    nr = Math.sqrt(nr) || 1;
    for (let i = 0; i < n; i++) U[i * K + k] /= nr;
  }
  return U;
}

function invSmall(M, K) {
  const A = Float64Array.from(M), I = new Float64Array(K * K);
  for (let i = 0; i < K; i++) I[i * K + i] = 1;
  for (let c = 0; c < K; c++) {
    let piv = c; for (let r = c + 1; r < K; r++) if (Math.abs(A[r * K + c]) > Math.abs(A[piv * K + c])) piv = r;
    if (Math.abs(A[piv * K + c]) < 1e-12) return null;
    for (let j = 0; j < K; j++) { let t = A[c * K + j]; A[c * K + j] = A[piv * K + j]; A[piv * K + j] = t; t = I[c * K + j]; I[c * K + j] = I[piv * K + j]; I[piv * K + j] = t; }
    const d = A[c * K + c];
    for (let j = 0; j < K; j++) { A[c * K + j] /= d; I[c * K + j] /= d; }
    for (let r = 0; r < K; r++) if (r !== c) {
      const f = A[r * K + c];
      if (f) for (let j = 0; j < K; j++) { A[r * K + j] -= f * A[c * K + j]; I[r * K + j] -= f * I[c * K + j]; }
    }
  }
  return I;
}
/* thin SVD of an n x K matrix via the K x K Gram */
function thinSVD(L, n, K) {
  const G = new Float64Array(K * K);
  for (let a = 0; a < K; a++) for (let b = a; b < K; b++) {
    let s = 0; for (let i = 0; i < n; i++) s += L[i * K + a] * L[i * K + b];
    G[a * K + b] = s; G[b * K + a] = s;
  }
  const e = symEig(G, K);
  const sig = Array.from(e.vals, v => Math.sqrt(Math.max(0, v)));
  const W = e.vecs; // K x K, columns
  const U = new Float64Array(n * K);
  for (let k = 0; k < K; k++) {
    if (sig[k] < 1e-13) continue;
    for (let i = 0; i < n; i++) {
      let s = 0; for (let b = 0; b < K; b++) s += L[i * K + b] * W[b * K + k];
      U[i * K + k] = s / sig[k];
    }
  }
  return { U, sig, W };
}
/* Grassmann geodesic step: from U0 (time t-1) to U1 (time t), continue by fraction beta past U1. */
function grassmannExtrapolate(U0, U1, n, K, beta) {
  if (beta === 0) return U1;
  // Log_{U1}(U0): tangent at U1 pointing toward U0; we step in the opposite direction
  const M = new Float64Array(K * K);
  for (let a = 0; a < K; a++) for (let b = 0; b < K; b++) {
    let s = 0; for (let i = 0; i < n; i++) s += U1[i * K + a] * U0[i * K + b];
    M[a * K + b] = s;
  }
  const Mi = invSmall(M, K);
  if (!Mi) return null;
  const L = new Float64Array(n * K);
  for (let i = 0; i < n; i++) for (let b = 0; b < K; b++) {
    let s = U0[i * K + b];
    for (let a = 0; a < K; a++) s -= U1[i * K + a] * M[a * K + b];
    L[i * K + b] = s;
  }
  const L2 = new Float64Array(n * K);
  for (let i = 0; i < n; i++) for (let b = 0; b < K; b++) {
    let s = 0; for (let c = 0; c < K; c++) s += L[i * K + c] * Mi[c * K + b];
    L2[i * K + b] = s;
  }
  const { U, sig, W } = thinSVD(L2, n, K);
  // Exp_{U1}(-beta * U atan(sig) W^T)
  const th = sig.map(s => -beta * Math.atan(s));
  const out = new Float64Array(n * K);
  for (let i = 0; i < n; i++) for (let b = 0; b < K; b++) {
    let s = 0;
    for (let k = 0; k < K; k++) {
      let u1w = 0; for (let a = 0; a < K; a++) u1w += U1[i * K + a] * W[a * K + k];
      s += (u1w * Math.cos(th[k]) + U[i * K + k] * Math.sin(th[k])) * W[b * K + k];
    }
    out[i * K + b] = s;
  }
  return orthonormalize(out, n, K);
}
Eng.grassmannExtrapolate = grassmannExtrapolate;

function cholSolve(A, d, B, nrhs) { // A d x d SPD (row-major), B d x nrhs -> X
  const L = new Float64Array(d * d);
  for (let i = 0; i < d; i++) for (let j = 0; j <= i; j++) {
    let s = A[i * d + j];
    for (let k = 0; k < j; k++) s -= L[i * d + k] * L[j * d + k];
    if (i === j) L[i * d + i] = Math.sqrt(Math.max(s, 1e-300));
    else L[i * d + j] = s / L[j * d + j];
  }
  const X = Float64Array.from(B);
  for (let r = 0; r < nrhs; r++) {
    for (let i = 0; i < d; i++) { let s = X[i * nrhs + r]; for (let k = 0; k < i; k++) s -= L[i * d + k] * X[k * nrhs + r]; X[i * nrhs + r] = s / L[i * d + i]; }
    for (let i = d - 1; i >= 0; i--) { let s = X[i * nrhs + r]; for (let k = i + 1; k < d; k++) s -= L[k * d + i] * X[k * nrhs + r]; X[i * nrhs + r] = s / L[i * d + i]; }
  }
  return X;
}

/* ---------------- combinatorics & geometry ---------------- */
function combos(n, m) {
  const out = [];
  const c = Array.from({ length: m }, (_, i) => i);
  while (true) {
    out.push(...c);
    let i = m - 1;
    while (i >= 0 && c[i] === n - m + i) i--;
    if (i < 0) break;
    c[i]++;
    for (let j = i + 1; j < m; j++) c[j] = c[j - 1] + 1;
  }
  return Int32Array.from(out);
}
function nChooseK(n, k) { let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return Math.round(r); }
function perms(m) {
  if (m === 1) return [[0]];
  const out = [];
  perms(m - 1).forEach(p => { for (let i = 0; i <= p.length; i++) out.push([...p.slice(0, i), m - 1, ...p.slice(i)]); });
  return out;
}
Eng.combos = combos; Eng.nChooseK = nChooseK;

/* all-pairs shortest paths; adj: array of arrays of [j, w] */
function allPairs(adj, n, weighted) {
  const D = new Float64Array(n * n).fill(Infinity);
  for (let s = 0; s < n; s++) {
    D[s * n + s] = 0;
    if (!weighted) {
      const qd = [s]; let h = 0;
      while (h < qd.length) { const u = qd[h++]; for (const [v] of adj[u]) if (D[s * n + v] === Infinity) { D[s * n + v] = D[s * n + u] + 1; qd.push(v); } }
    } else {
      const done = new Uint8Array(n);
      for (let it = 0; it < n; it++) {
        let u = -1, best = Infinity;
        for (let v = 0; v < n; v++) if (!done[v] && D[s * n + v] < best) { best = D[s * n + v]; u = v; }
        if (u < 0) break; done[u] = 1;
        for (const [v, w] of adj[u]) if (D[s * n + u] + w < D[s * n + v]) D[s * n + v] = D[s * n + u] + w;
      }
    }
  }
  return D;
}
Eng.allPairs = allPairs;

/* ---------------- D-optimal objective ---------------- */
function det3(a, b, c, d, e, f) { // [[a,b,c],[b,d,e],[c,e,f]]
  return a * (d * f - e * e) - b * (b * f - e * c) + c * (b * e - d * c);
}
function objectiveAll(Q, n, C, m) {
  const nc = C.length / m, F = new Float64Array(nc);
  for (let s = 0; s < nc; s++) {
    let det;
    if (m === 1) det = Q[C[s] * n + C[s]];
    else if (m === 2) { const i = C[2 * s], j = C[2 * s + 1]; det = Q[i * n + i] * Q[j * n + j] - Q[i * n + j] * Q[i * n + j]; }
    else if (m === 3) {
      const i = C[3 * s], j = C[3 * s + 1], k = C[3 * s + 2];
      det = det3(Q[i * n + i], Q[i * n + j], Q[i * n + k], Q[j * n + j], Q[j * n + k], Q[k * n + k]);
    } else {
      const sub = subMatrix(Q, n, C, m, s); det = 1;
      const e = symEig(sub, m); for (let t = 0; t < m; t++) det *= e.vals[t];
    }
    F[s] = det > 1e-13 ? Math.log(det) : -Infinity;
  }
  return F;
}
function subMatrix(Q, n, C, m, s) {
  const A = new Float64Array(m * m);
  for (let a = 0; a < m; a++) for (let b = 0; b < m; b++) A[a * m + b] = Q[C[m * s + a] * n + C[m * s + b]];
  return A;
}
Eng.objectiveAll = objectiveAll;

function argmaxSet(F, tolScale) {
  let best = -Infinity, bi = -1;
  for (let i = 0; i < F.length; i++) if (F[i] > best) { best = F[i]; bi = i; }
  const tol = 1e-9 + 1e-9 * Math.max(1, Math.abs(best)) * (tolScale || 1);
  const set = [];
  for (let i = 0; i < F.length; i++) if (F[i] >= best - tol) set.push(i);
  return { best, ref: bi, set };
}

function dmatchPair(D, n, C, m, s1, s2, P) {
  let best = Infinity;
  for (const p of P) {
    let mx = 0;
    for (let a = 0; a < m; a++) { const d = D[C[m * s1 + a] * n + C[m * s2 + p[a]]]; if (d > mx) mx = d; }
    if (mx < best) best = mx;
  }
  return best;
}

/* Everything about the time-t landscape that the certificate needs. */
function landscape(Q, n, C, m, D, P) {
  const F = objectiveAll(Q, n, C, m);
  const am = argmaxSet(F);
  const ref = am.ref, nc = F.length;
  const sub = subMatrix(Q, n, C, m, ref);
  const e = symEig(sub, m);
  const lam = e.vals[m - 1];
  let det = 1; for (let t = 0; t < m; t++) det *= e.vals[t];
  const dm = new Float64Array(nc);
  for (let s = 0; s < nc; s++) dm[s] = dmatchPair(D, n, C, m, ref, s, P);
  // distinct radii and the best objective strictly beyond each
  const radii = Array.from(new Set(Array.from(dm))).sort((a, b) => a - b);
  const bestAt = new Map(); radii.forEach(r => bestAt.set(r, -Infinity));
  for (let s = 0; s < nc; s++) if (F[s] > bestAt.get(dm[s])) bestAt.set(dm[s], F[s]);
  const beyond = new Float64Array(radii.length); // max F over dm > radii[j]
  let run = -Infinity;
  for (let j = radii.length - 1; j >= 0; j--) { beyond[j] = run; run = Math.max(run, bestAt.get(radii[j])); }
  const Fstar = F[ref];
  const margin = Array.from(beyond, b => { if (b === -Infinity) return Infinity; let g = Fstar - b; if (Math.abs(g) < 1e-10) g = 0; return g; });
  return { F, ref, Fstar, lam, det, dm, radii, margin, Pmax: radii[radii.length - 1], tieCount: am.set.length };
}
Eng.landscape = landscape;

/* Theorem 3.4 of Paper 1 with drift bound r */
function certificate(L, r, m) {
  const eta1 = 2 * m * r / L.lam;
  const eta2 = 2 * m * r * Math.exp(eta1) / L.det;
  const B = eta1 + eta2;
  const c1 = r <= L.lam / 2 + 1e-12;
  const c2 = r <= L.det * Math.exp(-eta1) / 2 + 1e-12;
  const Eidx = Math.max(2 * r / L.lam, 2 * r * Math.exp(eta1) / L.det);
  const eligible = c1 && c2 && Number.isFinite(r);
  let Pcert = NaN;
  if (eligible) {
    for (let j = 0; j < L.radii.length; j++) if (L.margin[j] > B) { Pcert = L.radii[j]; break; }
    if (Number.isNaN(Pcert)) Pcert = L.Pmax;
  }
  return { B, eta1, eta2, c1, c2, E: Eidx, eligible, Pcert, nontrivial: eligible && Pcert < L.Pmax };
}
Eng.certificate = certificate;

function actualMove(Lt, Fnext) {
  const am = argmaxSet(Fnext);
  let mx = 0;
  for (const s of am.set) mx = Math.max(mx, Lt.dm[s]);
  return { Pact: mx, set: am.set, ref: am.ref };
}

/* ---------------- windows ---------------- */
function windowGram(X, n, rows, xhat, center) {
  // rows: array of row indices; xhat optional extra row (Float64Array n)
  const G = new Float64Array(n * n);
  const mu = new Float64Array(n);
  const q = rows.length + (xhat ? 1 : 0);
  if (center) {
    for (const r of rows) for (let i = 0; i < n; i++) mu[i] += X[r * n + i];
    if (xhat) for (let i = 0; i < n; i++) mu[i] += xhat[i];
    for (let i = 0; i < n; i++) mu[i] /= q;
  }
  const add = (get) => {
    for (let i = 0; i < n; i++) { const xi = get(i) - mu[i]; if (!xi) continue; for (let j = i; j < n; j++) G[i * n + j] += xi * (get(j) - mu[j]); }
  };
  for (const r of rows) add(i => X[r * n + i]);
  if (xhat) add(i => xhat[i]);
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) G[i * n + j] = G[j * n + i];
  return G;
}
Eng.windowGram = windowGram;

/* ---------------- forecasters ---------------- */
function fitRidge(Phi, Y, d, k, lam) { // Phi rows x d, Y rows x k (arrays of Float64Array)
  const A = new Float64Array(d * d), B = new Float64Array(d * k);
  for (let r = 0; r < Phi.length; r++) {
    const f = Phi[r], y = Y[r];
    for (let i = 0; i < d; i++) { const fi = f[i]; if (!fi) continue; for (let j = i; j < d; j++) A[i * d + j] += fi * f[j]; for (let o = 0; o < k; o++) B[i * k + o] += fi * y[o]; }
  }
  let tr = 0; for (let i = 0; i < d; i++) tr += A[i * d + i];
  const reg = lam * (tr / d || 1);
  for (let i = 0; i < d; i++) { for (let j = 0; j < i; j++) A[i * d + j] = A[j * d + i]; A[i * d + i] += reg; }
  return cholSolve(A, d, B, k);
}

function buildForecasters(ctx) {
  const { X, n, T, runLen, trainEnd, tuneRange, cfg, mu, neighbors } = ctx;
  const L = Math.max(1, Math.min(cfg.lags, cfg.q));
  const lamGrid = [1e-4, 1e-3, 1e-2, 1e-1, 1];
  const trainTargets = [];
  for (let t1 = 1; t1 < trainEnd; t1++) if (runLen[t1] >= L + 1) trainTargets.push(t1);
  const cap = trainTargets.slice(-20000);
  const tuneTargets = [];
  for (let t1 = tuneRange[0]; t1 < tuneRange[1]; t1++) if (runLen[t1] >= L + 1) tuneTargets.push(t1);
  const tuneSample = tuneTargets.filter((_, i) => i % Math.max(1, Math.floor(tuneTargets.length / 800)) === 0);
  const out = {};
  const pickLambda = (fit, predict) => {
    if (!tuneSample.length) return { lam: 1e-2, W: fit(1e-2) };
    let best = null;
    for (const lam of lamGrid) {
      const W = fit(lam); let se = 0, cnt = 0;
      for (const t1 of tuneSample) { const p = predict(W, t1 - 1); for (let i = 0; i < n; i++) { const e = p[i] - X[t1 * n + i]; se += e * e; cnt++; } }
      const mse = se / cnt;
      if (!best || mse < best.mse) best = { lam, W, mse };
    }
    return best;
  };
  const xc = (r, i) => X[r * n + i] - mu[i];

  out.persistence = { label: 'Persistence', kind: 'signal', predict: t => X.slice(t * n, t * n + n), info: 'x̂(t+1) = x(t)' };

  if (cfg.seasonPeriod > 1) {
    const p = cfg.seasonPeriod;
    out.seasonal = {
      label: 'Seasonal naive', kind: 'signal', info: 'x̂(t+1) = x(t+1−' + p + ')',
      predict: t => {
        const r = t + 1 - p;
        if (r >= 0 && runLen[r] >= 1) return X.slice(r * n, r * n + n);
        return X.slice(t * n, t * n + n);
      }
    };
  }

  if (cfg.models.includes('ridge')) {
    const d = L + 1;
    const featNode = (t, v) => { const f = new Float64Array(d); for (let l = 0; l < L; l++) f[l] = xc(t - l, v); f[L] = 1; return f; };
    const fit = lam => { const Ws = []; for (let v = 0; v < n; v++) { const Phi = [], Y = []; for (const t1 of cap) { Phi.push(featNode(t1 - 1, v)); Y.push([xc(t1, v)]); } Ws.push(fitRidge(Phi, Y, d, 1, lam)); } return Ws; };
    const predict = (Ws, t) => { const p = new Float64Array(n); for (let v = 0; v < n; v++) { const f = featNode(t, v); let s = 0; for (let i = 0; i < d; i++) s += f[i] * Ws[v][i]; p[v] = s + mu[v]; } return p; };
    const b = pickLambda(fit, predict);
    out.ridge = { label: 'Per-node ridge AR(' + L + ')', kind: 'signal', info: 'λ=' + b.lam, predict: t => predict(b.W, t) };
  }
  if (cfg.models.includes('graph')) {
    const d = 2 * L + 1;
    const featNode = (t, v) => {
      const f = new Float64Array(d); const nb = neighbors[v];
      for (let l = 0; l < L; l++) {
        f[l] = xc(t - l, v);
        let s = 0; for (const u of nb) s += xc(t - l, u); f[L + l] = nb.length ? s / nb.length : 0;
      }
      f[2 * L] = 1; return f;
    };
    const fit = lam => { const Ws = []; for (let v = 0; v < n; v++) { const Phi = [], Y = []; for (const t1 of cap) { Phi.push(featNode(t1 - 1, v)); Y.push([xc(t1, v)]); } Ws.push(fitRidge(Phi, Y, d, 1, lam)); } return Ws; };
    const predict = (Ws, t) => { const p = new Float64Array(n); for (let v = 0; v < n; v++) { const f = featNode(t, v); let s = 0; for (let i = 0; i < d; i++) s += f[i] * Ws[v][i]; p[v] = s + mu[v]; } return p; };
    const b = pickLambda(fit, predict);
    out.graph = { label: 'Graph ridge (own + neighbour lags)', kind: 'signal', info: 'λ=' + b.lam, predict: t => predict(b.W, t) };
  }
  if (cfg.models.includes('var')) {
    const p = Math.max(1, Math.min(cfg.varLags || 2, L));
    const d = n * p + 1;
    const feat = t => { const f = new Float64Array(d); for (let l = 0; l < p; l++) for (let i = 0; i < n; i++) f[l * n + i] = xc(t - l, i); f[n * p] = 1; return f; };
    const capV = cap.slice(-6000);
    const fit = lam => { const Phi = [], Y = []; for (const t1 of capV) { Phi.push(feat(t1 - 1)); const y = new Float64Array(n); for (let i = 0; i < n; i++) y[i] = xc(t1, i); Y.push(y); } return fitRidge(Phi, Y, d, n, lam); };
    const predict = (W, t) => { const f = feat(t); const out2 = new Float64Array(n); for (let o = 0; o < n; o++) { let s = 0; for (let i = 0; i < d; i++) s += f[i] * W[i * n + o]; out2[o] = s + mu[o]; } return out2; };
    const b = pickLambda(fit, predict);
    out.var = { label: 'Ridge VAR(' + p + ')', kind: 'signal', info: 'λ=' + b.lam, predict: t => predict(b.W, t) };
  }
  if (ctx.external) {
    out.external = {
      label: cfg.externalLabel || 'Uploaded forecast', kind: 'signal', info: 'user-supplied x̂',
      predict: t => { const r = t + 1; const row = ctx.external.slice(r * n, r * n + n); return row.every(Number.isFinite) ? row : null; }
    };
  }
  return out;
}

/* ---------------- main run ---------------- */
function prepare(X, T, n, cfg, gapBefore) {
  const runLen = new Int32Array(T);
  for (let t = 0; t < T; t++) {
    let ok = true; for (let i = 0; i < n; i++) if (!Number.isFinite(X[t * n + i])) { ok = false; break; }
    runLen[t] = ok ? ((t > 0 && !(gapBefore && gapBefore[t])) ? runLen[t - 1] + 1 : 1) : 0;
  }
  return runLen;
}

function run(input, progress) {
  const { X, T, n, cfg, D, neighbors, gapBefore, external } = input;
  const { q, K, m } = cfg;
  const C = combos(n, m), P = perms(m);
  const runLen = prepare(X, T, n, cfg, gapBefore);
  const center = cfg.center === 'center';
  // blocks by row index of the transition target t+1
  const fr = cfg.split; // {train, tune, cal}
  const b1 = Math.floor(T * fr.train), b2 = b1 + Math.floor(T * fr.tune), b3 = b2 + Math.floor(T * fr.cal);
  const blockOf = t1 => t1 < b1 ? 0 : t1 < b2 ? 1 : t1 < b3 ? 2 : 3;
  const mu = new Float64Array(n); let cnt = 0;
  for (let t = 0; t < b1; t++) if (runLen[t] > 0) { cnt++; for (let i = 0; i < n; i++) mu[i] += X[t * n + i]; }
  for (let i = 0; i < n; i++) mu[i] = cnt ? mu[i] / cnt : 0;

  // candidate transitions t -> t+1 (need window t and t+1, i.e. runLen[t+1] >= q+1)
  const all = [];
  for (let t = q - 1; t + 1 < T; t++) if (runLen[t + 1] >= q + 1) all.push(t);
  const needed = cfg.prospective ? [1, 2, 3] : [0, 1, 2, 3];
  const byBlock = [[], [], [], []];
  all.forEach(t => byBlock[blockOf(t + 1)].push(t));
  const cap = cfg.maxTransitions || 4000;
  const sample = [];
  // retrospective uses every block; prospective needs tune (for selection), cal and test
  const share = cfg.prospective ? { 0: 0.15, 1: 0.15, 2: 0.3, 3: 0.4 } : { 0: 0.25, 1: 0.25, 2: 0.25, 3: 0.25 };
  const strides = [0, 0, 0, 0];
  for (let b = 0; b < 4; b++) {
    const list = byBlock[b];
    if (!list.length) continue;
    const allow = Math.max(50, Math.floor(cap * share[b]));
    const s = Math.max(1, Math.ceil(list.length / allow));
    strides[b] = s;
    for (let i = 0; i < list.length; i += s) sample.push(list[i]);
  }
  sample.sort((a, b) => a - b);
  void needed;

  // cache of window decompositions
  const cache = new Map();
  const rowsOf = t => { const r = []; for (let s = t - q + 1; s <= t; s++) r.push(s); return r; };
  const decomp = t => {
    if (cache.has(t)) return cache.get(t);
    const G = windowGram(X, n, rowsOf(t), null, center);
    const prev = cache.get(t - 1);
    const e = symEig(G, n, prev ? prev.vecs : null);
    const V = leadCols(e.vecs, n, K);
    const sv = Array.from(e.vals, v => Math.sqrt(Math.max(0, v)));
    const totalE = e.vals.reduce((a, b) => a + Math.max(0, b), 0);
    const expl = e.vals.slice(0, K).reduce((a, b) => a + Math.max(0, b), 0) / (totalE || 1);
    const d = { V, vecs: e.vecs, sv, expl, gapRatio: sv[K] > 0 ? sv[K - 1] / sv[K] : Infinity, Q: null, L: null };
    cache.set(t, d);
    if (cache.size > 64) { const k0 = cache.keys().next().value; cache.delete(k0); }
    return d;
  };
  const land = d => { if (!d.L) { d.Q = projector(d.V, n, K); d.L = landscape(d.Q, n, C, m, D, P); } return d.L; };

  // forecasters
  let models = {};
  const modelKeys = [];
  if (cfg.prospective) {
    models = buildForecasters({ X, n, T, runLen, trainEnd: b1, tuneRange: [b1, b2], cfg, mu, neighbors, external });
    for (const k of cfg.models) if (models[k]) modelKeys.push(k);
    if (cfg.models.includes('subspace')) {
      models.subspace = { label: 'Subspace persistence (Q̂ = Qt)', kind: 'subspace', info: 'reference: no subspace change' };
      modelKeys.push('subspace');
    }
    if (cfg.models.includes('grassmann')) {
      models.grassmann = { label: 'Grassmann geodesic extrapolation', kind: 'subspace', beta: cfg.grassBeta == null ? 'auto' : cfg.grassBeta };
      modelKeys.push('grassmann');
    }
  }

  const predictV = (key, t, dt) => {
    const M = models[key];
    if (M.kind === 'subspace') {
      if (key === 'subspace') return { V: dt.V, xhat: null };
      if (runLen[t] < q + 1) return { V: dt.V, xhat: null, fallback: true };
      const dp = decomp(t - 1);
      const V = grassmannExtrapolate(dp.V, dt.V, n, K, M.betaUsed);
      return V ? { V, xhat: null } : { V: dt.V, xhat: null, fallback: true };
    }
    let xhat = M.predict(t);
    let fallback = false;
    if (!xhat) { xhat = X.slice(t * n, t * n + n); fallback = true; }
    const rows = []; for (let s = t - q + 2; s <= t; s++) rows.push(s);
    const G = windowGram(X, n, rows, xhat, center);
    const e = symEig(G, n, dt.vecs);
    return { V: leadCols(e.vecs, n, K), xhat, fallback };
  };

  // choose Grassmann beta on tune block by median projector error
  if (models.grassmann) {
    const M = models.grassmann;
    if (M.beta === 'auto') {
      const tune = sample.filter(t => blockOf(t + 1) === 1 && runLen[t] >= q + 1).slice(0, 300);
      let best = { beta: 0.5, err: Infinity };
      for (const beta of [0.25, 0.5, 0.75, 1]) {
        M.betaUsed = beta;
        const errs = tune.map(t => { const dt = decomp(t), d1 = decomp(t + 1); const p = predictV('grassmann', t, dt); return projDist(p.V, d1.V, n, K); });
        const e = median(errs);
        if (e < best.err) best = { beta, err: e };
      }
      M.betaUsed = tune.length ? best.beta : 0.5;
    } else M.betaUsed = +M.beta;
    M.info = 'β=' + M.betaUsed;
  }

  const recs = [];
  const total = sample.length;
  for (let idx = 0; idx < total; idx++) {
    const t = sample[idx];
    const dt = decomp(t), d1 = decomp(t + 1);
    const Lt = land(dt), Lt1 = land(d1);
    const rho = projDist(dt.V, d1.V, n, K);
    const cert = certificate(Lt, rho, m);
    const act = actualMove(Lt, Lt1.F);
    const rec = {
      t, block: blockOf(t + 1), rho, lam: Lt.lam, det: Lt.det, B: cert.B, E: cert.E, c1: cert.c1, c2: cert.c2,
      eligible: cert.eligible, Pcert: cert.Pcert, Pact: act.Pact, Pmax: Lt.Pmax, nontrivial: cert.nontrivial,
      viol: cert.eligible && act.Pact > cert.Pcert + 1e-9, ref: Lt.ref, next: act.ref, ties: act.set.length,
      expl: dt.expl, gap: dt.gapRatio, radii: Lt.radii, models: {}
    };
    if (cfg.prospective && rec.block >= 1) {
      for (const key of modelKeys) {
        const p = predictV(key, t, dt);
        const rhoHat = projDist(dt.V, p.V, n, K);
        const eQ = projDist(p.V, d1.V, n, K);
        let sig = NaN;
        if (p.xhat) { let se = 0; for (let i = 0; i < n; i++) { const e = p.xhat[i] - X[(t + 1) * n + i]; se += e * e; } sig = Math.sqrt(se / n); }
        const op = predictOptimizer(p.V, n, K, C, m, Lt, Lt1, act);
        const nom = certificate(Lt, rhoHat, m);
        rec.models[key] = { rhoHat, eQ, sig, fb: !!p.fallback, op, nomElig: nom.eligible, Pnom: nom.Pcert };
      }
    }
    recs.push(rec);
    if (progress && (idx % 25 === 0)) progress(idx / total);
  }

  // calibration and prospective certificates on the test block
  const summaries = {};
  if (cfg.prospective) {
    for (const key of modelKeys) {
      // score: 'triangle' calibrates the projector forecast error e_Q (Paper 2, Thm 3.1);
      // 'direct' calibrates the one-sided drift residual rho - rhoHat, so that r = rhoHat + zeta >= rho on the covered event.
      const direct = cfg.buffer === 'direct';
      const score = (r, M) => direct ? r.rho - M.rhoHat : M.eQ;
      const calErr = recs.filter(r => r.block === 2 && r.models[key]).map(r => score(r, r.models[key]));
      const zetaSplit = conformalQuantile(calErr, cfg.alpha);
      let alphaT = cfg.alpha;
      const hist = calErr.slice(-(cfg.aciWindow || 500));
      for (const r of recs) {
        if (r.block !== 3 || !r.models[key]) continue;
        const M = r.models[key];
        let zeta;
        if (cfg.calib === 'aci') {
          zeta = alphaT <= 0 ? Infinity : alphaT >= 1 ? -Infinity : conformalQuantile(hist, alphaT);
          M.alphaT = alphaT;
        } else zeta = zetaSplit;
        M.zeta = zeta;
        M.rPred = Math.max(0, M.rhoHat + zeta);
        M.covered = direct ? r.rho <= M.rPred + 1e-15 : M.eQ <= zeta;
        if (Number.isFinite(M.rPred)) {
          const dt = decomp(r.t); const Lt = land(dt);
          const c = certificate(Lt, M.rPred, m);
          M.E = c.E; M.eligible = c.eligible; M.Ppcert = c.Pcert; M.nontrivial = c.nontrivial; M.Bp = c.B;
          M.fail = c.eligible && r.Pact > c.Pcert + 1e-9;
          applyBall(r, M);
        } else { M.E = Infinity; M.eligible = false; M.Ppcert = NaN; M.nontrivial = false; M.fail = false; applyBall(r, M); }
        if (cfg.calib === 'aci') {
          const err = M.covered ? 0 : 1;
          alphaT = alphaT + (cfg.aciGamma || 0.005) * (cfg.alpha - err);
          hist.push(score(r, M)); if (hist.length > (cfg.aciWindow || 500)) hist.shift();
        }
      }
      summaries[key] = summarizeModel(recs.filter(r => r.block === 3 && r.models[key]), key, zetaSplit, calErr.length);
      summaries[key].pred = summarizePrediction(recs.filter(r => r.block === 3 && r.models[key]), key);
    }
  }
  const modelsOut = {};
  for (const k of modelKeys) modelsOut[k] = { label: models[k].label, kind: models[k].kind, info: models[k].info || '' };
  if (progress) progress(1);
  return {
    recs, summaries, models: modelsOut, modelKeys, combosCount: C.length,
    blocks: { b1, b2, b3, T }, strides, nAll: all.length, byBlockCounts: byBlock.map(b => b.length),
    retro: { all: summarizeRetro(recs), test: summarizeRetro(recs.filter(r => r.block === 3)) }
  };
}
Eng.run = run;

/* Forecast-driven optimizer prediction.
   Free: argmax of the forecast objective F^(S) = log det Q^(t+1)_SS over all m-subsets.
   Ball-constrained: the same argmax restricted to configurations within radius R of S*(t),
   for every candidate radius R (the distinct matching distances). The radius actually used is
   chosen after calibration: P_pcert when a prospective certificate is issued (on the covered event
   every true maximizer lies in that ball), otherwise the nominal radius from r = rhoHat. */
function predictOptimizer(Vh, n, K, C, m, Lt, Lt1, act) {
  const Fh = objectiveAll(projector(Vh, n, K), n, C, m);
  const F1 = Lt1.F, f1max = F1[Lt1.ref];
  const tol = 1e-9 + 1e-9 * Math.max(1, Math.abs(f1max));
  const R = Lt.radii, idx = new Map(R.map((r, j) => [r, j]));
  let free = 0; for (let s = 1; s < Fh.length; s++) if (Fh[s] > Fh[free]) free = s;
  const bestAt = new Int32Array(R.length).fill(-1);
  for (let s = 0; s < Fh.length; s++) { const j = idx.get(Lt.dm[s]); if (bestAt[j] < 0 || Fh[s] > Fh[bestAt[j]]) bestAt[j] = s; }
  const wIdx = new Int32Array(R.length); let cur = -1;
  for (let j = 0; j < R.length; j++) { if (bestAt[j] >= 0 && (cur < 0 || Fh[bestAt[j]] > Fh[cur])) cur = bestAt[j]; wIdx[j] = cur; }
  const hit = s => s >= 0 && F1[s] >= f1max - tol;
  const reg = s => s >= 0 && Number.isFinite(F1[s]) ? f1max - F1[s] : Infinity;
  return {
    free, freeDm: Lt.dm[free], freeHit: hit(free), freeReg: reg(free),
    wIdx: Array.from(wIdx), wHit: Array.from(wIdx, hit), wReg: Array.from(wIdx, reg), wDm: Array.from(wIdx, s => s >= 0 ? Lt.dm[s] : NaN)
  };
}
function applyBall(r, M) {
  const R = r.radii; const op = M.op; if (!op) return;
  let rad, why;
  if (M.eligible) { rad = M.Ppcert; why = 'pcert'; }
  else if (M.nomElig) { rad = M.Pnom; why = 'nominal'; }
  else { rad = R[R.length - 1]; why = 'none'; }
  let j = 0; while (j + 1 < R.length && R[j + 1] <= rad + 1e-12) j++;
  M.ballR = rad; M.ballWhy = why;
  M.con = op.wIdx[j]; M.conDm = op.wDm[j]; M.conHit = op.wHit[j]; M.conReg = op.wReg[j];
}
Eng.predictOptimizer = predictOptimizer;

function summarizePrediction(rs, key) {
  const M = rs.map(r => r.models[key]).filter(x => x && x.op);
  const P = rs.filter(r => r.models[key] && r.models[key].op);
  if (!P.length) return null;
  const mean = a => { const b = a.filter(Number.isFinite); return b.length ? b.reduce((x, y) => x + y, 0) / b.length : NaN; };
  const nomEl = P.filter(r => r.models[key].nomElig);
  const moved = P.filter(r => r.Pact > 0), predMoved = P.filter(r => r.models[key].op.freeDm > 0);
  const tp = P.filter(r => r.Pact > 0 && r.models[key].op.freeDm > 0).length;
  const conUsed = P.filter(r => r.models[key].ballWhy !== 'none');
  return {
    n: P.length,
    freeHit: M.filter(x => x.op.freeHit).length, conHit: M.filter(x => x.conHit).length,
    freeReg: mean(M.map(x => x.op.freeReg)), conReg: mean(M.map(x => x.conReg)),
    freeMovErr: median(P.map(r => Math.abs(r.models[key].op.freeDm - r.Pact))), conMovErr: median(P.map(r => Math.abs(r.models[key].conDm - r.Pact))),
    nomEligible: nomEl.length, nomCover: nomEl.filter(r => r.Pact <= r.models[key].Pnom + 1e-9).length, nomGap: median(nomEl.map(r => r.models[key].Pnom - r.Pact)),
    conUsed: conUsed.length, conChanged: P.filter(r => r.models[key].con !== r.models[key].op.free).length,
    moved: moved.length, predMoved: predMoved.length, tp
  };
}
Eng.summarizePrediction = summarizePrediction;

function summarizeRetro(rs) {
  const el = rs.filter(r => r.eligible);
  const moved = el.filter(r => r.Pact > 0);
  return {
    usable: rs.length, eligible: el.length, failC1: rs.filter(r => !r.c1).length, failC2only: rs.filter(r => r.c1 && !r.c2).length,
    moved: moved.length, movedAll: rs.filter(r => r.Pact > 0).length, nontrivial: el.filter(r => r.nontrivial).length,
    sharp: el.filter(r => r.Pact > 0 && r.Pcert === r.Pact).length, viol: el.filter(r => r.viol).length,
    medGap: median(el.map(r => r.Pcert - r.Pact)), medRho: median(rs.map(r => r.rho)), medE: median(rs.map(r => r.E)),
    medLam: median(rs.map(r => r.lam)), medDet: median(rs.map(r => r.det)), medExpl: median(rs.map(r => r.expl)), medGapRatio: median(rs.map(r => r.gap))
  };
}
function summarizeModel(rs, key, zetaSplit, nCal) {
  const M = rs.map(r => r.models[key]);
  const issued = rs.filter(r => r.models[key].eligible);
  const both = issued.filter(r => r.eligible);
  return {
    nTest: rs.length, nCal, zeta: zetaSplit, zetaMed: median(M.map(x => x.zeta)),
    covered: M.filter(x => x.covered).length,
    issued: issued.length, nontrivial: issued.filter(r => r.models[key].nontrivial).length,
    coveredIssued: issued.filter(r => r.models[key].covered).length,
    failures: issued.filter(r => r.models[key].fail).length,
    failUncovered: issued.filter(r => r.models[key].fail && !r.models[key].covered).length,
    both: both.length, medExtra: median(both.map(r => r.models[key].Ppcert - r.Pcert)),
    medEQ: median(M.map(x => x.eQ)), q95EQ: quantile(M.map(x => x.eQ), 0.95),
    medRhoHat: median(M.map(x => x.rhoHat)), rmse: Math.sqrt(median(M.map(x => x.sig * x.sig))),
    meanRmse: (() => { const s = M.map(x => x.sig).filter(Number.isFinite); return s.length ? Math.sqrt(s.reduce((a, b) => a + b * b, 0) / s.length) : NaN; })(),
    fallbacks: M.filter(x => x.fb).length,
    medE: median(M.map(x => x.E))
  };
}

/* full detail for one transition (case-study panel) */
function detail(input, t, extra) {
  const { X, n, cfg, D } = input;
  const { q, K, m } = cfg;
  const C = combos(n, m), P = perms(m);
  const center = cfg.center === 'center';
  const rowsOf = s => { const r = []; for (let u = s - q + 1; u <= s; u++) r.push(u); return r; };
  const e0 = symEig(windowGram(X, n, rowsOf(t), null, center), n);
  const e1 = symEig(windowGram(X, n, rowsOf(t + 1), null, center), n, e0.vecs);
  const V0 = leadCols(e0.vecs, n, K), V1 = leadCols(e1.vecs, n, K);
  const L0 = landscape(projector(V0, n, K), n, C, m, D, P);
  const L1 = landscape(projector(V1, n, K), n, C, m, D, P);
  const rho = projDist(V0, V1, n, K);
  const cert = certificate(L0, rho, m);
  const act = actualMove(L0, L1.F);
  const set = s => Array.from(C.slice(m * s, m * s + m));
  const loss = Array.from(L0.F, f => L0.Fstar - f);
  const out = {
    t, rho, cert, Pact: act.Pact, Pmax: L0.Pmax, lam: L0.lam, det: L0.det,
    ref: set(L0.ref), next: act.set.map(set), radii: L0.radii, margin: L0.margin,
    pts: Array.from(L0.dm, (d, i) => [d, loss[i]]), sv: Array.from(e0.vals, v => Math.sqrt(Math.max(0, v))).slice(0, Math.min(n, K + 4))
  };
  if (extra && extra.rPred != null && Number.isFinite(extra.rPred)) {
    out.pcert = certificate(L0, extra.rPred, m); out.rPred = extra.rPred;
  }
  const Q0 = projector(V0, n, K), Q1 = projector(V1, n, K);
  out.lev0 = Array.from({ length: n }, (_, i) => Q0[i * n + i]);
  out.lev1 = Array.from({ length: n }, (_, i) => Q1[i * n + i]);
  out.nom = extra && extra.rhoHat != null ? certificate(L0, extra.rhoHat, m) : null;
  out.match = matching(D, n, out.ref, out.next[0], P);
  return out;
}
Eng.detail = detail;
/* the bijection that attains the bottleneck matching distance */
function matching(D, n, A, B, P) {
  const m = A.length; let best = null;
  for (const p of (P || perms(m))) { let mx = 0; for (let a = 0; a < m; a++) mx = Math.max(mx, D[A[a] * n + B[p[a]]]); if (!best || mx < best.d) best = { d: mx, pairs: A.map((x, a) => [x, B[p[a]]]) }; }
  return best;
}
Eng.matching = matching; Eng.perms = perms;

/* quick retrospective sweep over (q, K) for the sensitivity table */
function sweep(input, grid, maxT, progress) {
  const rows = [];
  let done = 0;
  for (const q of grid.q) for (const K of grid.K) {
    if (input.cfg.m > K || K >= input.n) { rows.push({ q, K, skipped: true }); continue; }
    const cfg = Object.assign({}, input.cfg, { q, K, prospective: false, maxTransitions: maxT });
    const res = run(Object.assign({}, input, { cfg }));
    const s = res.retro.all;
    rows.push({ q, K, usable: s.usable, eligible: s.eligible, nontrivial: s.nontrivial, moved: s.movedAll, viol: s.viol, medRho: s.medRho, medE: s.medE, medExpl: s.medExpl });
    done++; if (progress) progress(done / (grid.q.length * grid.K.length));
  }
  return rows;
}
Eng.sweep = sweep;

/* ---------------- synthetic demo data ---------------- */
function ar1(r, T, phi, scale) {
  const a = new Float64Array(T); let v = 0;
  const s = scale * Math.sqrt(1 - phi * phi);
  for (let t = 0; t < T; t++) { v = phi * v + s * gauss(r); a[t] = v; }
  return a;
}
Eng.demo = function (kind) {
  const r = mulberry32(kind === 'traffic' ? 7 : kind === 'ocean' ? 11 : 23);
  if (kind === 'traffic') {
    // 30 detectors on three corridors; 7 days at 5 min. Four latent traffic factors with
    // fixed corridor-shaped loadings, a congestion front that travels during rush hours,
    // and a handful of incidents.
    const pts = [], names = [], pos = [];
    const corridor = (x0, y0, x1, y1, k, tag, off) => { for (let i = 0; i < k; i++) { const s = i / (k - 1); pts.push([x0 + (x1 - x0) * s + 0.03 * gauss(r), y0 + (y1 - y0) * s + 0.03 * gauss(r)]); names.push(tag + '-' + String(i + 1).padStart(2, '0')); pos.push(off + s); } };
    corridor(0, 0, 4, 0.4, 12, 'I5', 0); corridor(1.6, -1.8, 2.2, 2.0, 10, 'US101', 1.2); corridor(2.6, 1.4, 4.6, 2.4, 8, 'SR60', 2.4);
    const n = pts.length, T = 288 * 7, X = new Float64Array(T * n);
    const scales = [9, 7.5, 6, 3];
    const fac = scales.map(sc => ar1(r, T, 0.993, sc));
    const bumpAt = (c, w) => i => Math.exp(-Math.pow(pos[i] - c, 2) / w);
    const load = [bumpAt(0.35, 0.05), bumpAt(1.55, 0.06), bumpAt(2.75, 0.05), i => Math.sin(2.6 * pos[i] + 0.4) * 0.6];
    const base = pts.map(() => 58 + 6 * r());
    const incidents = []; for (let k = 0; k < 10; k++) incidents.push({ t: Math.floor(r() * T), v: Math.floor(r() * n), len: 18 + Math.floor(r() * 30), depth: 10 + 10 * r() });
    for (let t = 0; t < T; t++) {
      const h = (t % 288) / 12, day = Math.floor(t / 288), wk = day % 7 >= 5 ? 0.3 : 1;
      const am = Math.exp(-Math.pow(h - 8, 2) / 1.5), pm = Math.exp(-Math.pow(h - 17.5, 2) / 2);
      const front = (h - 6) / 14 * 3.2; // congestion front position along the network
      for (let i = 0; i < n; i++) {
        let v = base[i];
        for (let k = 0; k < 4; k++) v += fac[k][t] * load[k](i);
        v -= wk * 9 * (am + pm) * Math.exp(-Math.pow(pos[i] - front, 2) / 0.35);
        for (const ic of incidents) { const dd = Math.hypot(pts[ic.v][0] - pts[i][0], pts[ic.v][1] - pts[i][1]); if (t >= ic.t && t < ic.t + ic.len && dd < 0.7) v -= ic.depth * (1 - dd / 0.7); }
        X[t * n + i] = Math.max(3, v + 0.2 * gauss(r));
      }
    }
    const t0 = Date.UTC(2012, 2, 5, 0, 0);
    const times = Array.from({ length: T }, (_, t) => t0 + t * 300000);
    for (let t = 1500; t < 1510; t++) X[t * n + 4] = NaN; // one 50-minute outage at one detector
    return { X, T, n, names, coords: pts, coordKind: 'xy', times, note: 'Synthetic: three freeway corridors, 7 days at 5-minute resolution. Four latent traffic factors, a congestion front during rush hours, 10 incidents, and a 50-minute outage at one detector.' };
  }
  if (kind === 'ocean') {
    const H = 6, W = 8, n = H * W, T = 365 * 3, X = new Float64Array(T * n);
    const names = [], coords = [];
    for (let a = 0; a < H; a++) for (let b = 0; b < W; b++) { names.push('r' + a + 'c' + b); coords.push([b, a]); }
    const f1 = ar1(r, T, 0.97, 0.9), f2 = ar1(r, T, 0.97, 0.7);
    let ex = 2, ey = 2;
    for (let t = 0; t < T; t++) {
      const s = Math.sin(2 * Math.PI * t / 365);
      ex += 0.05 * gauss(r); ey += 0.04 * gauss(r); ex = Math.min(W - 1, Math.max(0, ex)); ey = Math.min(H - 1, Math.max(0, ey));
      for (let a = 0; a < H; a++) for (let b = 0; b < W; b++) {
        const v = 22 - 0.8 * a + 3.5 * s * (1 + 0.1 * a) + f1[t] * (b - 3.5) / 3.5 + f2[t] * Math.cos(Math.PI * a / 5)
          + 1.4 * Math.exp(-((b - ex) ** 2 + (a - ey) ** 2) / 3) + 0.06 * gauss(r);
        X[t * n + a * W + b] = v;
      }
    }
    const t0 = Date.UTC(2020, 0, 1);
    return { X, T, n, names, coords, coordKind: 'grid', gridW: W, times: Array.from({ length: T }, (_, t) => t0 + t * 86400000), note: 'Synthetic: 6×8 ocean grid, 3 years daily. Seasonal cycle, two large-scale anomaly modes, and a slowly wandering warm eddy.' };
  }
  // controlled regimes on a 20-node path, 400 steps each
  const n = 20, T = 1200, X = new Float64Array(T * n);
  const names = Array.from({ length: n }, (_, i) => 'v' + String(i).padStart(2, '0'));
  const coords = names.map((_, i) => [i, 0]);
  const bump = (i, c, w) => Math.exp(-((i - c) ** 2) / w);
  const sym = (k, i) => Math.cos(Math.PI * k * (i + 0.5) / n);
  const a = [ar1(r, T, 0.95, 3), ar1(r, T, 0.95, 2.2), ar1(r, T, 0.95, 1.6)];
  for (let t = 0; t < T; t++) {
    const seg = Math.floor(t / 400);
    for (let i = 0; i < n; i++) {
      let v;
      if (seg === 2) v = a[0][t] * bump(i, 4, 6) + a[1][t] * bump(i, 11, 5) + a[2][t] * bump(i, 16, 4) + 0.03 * gauss(r);
      else if (seg === 1) v = a[0][t] * sym(0, i) + a[1][t] * sym(2, i) + a[2][t] * sym(4, i) + 0.03 * gauss(r);
      else { const c = 10 + 7 * Math.sin(t / 3); v = a[0][t] * bump(i, c, 4) + a[1][t] * bump(i, 20 - c, 4) + a[2][t] * bump(i, 10, 8) + 0.03 * gauss(r); }
      X[t * n + i] = v;
    }
  }
  return { X, T, n, names, coords, coordKind: 'path', times: null, note: 'Synthetic 20-node path with three 400-step regimes: (1) fast-moving subspace, (2) mirror-symmetric near-tied competitors, (3) slowly varying, well-separated optimum.' };
};

if (typeof module !== 'undefined' && module.exports) module.exports = Eng;
root.CertEngine = Eng;

/* worker protocol */
if (typeof self !== 'undefined' && typeof window === 'undefined' && typeof importScripts === 'function') {
  let last = null;
  self.onmessage = ev => {
    const msg = ev.data;
    try {
      if (msg.cmd === 'run') {
        last = msg.input;
        const res = run(msg.input, p => self.postMessage({ type: 'progress', p }));
        self.postMessage({ type: 'result', res });
      } else if (msg.cmd === 'detail') {
        self.postMessage({ type: 'detail', res: detail(last, msg.t, msg.extra), tag: msg.tag });
      } else if (msg.cmd === 'sweep') {
        const rows = sweep(last, msg.grid, msg.maxT, p => self.postMessage({ type: 'progress', p, which: 'sweep' }));
        self.postMessage({ type: 'sweep', rows });
      }
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err && err.stack || err) });
    }
  };
}
})(typeof self !== 'undefined' ? self : this);
