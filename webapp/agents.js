/* Agents that read the computed results and write about them.

   The numbers always come from the engine (engine.js). Agents only see a
   "facts sheet" built from those numbers, plus the user's goal; they never
   see the raw data. A deterministic proofreader checks every number an agent
   writes against the facts sheet, and the supervisor gets one chance to fix
   what it flags.

   Providers, in order of preference:
     claude     the viewer's own Claude account, through the artifact's `sample`
                capability (works when the page is opened on claude.ai)
     anthropic  the viewer's Anthropic API key, called from the browser
     openai     any OpenAI-compatible endpoint with the viewer's key (OpenAI,
                OpenRouter for GPT, Gemini, Llama, ...)
   Keys stay in this tab's memory and are sent only to the provider chosen. */
(function () {
'use strict';
const A = window.__certApp;
if (!A) return;
const { state, esc, fmt } = A;
const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

/* ------------------------------------------------------------------ roster */
const ROLES = [
  { id: 'intake', name: 'Intake agent', job: 'Reads the uploaded file’s profile and suggests settings (layout, missing values, window, rank).', model: 'claude-haiku-5-5', tier: 'quick', why: 'fast, routine reading of a file profile', stage: 0 },
  { id: 'supervisor', name: 'Supervisor', job: 'Plans the run, assigns questions, gates the drafts, writes Highlights & summary.', model: 'claude-opus-5-5', tier: 'complex', effort: 'medium', why: 'planning and careful synthesis', stage: 1 },
  { id: 'certificate', name: 'Certificate analyst', job: 'Retrospective certificate: eligibility, radii, actual movement, why transitions fail.', model: 'claude-sonnet-5-5', tier: 'default', why: 'balanced analysis of tables', stage: 2 },
  { id: 'forecast', name: 'Forecast analyst', job: 'Forecasters, buffer, calibration, prospective certificates, predicted next sets.', model: 'claude-sonnet-5-5', tier: 'default', why: 'balanced analysis of tables', stage: 2 },
  { id: 'data', name: 'Data & geometry analyst', job: 'Data quality, movement graph, the four dataset properties, time-of-day patterns.', model: 'claude-sonnet-5-5', tier: 'default', why: 'balanced analysis of tables', stage: 2 },
  { id: 'personal', name: 'Personal analyst', job: 'Answers your stated goal using the results, in your terms.', model: 'claude-sonnet-5-5', tier: 'default', why: 'tailored explanation', stage: 2 },
  { id: 'librarian', name: 'Librarian', job: 'Finds sources from a curated, checked library; never invents a reference.', model: 'claude-haiku-5-5', tier: 'quick', why: 'fast retrieval with page tools', stage: 2, tools: true },
  { id: 'experts', name: 'Expert panel', job: 'Three domain experts comment, agree and disagree.', model: 'claude-opus-5-5', tier: 'complex', effort: 'medium', why: 'perspective-taking across fields', stage: 3 },
  { id: 'critic', name: 'Critic', job: 'Finds overclaims, missed opportunities and future work. Its job is to disagree.', model: 'claude-fable-5-2', tier: 'complex', effort: 'high', why: 'the most capable model, thinking hard, for critique', stage: 3 },
  { id: 'proofreader', name: 'Proofreader (script)', job: 'Checks every number in every draft against the facts sheet. Not a model.', model: null, stage: 3 }
];
const roleById = Object.fromEntries(ROLES.map(r => [r.id, r]));

/* ------------------------------------------------------------------ teams: several agents per role */
// Each extra copy of a role gets its own angle (lens) and, when "mix models" is on, a different model.
const TEAM_ROLES = ['certificate', 'forecast', 'data', 'personal', 'librarian', 'critic'];
const KIND = { certificate: 'analyst', forecast: 'analyst', data: 'analyst', personal: 'analyst', librarian: 'librarian', critic: 'critic' };
const LENSES = {
  analyst: [
    { name: 'Lead', note: '' },
    { name: 'Skeptic', note: 'Look hardest for what the numbers do not show and for weak spots in the obvious reading.' },
    { name: 'Practitioner', note: 'Focus on what an engineer placing real sensors would do differently because of these results.' },
    { name: 'Theorist', note: 'Tie the results to the theorem: which hypothesis binds, which constant drives the bound, and why.' },
    { name: 'Explainer', note: 'Write for a reader new to the topic, defining every term you use.' }
  ],
  librarian: [
    { name: 'General', note: '' },
    { name: 'Methods', note: 'Prefer sources on methods, theory and software.' },
    { name: 'Domain', note: 'Prefer sources on the application domain and datasets.' }
  ],
  critic: [
    { name: 'Methods', note: 'Focus on statistical validity: calibration, dependence between windows, sample sizes, small counts.' },
    { name: 'Theory', note: 'Focus on whether each claim matches the theorem’s hypotheses and what is actually guaranteed.' },
    { name: 'Domain', note: 'Focus on whether the conclusions would hold for a practitioner with real sensors and real data.' },
    { name: 'Reproducibility', note: 'Focus on settings, preprocessing and choices a reader would need to rerun or could have chosen differently.' },
    { name: 'Devil’s advocate', note: 'Argue the strongest honest case that these results are less useful than the drafts say.' }
  ]
};
const MODEL_POOL = {
  analyst: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  librarian: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
  critic: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']
};
const PRESETS = {
  lean: { label: 'Lean: one per role', team: { certificate: 1, forecast: 1, data: 1, personal: 1, librarian: 1, experts: 3, critic: 1 } },
  standard: { label: 'Standard: two analysts and two critics per slice', team: { certificate: 2, forecast: 2, data: 2, personal: 1, librarian: 1, experts: 3, critic: 2 } },
  large: { label: 'Large: three per slice', team: { certificate: 3, forecast: 3, data: 3, personal: 2, librarian: 2, experts: 5, critic: 3 } },
  max: { label: 'Maximum: five per slice', team: { certificate: 5, forecast: 5, data: 5, personal: 3, librarian: 3, experts: 6, critic: 5 } }
};
const TEAM_MAX = { certificate: 5, forecast: 5, data: 5, personal: 3, librarian: 3, experts: 6, critic: 5 };
function makeInstance(rid, k, size, diverse) {
  const base = roleById[rid], kind = KIND[rid], lenses = LENSES[kind], pool = MODEL_POOL[kind];
  const lens = size > 1 ? lenses[k % lenses.length] : { name: '', note: '' };
  const own = (settings.perRole[rid] || {}).model;
  const model = (diverse && k > 0) ? pool[k % pool.length] : (own || base.model);
  const r = Object.assign({}, base, { id: rid + ':' + k, parent: rid, inst: k, lens, model, name: size > 1 ? base.name + ' · ' + lens.name : base.name, pinned: !(diverse && k > 0) && !!own });
  roleById[r.id] = r; return r;
}
const callsFor = (team, goal) => 1 + team.certificate + team.forecast + team.data + (goal ? team.personal : 0) + team.librarian + 1 + team.critic + 1;

/* ------------------------------------------------------------------ library (checked sources only) */
const LIBRARY = [
  { id: 'yin-p1', title: 'Movement stability of D-optimal sensor configurations (Paper 1)', who: 'Yin & Schaposnik', year: 2026, url: '', tags: 'retrospective certificate theorem distance margin projector drift d-optimal movement' },
  { id: 'yin-p2', title: 'Prospective certification of dynamic D-optimal sensor reconfiguration (Paper 2 draft)', who: 'Yin & Schaposnik', year: 2026, url: '', tags: 'prospective certificate forecast buffer calibration triangle inequality' },
  { id: 'gibbs-aci', title: 'Adaptive Conformal Inference Under Distribution Shift', who: 'Gibbs & Candès, NeurIPS', year: 2021, url: 'https://arxiv.org/abs/2106.00170', tags: 'conformal calibration time series coverage distribution shift online adaptive' },
  { id: 'zaffran-aci', title: 'Adaptive Conformal Predictions for Time Series', who: 'Zaffran et al., ICML', year: 2022, url: 'https://arxiv.org/abs/2202.07282', tags: 'conformal time series learning rate aggregation coverage exchangeability' },
  { id: 'mapie', title: 'MAPIE: an open-source library for distribution-free uncertainty quantification', who: 'Taquet et al.', year: 2022, url: 'https://arxiv.org/abs/2207.12274', tags: 'conformal library uncertainty software' },
  { id: 'darts', title: 'Darts: user-friendly modern machine learning for time series', who: 'Herzen et al.', year: 2021, url: 'https://arxiv.org/abs/2110.03224', tags: 'forecasting library time series baselines software' },
  { id: 'dcrnn', title: 'Diffusion Convolutional Recurrent Neural Network: Data-Driven Traffic Forecasting', who: 'Li, Yu, Shahabi, Liu, ICLR', year: 2018, url: 'https://arxiv.org/abs/1707.01926', tags: 'traffic forecasting graph neural network metr-la pems-bay benchmark' },
  { id: 'gnn-survey', title: 'Graph Neural Network for Traffic Forecasting: A Survey', who: 'Jiang & Luo', year: 2022, url: 'https://arxiv.org/abs/2101.11174', tags: 'traffic forecasting survey graph neural network stgcn graph wavenet' },
  { id: 'largest', title: 'LargeST: A Benchmark Dataset for Large-Scale Traffic Forecasting', who: 'Liu et al., NeurIPS D&B', year: 2023, url: 'https://arxiv.org/abs/2306.08259', tags: 'traffic benchmark large scale california sensors' },
  { id: 'grouse', title: 'Online Identification and Tracking of Subspaces from Highly Incomplete Information (GROUSE)', who: 'Balzano, Nowak, Recht', year: 2010, url: 'https://arxiv.org/abs/1006.4046', tags: 'subspace tracking streaming missing data grassmannian' },
  { id: 'hong-geo', title: 'Geodesic Regression on the Grassmannian', who: 'Hong et al., ECCV', year: 2014, url: 'https://doi.org/10.1007/978-3-319-10605-2_41', tags: 'grassmann subspace regression extrapolation traffic speed prediction' },
  { id: 'blocker', title: 'Dynamic Subspace Estimation with Grassmannian Geodesics', who: 'arXiv:2303.14851', year: 2023, url: 'https://arxiv.org/abs/2303.14851', tags: 'subspace dynamics geodesic estimation tracking' },
  { id: 'amsallem', title: 'Interpolation Method for Adapting Reduced-Order Models', who: 'Amsallem & Farhat, AIAA J.', year: 2008, url: 'https://web.stanford.edu/group/frg/publications/recent/aiaa_j_grassmann.pdf', tags: 'grassmann interpolation reduced order model tangent space' },
  { id: 'mrdmd', title: 'Multi-Resolution Dynamic Mode Decomposition', who: 'Kutz, Fu, Brunton', year: 2016, url: 'https://arxiv.org/abs/1506.00564', tags: 'dmd forecasting modes low rank dynamics' },
  { id: 'manohar', title: 'Optimal Sensor and Actuator Selection Using Balanced Model Reduction', who: 'Manohar, Kutz, Brunton, IEEE TAC', year: 2022, url: 'https://par.nsf.gov/servlets/purl/10427615', tags: 'sensor placement qr pivoting greedy scalable selection' },
  { id: 'nomura', title: 'Dynamic Sensor Placement Based on Sampling Theory for Graph Signals', who: 'Nomura et al., IEEE OJSP', year: 2024, url: 'https://doi.org/10.1109/OJSP.2024.3466133', tags: 'dynamic sensor placement graph signal sampling local updates' },
  { id: 'flowmatch', title: 'Optimal Sensor Placement via Graph-constrained Flow Matching', who: 'Ji et al.', year: 2026, url: 'https://arxiv.org/abs/2607.19831', tags: 'sensor placement generative flow matching graph continuous' },
  { id: 'strata', title: 'STRATA: reinforcement-driven active sampling for 3D spatial transcriptomics', who: 'Zhu et al.', year: 2026, url: 'https://arxiv.org/abs/2610.39151', tags: 'active sampling reinforcement learning spatial transcriptomics' },
  { id: 'paper2agent', title: 'Paper2Agent: Reimagining Research Papers as Interactive and Reliable AI Agents', who: 'Miao et al.', year: 2025, url: 'https://arxiv.org/abs/2509.06917', tags: 'agents papers tools mcp reproducibility' },
  { id: 'interactscience', title: 'InteractScience: evaluation of interactive scientific demonstration code generation', who: 'Chen et al., ICML', year: 2026, url: 'https://proceedings.mlr.press/v306/chen26cf.html', tags: 'interactive scientific tools benchmark evaluation agents' },
  { id: 'paperbench', title: 'PaperBench: Evaluating AI’s Ability to Replicate AI Research', who: 'Starace et al., ICML', year: 2025, url: 'https://proceedings.mlr.press/v267/starace25a.html', tags: 'agents replication evaluation research' },
  { id: 'aiscientist', title: 'The AI Scientist: Towards Fully Automated Open-Ended Scientific Discovery', who: 'Lu et al.', year: 2024, url: 'https://arxiv.org/abs/2408.06292', tags: 'agents automated science discovery' },
  { id: 'coscientist', title: 'Autonomous chemical research with large language models (Coscientist)', who: 'Boiko et al., Nature', year: 2023, url: 'https://www.nature.com/articles/s41586-023-06792-0', tags: 'agents chemistry laboratory autonomy' },
  { id: 'oisst', title: 'NOAA Optimum Interpolation Sea Surface Temperature (OISST) v2.1', who: 'NOAA NCEI', year: 2020, url: 'https://www.ncei.noaa.gov/products/optimum-interpolation-sst', tags: 'sea surface temperature climate grid dataset' }
];
const libById = Object.fromEntries(LIBRARY.map(s => [s.id, s]));
function searchLibrary(q) {
  const words = String(q || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
  return LIBRARY.map(s => { const hay = (s.title + ' ' + s.tags + ' ' + s.who).toLowerCase(); return { s, score: words.reduce((a, w) => a + (hay.includes(w) ? 1 : 0), 0) }; })
    .filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 8).map(x => ({ id: x.s.id, title: x.s.title, who: x.s.who, year: x.s.year }));
}

/* ------------------------------------------------------------------ facts sheet */
const r4 = x => (x == null || !Number.isFinite(x)) ? null : +(+x).toPrecision(4);
const pc = (a, b) => b ? +(100 * a / b).toFixed(1) : null;
function buildFacts(goal) {
  const res = state.res, cfg = state.cfg, sub = state.sub, ds = state.dataset;
  if (!res) return null;
  const t = i => ds.times ? A.fmtTime(ds.times[Math.min(i, ds.T - 1)]) : 'row ' + i;
  const R = s => ({ transitions: s.usable, eligible: s.eligible, eligible_pct: pc(s.eligible, s.usable), fail_c1_drift_vs_lambda: s.failC1, fail_only_c2_determinant: s.failC2only, moved_any: s.movedAll, moved_among_eligible: s.moved, nontrivial: s.nontrivial, nontrivial_pct_of_eligible: pc(s.nontrivial, s.eligible), sharp_moves: s.sharp, violations: s.viol, median_Pcert_minus_Pact: r4(s.medGap) });
  const f = {
    note: 'All numbers were computed by the page’s engine. Use only these numbers. Percentages are given; do not compute new ones.',
    user_goal: goal || null,
    dataset: { name: (state.table && state.table.demo) ? 'built-in example: ' + ($('#demo-kind').selectedOptions[0] || {}).textContent : (state.fileName || 'uploaded data'), synthetic: !!(state.table && state.table.demo), rows: ds.T, locations_total: ds.N, locations_kept: ds.keep.length, start: ds.times ? t(0) : null, end: ds.times ? t(ds.T - 1) : null, step_minutes: ds.step ? ds.step / 60000 : null, timestamp_gaps: ds.gaps || 0, zero_is_missing: $('#zeromiss').checked },
    geometry: { movement_graph: sub.graph.desc, distance: sub.weighted ? 'edge length (' + sub.graph.metricUnit + ')' : 'hops', subnetwork_n: sub.n, edges: sub.edges, diameter: r4(sub.diam), largest_component: Math.max(...sub.compSizes), subnetwork_rule: $('#selrule').value === 'bfs' ? 'breadth-first from the start location' : 'first n in column order', locations: sub.names },
    design: { q_window: cfg.q, K_rank: cfg.K, m_sensors: cfg.m, configurations_per_window: res.combosCount, window_matrix: cfg.center },
    sampling: { usable_transitions: res.nAll, evaluated: res.recs.length, strides_by_block: res.strides },
    blocks: { train_start: t(0), tune_start: t(res.blocks.b1), calibration_start: t(res.blocks.b2), test_start: t(res.blocks.b3), end: t(res.blocks.T - 1) },
    retrospective: { all_sampled: R(res.retro.all), test_block: R(res.retro.test) },
    diagnostics: { median_rho: r4(res.retro.all.medRho), median_lambda_star: r4(res.retro.all.medLam), median_det_star: r4(res.retro.all.medDet), median_sigmaK_over_sigmaK1: r4(res.retro.all.medGapRatio), median_E_rho: r4(res.retro.all.medE), median_rank_K_energy_pct: r4(100 * res.retro.all.medExpl) },
    fit: state.fit || null
  };
  if (cfg.prospective && res.modelKeys.length) {
    f.prospective = { alpha: cfg.alpha, buffer: cfg.buffer === 'direct' ? 'one-sided: zeta bounds rho - rhoHat' : 'triangle: zeta bounds ||Qhat - Q(t+1)|| (Paper 2, Thm 3.1)', calibration: cfg.calib === 'aci' ? 'adaptive conformal (ACI)' : 'split conformal', forecasters: {} };
    for (const k of res.modelKeys) {
      const s = res.summaries[k], p = s.pred || {};
      f.prospective.forecasters[k] = { label: res.models[k].label, setting: res.models[k].info, test_transitions: s.nTest, calibration_transitions: s.nCal, signal_rmse: r4(s.meanRmse), median_eQ: r4(s.medEQ), q95_eQ: r4(s.q95EQ), zeta: r4(cfg.calib === 'aci' ? s.zetaMed : s.zeta), covered: s.covered, covered_pct: pc(s.covered, s.nTest), issued: s.issued, issued_pct: pc(s.issued, s.nTest), nontrivial_issued: s.nontrivial, failures: s.failures, median_Ppcert_minus_Pcert: r4(s.medExtra),
        next_set_right_free: p.freeHit, next_set_right_free_pct: pc(p.freeHit, p.n), next_set_right_in_radius: p.conHit, moves_in_test: p.moved, moves_caught: p.tp, false_alarms: p.predMoved != null ? p.predMoved - p.tp : null, nominal_radius_issued: p.nomEligible, nominal_radius_held: p.nomCover, median_nominal_minus_Pact: r4(p.nomGap) };
    }
  }
  const el = res.recs.filter(r => r.eligible);
  const ex = (r, why) => r ? { why, time: t(r.t + 1), block: A.BLOCKS[r.block], rho: r4(r.rho), E: r4(r.E), P_act: r.Pact, P_cert: r.eligible ? r.Pcert : null, P_max: r.Pmax } : null;
  f.examples = {
    largest_eligible_move: ex(el.filter(r => r.Pact > 0).sort((a, b) => b.Pact - a.Pact)[0], 'largest movement with a certificate'),
    sharp: ex(el.filter(r => r.Pact > 0 && r.Pact === r.Pcert && r.nontrivial)[0], 'certificate exactly tight'),
    largest_ineligible_move: ex(res.recs.filter(r => !r.eligible && r.Pact > 0).sort((a, b) => b.Pact - a.Pact)[0], 'moved, but no certificate')
  };
  if (ds.times && ds.step < 86400000) {
    const H = Array.from({ length: 24 }, () => ({ n: 0, e: 0, mv: 0 }));
    res.recs.forEach(r => { const h = new Date(ds.times[r.t + 1]).getUTCHours(); H[h].n++; if (r.eligible) H[h].e++; if (r.Pact > 0) H[h].mv++; });
    f.time_of_day_utc = H.map((h, i) => ({ hour: i, transitions: h.n, eligible_pct: pc(h.e, h.n), moved_pct: pc(h.mv, h.n) }));
  }
  if (state.sweepRows) f.sensitivity_sweep = state.sweepRows;
  return f;
}

/* ------------------------------------------------------------------ proofreader (a script, not a model) */
function factNumbers(obj, out) {
  out = out || [];
  if (obj == null) return out;
  if (typeof obj === 'number') { out.push(obj); return out; }
  if (typeof obj === 'string') { (obj.match(/-?\d[\d,]*\.?\d*(?:e[-+]?\d+)?/gi) || []).forEach(m => out.push(+m.replace(/,/g, ''))); return out; }
  if (Array.isArray(obj)) { obj.forEach(v => factNumbers(v, out)); return out; }
  if (typeof obj === 'object') Object.values(obj).forEach(v => factNumbers(v, out));
  return out;
}
function proofread(text, facts) {
  const known = factNumbers(facts).filter(Number.isFinite);
  const flags = [];
  const re = /(?<![\w.])(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)(\s?%)?/gi;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[1], isPct = !!m[2], x = +raw.replace(/,/g, '');
    if (!Number.isFinite(x)) continue;
    const pre = text.slice(Math.max(0, m.index - 2), m.index);
    if (/[A-Za-z_]$/.test(pre)) continue;                            // part of an identifier (AR3, K4, x1)
    if (!isPct && Number.isInteger(x) && Math.abs(x) <= 12) continue; // small counts, list numbers
    if (!isPct && x >= 1900 && x <= 2100 && Number.isInteger(x)) continue; // years
    const dec = (raw.split('.')[1] || '').replace(/e.*/i, '').length;
    const tol = 0.5 * Math.pow(10, -dec) + 1e-12 + (raw.includes('e') ? Math.abs(x) * 0.05 : 0);
    const ok = known.some(v => Math.abs(v - x) <= tol || (isPct && Math.abs(100 * v - x) <= tol) || Math.abs(Math.round(v * Math.pow(10, dec)) / Math.pow(10, dec) - x) < 1e-9);
    if (!ok) flags.push({ number: raw + (isPct ? '%' : ''), context: text.slice(Math.max(0, m.index - 50), m.index + raw.length + 30).replace(/\s+/g, ' ') });
  }
  return flags;
}

/* ------------------------------------------------------------------ providers */
const settings = { provider: 'auto', anthropicKey: '', openaiKey: '', openaiBase: 'https://openrouter.ai/api/v1', perRole: {}, preset: 'lean', team: Object.assign({}, PRESETS.lean.team), diverse: true };
let claudeSample = null, claudeLimits = null;
(async () => {
  try { if (window.claude && window.claude.use) { claudeSample = await window.claude.use('sample'); if (claudeSample) claudeLimits = await claudeSample.limits().catch(() => null); } } catch (e) { claudeSample = null; }
  renderAgentsPanel();
})();
function providerFor(role) {
  if (window.__agentMock) return 'mock';
  const p = (settings.perRole[role.parent || role.id] || {}).provider || settings.provider;
  if (p !== 'auto') return p;
  if (claudeSample) return 'claude';
  if (settings.anthropicKey) return 'anthropic';
  if (settings.openaiKey) return 'openai';
  return null;
}
function modelFor(role, provider) {
  const rid = role.parent || role.id;
  const own = (settings.perRole[rid] || {}).model;
  if (provider === 'openai') return own || '';
  if (role.parent) return role.model;  // copies of a role: already resolved (your choice, the default, or the model pool)
  return own || role.model;
}
function parseJSON(text) {
  const t = String(text || '').trim();
  try { return JSON.parse(t); } catch (e) { /* try harder */ }
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  if (fence) { try { return JSON.parse(fence[1]); } catch (e) { /* next */ } }
  const a = Math.min(...['{', '['].map(c => t.indexOf(c)).filter(i => i >= 0)), b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (Number.isFinite(a) && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { /* give up */ } }
  const err = new Error('The agent’s reply was not valid JSON.'); err.code = 'invalid_json'; err.text = t; throw err;
}
async function callAgent(role, prompt, opts) {
  opts = opts || {};
  const provider = providerFor(role);
  if (!provider) { const e = new Error('No model provider. Open this page on claude.ai, or add an API key in the agent settings.'); e.code = 'no_provider'; throw e; }
  const model = modelFor(role, provider);
  const t0 = performance.now();
  let text, modelApplied = null, tierApplied = null;
  if (provider === 'mock') {
    const r = await window.__agentMock(role.parent || role.id, prompt, opts);
    text = r.text; modelApplied = 'mock';
  } else if (provider === 'claude') {
    const o = { onText: opts.onText, signal: opts.signal, modelTier: role.tier };
    if (model) o.model = model;
    if (role.effort) o.effort = role.effort;
    if (opts.tools && claudeLimits && claudeLimits.tools) o.tools = opts.tools; else o.cache = false;
    const r = await claudeSample(prompt, o);
    text = r.text; modelApplied = r.modelApplied || null; tierApplied = r.modelTierApplied;
  } else if (provider === 'anthropic') {
    text = await anthropicCall(model, prompt, opts); modelApplied = model;
  } else if (provider === 'openai') {
    if (!model) throw Object.assign(new Error('Set a model id for ' + role.name + ' (for example a provider/model id on OpenRouter).'), { code: 'no_model' });
    text = await openaiCall(model, prompt, opts); modelApplied = model;
  }
  return { text, provider, model, modelApplied, tierApplied, seconds: (performance.now() - t0) / 1000 };
}
async function anthropicCall(model, prompt, opts) {
  const tools = opts.tools ? opts.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema || { type: 'object', properties: {} } })) : undefined;
  const messages = [{ role: 'user', content: prompt }];
  for (let round = 0; round < 6; round++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: opts.signal, headers: { 'content-type': 'application/json', 'x-api-key': settings.anthropicKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }, body: JSON.stringify({ model, max_tokens: 6000, messages, ...(tools ? { tools } : {}) }) });
    if (!r.ok) throw Object.assign(new Error('Anthropic API ' + r.status + ': ' + (await r.text()).slice(0, 300)), { code: 'upstream_error' });
    const j = await r.json();
    const uses = j.content.filter(c => c.type === 'tool_use');
    if (!uses.length || !opts.tools) { const out = j.content.filter(c => c.type === 'text').map(c => c.text).join('\n'); if (opts.onText) opts.onText({ text: out }); return out; }
    messages.push({ role: 'assistant', content: j.content });
    const results = [];
    for (const u of uses) { const tool = opts.tools.find(t => t.name === u.name); let content; try { content = JSON.stringify(await tool.execute(u.input || {}, { signal: opts.signal })); } catch (e) { content = 'Error: ' + e.message; } results.push({ type: 'tool_result', tool_use_id: u.id, content }); }
    messages.push({ role: 'user', content: results });
  }
  throw Object.assign(new Error('Too many tool rounds.'), { code: 'upstream_error' });
}
async function openaiCall(model, prompt, opts) {
  const tools = opts.tools ? opts.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema || { type: 'object', properties: {} } } })) : undefined;
  const messages = [{ role: 'user', content: prompt }];
  const base = settings.openaiBase.replace(/\/+$/, '');
  for (let round = 0; round < 6; round++) {
    const r = await fetch(base + '/chat/completions', { method: 'POST', signal: opts.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + settings.openaiKey }, body: JSON.stringify({ model, messages, ...(tools ? { tools } : {}) }) });
    if (!r.ok) throw Object.assign(new Error('API ' + r.status + ': ' + (await r.text()).slice(0, 300)), { code: 'upstream_error' });
    const j = await r.json(); const msg = j.choices[0].message;
    if (!msg.tool_calls || !msg.tool_calls.length || !opts.tools) { if (opts.onText) opts.onText({ text: msg.content || '' }); return msg.content || ''; }
    messages.push(msg);
    for (const c of msg.tool_calls) { const tool = opts.tools.find(t => t.name === c.function.name); let content; try { content = JSON.stringify(await tool.execute(JSON.parse(c.function.arguments || '{}'), { signal: opts.signal })); } catch (e) { content = 'Error: ' + e.message; } messages.push({ role: 'tool', tool_call_id: c.id, content }); }
  }
  throw Object.assign(new Error('Too many tool rounds.'), { code: 'upstream_error' });
}

/* ------------------------------------------------------------------ prompts */
const RULES = `Rules for every agent on this team:
- The numbers come from a deterministic engine and are in the FACTS sheet. Use only numbers that appear there. Do not compute new percentages or averages. If a number you need is missing, say it is not available.
- Keep three kinds of statement apart: (a) guarantees of the theorem (P_act <= P_cert whenever the transition is eligible), (b) guarantees on an event (P_act <= P_pcert when the buffer covers), (c) observations on this data (coverage rates, prediction accuracy). Never present (c) as (a) or (b).
- Coverage from split conformal calibration is an observed frequency; overlapping windows of a time series are not exchangeable.
- If dataset.synthetic is true, say the results are on synthetic example data.
- Plain, specific language. Short sentences. No hype.`;
const GLOSSARY = `Glossary: rho = projector drift ||Q(t)-Q(t+1)||; lambda*, d* = smallest eigenvalue and determinant at the current optimal set; B(r) = perturbation budget; E = eligibility index (<= 1 means both smallness conditions hold); M(P) = distance margin; P_cert = certified radius after the fact; P_act = actual movement; P_max = largest possible movement (a certificate is nontrivial when P_cert < P_max); rhoHat = predicted drift; zeta = calibrated buffer; r_pred = rhoHat + zeta; P_pcert = prospective radius, issued only when E(r_pred) <= 1; e_Q = projector forecast error; nominal radius = the bound at r = rhoHat with no buffer (a prediction only).`;
const factsBlock = f => 'FACTS (JSON):\n' + JSON.stringify(f);

function promptIntake(profile) {
  return `You are the intake agent of a scientific web tool that certifies how far a D-optimal sensor set can move over time. A user has just loaded a data file. Read its profile and suggest settings.

Things to look for: loop-detector traffic data (METR-LA, PEMS-BAY) stores dropouts as exact zeros, so a sizeable exact_zero_pct with speeds as values means "zero_is_missing" should be on; a time step of 5 minutes suggests q around 48 (4 hours); gridded climate data (OISST) usually needs a regional crop and q around 30 to 60 days; K must be at least m and well below n; if no distance or coordinates file is attached, movement is measured along the column order, which is rarely meaningful.

PROFILE (JSON):
${JSON.stringify(profile)}

Reply with only one JSON object:
{"data_type": "one short phrase", "suggested": {"zero_is_missing": true|false, "max_missing_pct": number, "q": number, "K": number, "m": number, "n": number}, "warnings": ["short sentence", ...], "explanation": "two or three sentences in plain language"}
Only include a suggested field if you would change it or confirm it with a reason.`;
}
function promptPlan(f, nExperts) {
  nExperts = nExperts || 3;
  return `You are the supervisor of a small team of analysis agents inside a scientific web tool. The tool has just computed movement certificates for a dataset. Plan the write-up.

${RULES}
${GLOSSARY}

Team: certificate analyst (retrospective certificate), forecast analyst (forecasters, buffer, calibration, prospective certificates, predicted next sets), data & geometry analyst (data quality, graph, dataset fit, time-of-day), personal analyst (the user's goal), librarian (sources), expert panel (three domain experts), critic.

${factsBlock(f)}

Reply with only one JSON object:
{"data_type": "what kind of data this is, in a few words", "focus": "one sentence: the main story of these results", "questions": {"certificate": ["...", "..."], "forecast": ["...", "..."], "data": ["...", "..."]}, "personal_angle": "how to answer the user's goal, or null if no goal", "experts": [{"persona": "name of the role, e.g. traffic operations engineer", "why": "why this view matters here"}, exactly ${nExperts} of these, each from a different field], "library_queries": ["short search query", x3 to 5], "risks": ["ways a reader could misread these results", ...]}`;
}
function promptAnalyst(role, f, plan) {
  const rid = role.parent || role.id;
  const scope = { certificate: 'the retrospective certificate: how often it applies, how informative it is, how far optimal sets actually move, and why transitions are ineligible (which smallness condition fails).', forecast: 'the forecasters and the prospective certificate: signal versus projector error, the buffer zeta, coverage, how many certificates were issued and why, and how well each forecaster predicts the next optimal set and the nominal radius.', data: 'the data and geometry: data quality and preprocessing choices, the movement graph and subnetwork, the four dataset properties and the regime, and time-of-day patterns.' }[rid];
  return `You are the ${role.name} on a team writing up results from a scientific web tool. Your scope is ${scope}

${RULES}
${GLOSSARY}

The supervisor’s focus: ${plan.focus || 'n/a'}
Questions assigned to you:
${(plan.questions && plan.questions[rid] || []).map(q => '- ' + q).join('\n') || '- Describe what matters most in your scope.'}

${lensNote(role)}${factsBlock(f)}

Write 150 to 300 words in Markdown: a one-sentence answer first, then short sections or bullets. Quote numbers exactly as in FACTS. End with one line starting "Caveat:".`;
}
const lensNote = role => role.lens && role.lens.note ? `Your angle: ${role.lens.name}. ${role.lens.note} Other agents cover the same ground from other angles, so stay in yours.\n\n` : '';
function promptPersonal(f, plan, role) {
  return `You are the personal analyst. The user told the tool what they want to know or decide. Answer them directly, using these results.

USER GOAL: ${f.user_goal}
Supervisor’s note on the angle: ${plan.personal_angle || 'n/a'}
${role ? lensNote(role) : ''}

${RULES}
${GLOSSARY}

${factsBlock(f)}

Write 120 to 250 words in Markdown, addressed to the user. Start with the direct answer. Then what in the results supports it, then what they should do or check next. Quote numbers exactly as in FACTS.`;
}
function promptLibrarian(f, plan, inline, role) {
  return `You are the librarian. Find sources that help a reader understand or extend these results. You may ONLY recommend sources from the tool’s checked library${inline ? ' listed below' : ', which you search with the search_library tool (and get_source for details)'}. Never invent a reference. If an important topic has no source in the library, list it as a gap.

Topics to cover (from the supervisor): ${(plan.library_queries || []).join('; ') || 'the main results'}
Data type: ${plan.data_type || 'unknown'}; main story: ${plan.focus || 'n/a'}
${role ? lensNote(role) : ''}
${inline ? '\nLIBRARY (JSON):\n' + JSON.stringify(LIBRARY.map(s => ({ id: s.id, title: s.title, who: s.who, year: s.year, tags: s.tags }))) : ''}

FACTS summary: retrospective ${JSON.stringify(f.retrospective.all_sampled)}; prospective buffer ${f.prospective ? f.prospective.buffer : 'off'}.

Reply with only one JSON object:
{"sources": [{"id": "library id", "use": "one sentence: what this source helps with here"}], "gaps": ["topic with no source in the library", ...]}
Choose 4 to 8 sources.`;
}
function promptExperts(f, plan, drafts) {
  return `You are convening a short expert panel on results from a scientific web tool. Write as these ${(plan.experts || []).length || 3} experts, each in their own voice, staying within what the FACTS support:
${(plan.experts || []).map((e, i) => `${i + 1}. ${e.persona}: ${e.why}`).join('\n')}

${RULES}
${GLOSSARY}

${factsBlock(f)}

ANALYST DRAFTS:
${drafts}

Reply with only one JSON object:
{"panel": [{"persona": "...", "comment": "80 to 140 words: what they find convincing, what worries them, what they would do next", "agrees_with": "one sentence", "disagrees_with": "one sentence"}], "consensus": "one or two sentences"}`;
}
function promptCritic(f, drafts, flags, library, role) {
  return `You are ${role && role.lens && role.lens.name ? 'the ' + role.lens.name.toLowerCase() + ' critic' : 'the critic'} on this team. Your job is to disagree usefully. A team grading its own work is biased; you exist to catch what it missed.

${RULES}
${GLOSSARY}

${role ? lensNote(role) : ''}Look for:
1. Overclaims: a draft presents an observation as a guarantee, generalizes from synthetic data, or reads too much into small counts.
2. Missed opportunities in THIS analysis: settings not tried (buffer type, calibration method, alpha, q, K, m, n, graph choice), comparisons not made, diagnostics in FACTS that no draft used.
3. Future work: concrete next studies, each with what it would show and roughly how much work it is.
4. Questions the authors must answer before publishing.

${factsBlock(f)}

DRAFTS:
${drafts}

PROOFREADER FLAGS (numbers in drafts not found in FACTS):
${flags.length ? flags.map(x => `- ${x.agent}: ${x.number} in "${x.context}"`).join('\n') : 'none'}

LIBRARIAN’S PICKS: ${library}

Reply with only one JSON object:
{"overclaims": [{"claim": "quote or paraphrase", "where": "which draft", "why": "why it is wrong or too strong", "fix": "how to say it correctly"}], "missed_opportunities": [{"title": "...", "why": "...", "how": "a concrete setting or step in this tool", "effort": "minutes|hours|days|weeks"}], "future_work": [{"title": "...", "what_it_would_show": "...", "effort": "days|weeks|months"}], "questions_for_authors": ["..."], "verdict": "two sentences: how much should a reader trust these results, and what is the single most important next step"}`;
}
function promptFinal(f, drafts, critic, fix) {
  return `You are the supervisor. Write the Highlights & summary page for these results, for a reader who has not seen the tool.

${RULES}
${GLOSSARY}

${factsBlock(f)}

ANALYST DRAFTS:
${drafts}

CRITIC’S REVIEW (JSON):
${JSON.stringify(critic || {})}
${fix ? '\nYOUR PREVIOUS VERSION had numbers the proofreader could not find in FACTS. Correct or remove each:\n' + fix + '\n' : ''}
Take the critic’s overclaims into account: do not repeat them.

Reply with only one JSON object:
{"headline": "one sentence, the main finding", "summary": "80 to 140 words", "highlights": [{"title": "4 to 8 words", "detail": "one or two sentences with the exact number from FACTS", "kind": "guarantee|observation|caveat"}], "caveats": ["..."], "next_steps": ["..."]}
Give 4 to 6 highlights.`;
}

/* ------------------------------------------------------------------ run state */
const run = { status: {}, out: {}, log: [], flags: [], running: false, ctl: null, factsAt: null, inst: {} };
function setStatus(id, st, extra) { run.status[id] = Object.assign(run.status[id] || {}, { st }, extra || {}); drawPipeline(); }
function log(id, msg) { run.log.push({ t: new Date(), id, msg }); const el = $('#ag-log'); if (el) el.innerHTML = renderLog(); }
const ANALYST_IDS = ['certificate', 'forecast', 'data', 'personal'];
const draftsOf = rid => (run.out.drafts && run.out.drafts[rid]) || [];
const draftsText = () => ANALYST_IDS.flatMap(rid => draftsOf(rid).filter(d => d.text).map(d => `--- ${roleById[d.id].name} ---\n${d.text}`)).join('\n\n');
const normTitle = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function mergeCritics(list) {
  const out = { overclaims: [], missed_opportunities: [], future_work: [], questions_for_authors: [], verdicts: [] };
  const seen = {};
  const add = (key, item, by, tkey) => { const t = normTitle(typeof item === 'string' ? item : item[tkey]); const k = key + '|' + t; if (t && seen[k]) { seen[k].by.push(by); return; } const o = typeof item === 'string' ? { text: item, by: [by] } : Object.assign({}, item, { by: [by] }); seen[k] = o; out[key].push(o); };
  for (const { role, v } of list) {
    if (!v) continue; const by = role.lens && role.lens.name ? role.lens.name : 'Critic';
    (v.overclaims || []).forEach(x => add('overclaims', x, by, 'claim'));
    (v.missed_opportunities || []).forEach(x => add('missed_opportunities', x, by, 'title'));
    (v.future_work || []).forEach(x => add('future_work', x, by, 'title'));
    (v.questions_for_authors || []).forEach(x => add('questions_for_authors', x, by));
    if (v.verdict) out.verdicts.push({ by, verdict: v.verdict, model: (run.status[role.id] || {}).model || role.model });
  }
  out.verdict = out.verdicts.length === 1 ? out.verdicts[0].verdict : null;
  return out;
}
function mergeLibrarians(list) {
  const sources = [], seen = {}, gaps = new Set();
  for (const { role, v } of list) {
    if (!v) continue;
    (v.sources || []).forEach(x => { if (seen[x.id]) { seen[x.id].by++; return; } const o = Object.assign({}, x, { by: 1 }); seen[x.id] = o; sources.push(o); });
    (v.gaps || []).forEach(g => gaps.add(g));
  }
  return { sources, gaps: [...gaps], n: list.filter(x => x.v).length };
}

async function runAll() {
  if (run.running) return;
  if (!state.res) return;
  const goal = ($('#ag-goal') || {}).value || '';
  const facts = buildFacts(goal.trim() || null);
  const team = Object.assign({}, settings.team); if (!goal.trim()) team.personal = 0;
  Object.assign(run, { status: {}, out: { drafts: {} }, log: [], flags: [], running: true, ctl: new AbortController(), facts, prompts: {}, team, inst: {} });
  for (const rid of TEAM_ROLES) run.inst[rid] = Array.from({ length: team[rid] || 0 }, (_, k) => makeInstance(rid, k, team[rid], settings.diverse));
  for (const rid of TEAM_ROLES) run.inst[rid].forEach(r => { run.status[r.id] = { st: 'waiting' }; });
  ['supervisor', 'experts', 'proofreader'].forEach(id => { run.status[id] = { st: 'waiting' }; });
  if (!goal.trim()) run.status.personal = { st: 'skipped' };
  $('#ag-run').disabled = true; $('#ag-stop').disabled = false;
  renderAgentViews(); drawPipeline();
  log('supervisor', `team of ${Object.values(run.inst).reduce((a, l) => a + l.length, 0) + 2} agents; about ${callsFor(team, !!goal.trim())} to ${callsFor(team, !!goal.trim()) + 1} model calls`);
  const sig = run.ctl.signal;
  const go = async (id, prompt, opts, asJSON) => {
    const role = roleById[id];
    run.prompts[id] = prompt;
    setStatus(id, 'thinking'); log(id, 'started' + (providerFor(role) ? ' on ' + (providerFor(role) === 'claude' ? 'your Claude account' : providerFor(role)) : ''));
    try {
      const r = await callAgent(role, prompt, Object.assign({ signal: sig, onText: ({ text }) => { const pv = document.getElementById('ag-live-' + id); if (pv) pv.textContent = text.slice(-400); } }, opts || {}));
      const val = asJSON ? parseJSON(r.text) : r.text;
      setStatus(id, 'done', { model: r.modelApplied || (r.tierApplied ? r.tierApplied + ' tier' : r.model), seconds: r.seconds });
      log(id, `done in ${r.seconds.toFixed(1)} s` + (r.provider === 'claude' && r.model && !r.modelApplied ? ` (asked for ${r.model}; your plan answered on the ${r.tierApplied} tier)` : ''));
      return val;
    } catch (e) {
      setStatus(id, e.code === 'cancelled' ? 'stopped' : 'failed', { error: e.message || e.code });
      log(id, 'failed: ' + (e.code || '') + ' ' + (e.message || ''));
      if (['not_granted', 'sampling_disabled', 'no_provider', 'rate_limited', 'session_expired', 'cancelled'].includes(e.code)) throw e;
      return null;
    }
  };
  try {
    // Stage 1: plan
    const plan = await go('supervisor', promptPlan(facts, team.experts), {}, true) || { focus: '', questions: {}, experts: [{ persona: 'traffic operations engineer', why: '' }, { persona: 'statistician', why: '' }, { persona: 'optimal design mathematician', why: '' }], library_queries: [] };
    if (Array.isArray(plan.experts)) plan.experts = plan.experts.slice(0, team.experts);
    run.out.plan = plan; renderAgentViews();
    setStatus('supervisor', 'waiting', { note: 'plan done' });
    // Stage 2: every analyst instance, personal analysts and librarians, three at a time
    const tasks = [];
    for (const rid of ANALYST_IDS) {
      run.out.drafts[rid] = run.inst[rid].map(r => ({ id: r.id, lens: r.lens.name, text: null }));
      run.inst[rid].forEach((r, k) => tasks.push(() => {
        let pr = rid === 'personal' ? promptPersonal(facts, plan, r) : promptAnalyst(r, facts, plan);
        if (rid === 'forecast' && !facts.prospective) pr += '\n(The prospective certificate was turned off for this run; say so and describe what turning it on would test.)';
        return go(r.id, pr).then(v => { run.out.drafts[rid][k].text = v; });
      }));
    }
    const libOut = [];
    const toolsOK = r => providerFor(r) !== 'claude' || !claudeLimits || claudeLimits.tools !== false;
    run.inst.librarian.forEach(r => tasks.push(() => {
      const tools = [
        { name: 'search_library', description: 'Search the checked library of sources. Returns up to 8 {id, title, who, year} matches for a short query.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, execute: inp => { log(r.id, 'searched: ' + String(inp.query).slice(0, 60)); return searchLibrary(inp.query); } },
        { name: 'get_source', description: 'Get one library source by id: title, authors, year, url and topic tags.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, execute: inp => { const x = libById[String(inp.id)]; if (!x) throw new Error('no such id'); return x; } }
      ];
      return go(r.id, promptLibrarian(facts, plan, !toolsOK(r), r), toolsOK(r) ? { tools } : {}, true).then(v => {
        if (v && Array.isArray(v.sources)) { const bad = v.sources.filter(x => !libById[x.id]); v.sources = v.sources.filter(x => libById[x.id]); if (bad.length) log(r.id, `removed ${bad.length} id(s) not in the library: ${bad.map(b => b.id).join(', ')}`); }
        libOut.push({ role: r, v });
      });
    }));
    let next = 0;
    const worker = async () => { while (next < tasks.length) { const k = next++; await tasks[k](); renderAgentViews(); } };
    await Promise.all([worker(), worker(), worker()]);
    run.out.librarian = libOut.some(x => x.v) ? mergeLibrarians(libOut) : null;
    // Proofreader on every draft
    setStatus('proofreader', 'thinking');
    run.flags = [];
    let nd = 0;
    ANALYST_IDS.forEach(rid => draftsOf(rid).forEach(d => { if (d.text) { nd++; proofread(d.text, facts).forEach(fl => run.flags.push(Object.assign({ agent: roleById[d.id].name, id: d.id }, fl))); } }));
    setStatus('proofreader', run.flags.length ? 'flagged' : 'done', { note: run.flags.length + ' number(s) not found in the facts' });
    log('proofreader', `checked ${nd} drafts; ${run.flags.length} unverified number(s)`);
    renderAgentViews();
    // Stage 3: experts and every critic, in parallel
    const libTxt = run.out.librarian ? run.out.librarian.sources.map(x => `${libById[x.id].title} (${x.use})`).join('; ') : 'none';
    const dt = draftsText();
    const critOut = [];
    const [experts] = await Promise.all([
      go('experts', promptExperts(facts, plan, dt), {}, true),
      ...run.inst.critic.map(r => go(r.id, promptCritic(facts, dt, run.flags, libTxt, r), {}, true).then(v => critOut.push({ role: r, v })))
    ]);
    run.out.experts = experts;
    run.out.critic = critOut.some(x => x.v) ? mergeCritics(critOut) : null;
    renderAgentViews();
    // Stage 4: final summary, proofread, one fix
    const critForSup = run.out.critic ? { overclaims: run.out.critic.overclaims, missed_opportunities: run.out.critic.missed_opportunities, verdicts: run.out.critic.verdicts } : {};
    let final = await go('supervisor', promptFinal(facts, dt, critForSup), {}, true);
    const sumText = F => [F.headline, F.summary, ...(F.highlights || []).map(h => h.title + ' ' + h.detail)].join('\n');
    if (final) {
      const fl = proofread(sumText(final), facts);
      if (fl.length) {
        log('proofreader', `summary has ${fl.length} unverified number(s); sending it back to the supervisor once`);
        const fixed = await go('supervisor', promptFinal(facts, dt, critForSup, fl.map(x => `- ${x.number} in "${x.context}"`).join('\n')), {}, true);
        if (fixed) final = fixed;
        const fl2 = proofread(sumText(final), facts);
        final._flags = fl2;
        log('proofreader', fl2.length ? `${fl2.length} number(s) still unverified after the fix; they are marked on the page` : 'summary fixed: every number found in the facts');
      } else { final._flags = []; log('proofreader', 'summary: every number found in the facts'); }
      setStatus('supervisor', 'done');
    }
    run.out.final = final;
  } catch (e) {
    log('supervisor', 'run stopped: ' + (e.message || e.code));
    run.stopped = e.code === 'not_granted' ? 'You declined to let this page use Claude. Reload to be asked again.' : e.code === 'no_provider' ? e.message : e.code === 'rate_limited' ? 'Claude’s usage limit was reached. Try again later, or use a smaller team.' : e.code === 'cancelled' ? 'Stopped.' : (e.message || 'Stopped.');
  } finally {
    run.running = false; run.finishedAt = new Date();
    $('#ag-run').disabled = false; $('#ag-stop').disabled = true;
    renderAgentViews(); drawPipeline();
  }
}

/* ------------------------------------------------------------------ rendering */
function md(text, flags) {
  if (!text) return '';
  let s = esc(String(text));
  const nums = new Set((flags || []).map(f => esc(f.number.replace(/%$/, ''))));
  const inline = t => {
    t = t.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
    if (nums.size) t = t.replace(/(-?\d[\d,]*\.?\d*)/g, m => nums.has(m) ? `<mark class="unverified" title="The proofreader did not find this number in the facts sheet">${m}</mark>` : m);
    return t;
  };
  const lines = s.split(/\n/); let html = '', list = null;
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const ln of lines) {
    let m;
    if ((m = /^#{1,6}\s+(.*)$/.exec(ln))) { close(); html += `<h5>${inline(m[1])}</h5>`; }
    else if ((m = /^\s*[-*•]\s+(.*)$/.exec(ln))) { if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(ln))) { if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(m[1])}</li>`; }
    else if (!ln.trim()) close();
    else { close(); html += `<p>${inline(ln)}</p>`; }
  }
  close(); return html;
}
const flagsFor = id => run.flags.filter(f => f.id === id);
const modelChip = id => { const st = run.status[id] || {}; const r = roleById[id]; return `<span class="mchip">${esc(String(st.model || (r.model ? r.model : 'script')).replace('claude-', ''))}</span>`; };
const byChips = by => (by || []).map(b => `<span class="pill">${esc(b)}</span>`).join(' ');
const waitingNote = id => { const st = run.status[id]; if (!st) return ''; if (st.st === 'thinking') return `<div class="hint">${esc(roleById[id].name)} is thinking…</div><pre class="live" id="ag-live-${id}"></pre>`; if (st.st === 'failed') return `<div class="note bad">${esc(roleById[id].name)} failed: ${esc(st.error || '')}</div>`; if (st.st === 'waiting') return `<div class="hint">${esc(roleById[id].name)} is waiting for earlier agents.</div>`; return ''; };
const invite = what => `<div class="ag-invite"><p>${what}</p><button type="button" class="primary small" data-goto="agents">Set up and run the agents</button></div>`;

function renderAgentViews() {
  const res = state.res; if (!res || !$('#view-highlights')) return;
  const o = run.out, ran = Object.keys(run.status).length > 0;
  // Highlights
  let h = '';
  if (!ran) h = invite('A supervisor agent reads the computed results, briefs a team of analysts and a critic, and writes the highlights here. The numbers always come from the engine; a script checks every number the agents write.');
  else if (o.final) {
    const F = o.final, fl = F._flags || [];
    h += `<p class="ag-headline">${md(F.headline, fl).replace(/^<p>|<\/p>$/g, '')}</p><div class="ag-sum">${md(F.summary, fl)}</div>`;
    h += `<div class="hl-grid">${(F.highlights || []).map(x => `<div class="hl ${x.kind === 'guarantee' ? 'g' : x.kind === 'caveat' ? 'c' : 'o'}"><div class="k">${esc(x.kind || 'observation')}</div><div class="t">${md(x.title, fl).replace(/^<p>|<\/p>$/g, '')}</div><div class="d">${md(x.detail, fl)}</div></div>`).join('')}</div>`;
    if ((F.caveats || []).length) h += `<h4>Caveats</h4><ul>${F.caveats.map(c => `<li>${md(c, fl).replace(/^<p>|<\/p>$/g, '')}</li>`).join('')}</ul>`;
    if ((F.next_steps || []).length) h += `<h4>Next steps</h4><ol>${F.next_steps.map(c => `<li>${md(c, fl).replace(/^<p>|<\/p>$/g, '')}</li>`).join('')}</ol>`;
    h += `<div class="hint">Written by the supervisor ${modelChip('supervisor')} after reading every draft and the critic’s review. ${fl.length ? `<mark class="unverified">Marked numbers</mark> were not found in the facts sheet.` : 'The proofreader found every number in the facts sheet.'}</div>`;
  } else h = run.running ? `<div class="hint">The supervisor writes this page last, after the analysts and the critic.</div>${o.plan ? `<p class="ag-headline">${esc(o.plan.focus || '')}</p><div class="hint">That is the supervisor’s plan; the final summary replaces it.</div>` : ''}` : `<div class="note warn">${esc(run.stopped || 'The run ended before the summary was written.')}</div>`;
  $('#view-highlights').innerHTML = h;
  // Analysis
  let a = !ran ? invite('Analysts each take one part of the results (the certificate, the forecasts, the data and geometry), and a personal analyst answers your own question. With a bigger team, each part gets several analysts with different angles and models.') : '';
  if (ran) for (const k of ['personal', 'certificate', 'forecast', 'data']) {
    const ds = draftsOf(k);
    const title = k === 'personal' ? 'For your goal' : roleById[k].name;
    if (k === 'personal' && !ds.length) { a += `<section class="ag-card"><header><h3>For your goal</h3></header><div class="hint">Add a goal on the Agents tab and run again to get a personal answer.</div></section>`; continue; }
    if (!ds.length) continue;
    a += `<section class="ag-group"><h3 class="ag-gtitle">${esc(title)}${ds.length > 1 ? ` <span class="pill">${ds.length} agents</span>` : ''}</h3><div class="${ds.length > 1 ? 'ag-multi' : ''}">`;
    for (const d of ds) {
      const fl = flagsFor(d.id);
      a += `<section class="ag-card"><header>${ds.length > 1 ? `<h4 class="lens">${esc(d.lens)}</h4>` : '<span></span>'}${modelChip(d.id)}</header>${d.text ? md(d.text, fl) + (fl.length ? `<div class="hint"><mark class="unverified">Marked</mark>: ${fl.length} number(s) the proofreader could not find in the facts sheet.</div>` : '<div class="hint">Proofreader: every number found in the facts sheet.</div>') : waitingNote(d.id)}</section>`;
    }
    a += `</div></section>`;
  }
  $('#view-analysis').innerHTML = a;
  // Expert commentary
  let x = !ran ? invite('A panel of three experts, chosen by the supervisor to fit your kind of data, comments on the findings and on each other.') : '';
  if (o.experts && o.experts.panel) x += o.experts.panel.map(p => `<section class="ag-card"><header><h3>${esc(p.persona)}</h3>${modelChip('experts')}</header>${md(p.comment)}<p><b>Agrees with:</b> ${esc(p.agrees_with || '')}</p><p><b>Disagrees with:</b> ${esc(p.disagrees_with || '')}</p></section>`).join('') + (o.experts.consensus ? `<p class="ag-headline small">${esc(o.experts.consensus)}</p>` : '') + `<div class="hint">These are simulated perspectives written by one model, not real experts.</div>`;
  else if (ran) x += waitingNote('experts');
  $('#view-experts').innerHTML = x;
  // Sources
  let so = !ran ? invite('The librarian searches a checked library of sources with page tools and explains why each one matters here. It cannot add references that are not in the library.') : '';
  if (o.librarian) {
    so += `<div class="tablewrap"><table class="t"><tr><th>Source</th><th>Why it matters here</th></tr>${o.librarian.sources.map(s => { const L = libById[s.id]; return `<tr><td>${L.url ? `<a href="${esc(L.url)}">${esc(L.title)}</a>` : esc(L.title)}<div class="hint">${esc(L.who)}, ${L.year}${o.librarian.n > 1 && s.by > 1 ? ` · picked by ${s.by} librarians` : ''}</div></td><td>${esc(s.use || '')}</td></tr>`; }).join('')}</table></div>`;
    if ((o.librarian.gaps || []).length) so += `<h4>Gaps: topics with no source in the library</h4><ul>${o.librarian.gaps.map(g => `<li>${esc(g)}</li>`).join('')}</ul>`;
    so += `<div class="hint">Picked by ${o.librarian.n > 1 ? o.librarian.n + ' librarians' : 'the librarian'} from ${LIBRARY.length} checked sources. Ids outside the library are removed by the page.</div>`;
  } else if (ran) so += (run.inst.librarian || []).map(r => waitingNote(r.id)).join('');
  $('#view-sources').innerHTML = so;
  // Future work
  let fw = !ran ? invite('The critic runs on the most capable model, thinking hard. It looks for overclaims, missed opportunities and future work.') : '';
  if (o.critic) {
    const C = o.critic;
    if (C.verdicts.length === 1) fw += `<p class="ag-headline">${esc(C.verdicts[0].verdict)}</p>`; else if (C.verdicts.length) fw += `<div class="verdicts">${C.verdicts.map(v => `<div class="vd"><div class="k">${esc(v.by)} critic · ${esc(String(v.model).replace('claude-', ''))}</div><p>${esc(v.verdict)}</p></div>`).join('')}</div>`;
    fw += `<div class="twocol"><div><h4>Missed opportunities in this analysis</h4>${(C.missed_opportunities || []).map(m => `<div class="ag-item"><div class="t">${esc(m.title)} <span class="pill">${esc(m.effort || '')}</span> ${C.verdicts.length > 1 ? byChips(m.by) : ''}</div><div>${esc(m.why || '')}</div><div class="hint">How: ${esc(m.how || '')}</div></div>`).join('') || '<div class="hint">None listed.</div>'}</div>
      <div><h4>Future work</h4>${(C.future_work || []).map(m => `<div class="ag-item"><div class="t">${esc(m.title)} <span class="pill">${esc(m.effort || '')}</span> ${C.verdicts.length > 1 ? byChips(m.by) : ''}</div><div>${esc(m.what_it_would_show || '')}</div></div>`).join('') || '<div class="hint">None listed.</div>'}</div></div>`;
    if ((C.overclaims || []).length) fw += `<h4>Overclaims the critic caught</h4><div class="tablewrap"><table class="t"><tr><th>Claim</th><th>Where</th><th>Why</th><th>Better wording</th></tr>${C.overclaims.map(c => `<tr><td>${esc(c.claim)}${C.verdicts.length > 1 ? '<div>' + byChips(c.by) + '</div>' : ''}</td><td>${esc(c.where || '')}</td><td>${esc(c.why || '')}</td><td>${esc(c.fix || '')}</td></tr>`).join('')}</table></div>`;
    if ((C.questions_for_authors || []).length) fw += `<h4>Questions to answer before publishing</h4><ul>${C.questions_for_authors.map(q => `<li>${esc(q.text)}</li>`).join('')}</ul>`;
    fw += `<div class="hint">${C.verdicts.length > 1 ? `Merged from ${C.verdicts.length} critics with different angles; items several critics raised are listed once with each name.` : 'Written by the critic.'}</div>`;
  } else if (ran) fw += (run.inst.critic || []).map(r => waitingNote(r.id)).join('');
  $('#view-future').innerHTML = fw;
  // Agents tab: log, prompts
  const lg = $('#ag-log'); if (lg) lg.innerHTML = renderLog();
  const pr = $('#ag-prompts'); if (pr) pr.innerHTML = run.prompts ? Object.entries(run.prompts).map(([k, p]) => `<details class="more"><summary>${esc(roleById[k].name)}</summary><pre class="code">${esc(p)}</pre></details>`).join('') : '';
  const exp = $('#ag-export'); if (exp) exp.disabled = !o.final && !o.critic;
  $$('[data-goto]').forEach(b => b.onclick = () => showRTab(b.dataset.goto));
  drawPipeline();
}
function renderLog() { return run.log.length ? run.log.map(l => `<div><span class="num">${l.t.toLocaleTimeString()}</span> <b>${esc(roleById[l.id] ? roleById[l.id].name : l.id)}</b> ${esc(l.msg)}</div>`).join('') : '<div class="hint">Nothing yet.</div>'; }

/* pipeline drawing: four stages, the supervisor running along the bottom */
function drawPipeline() {
  const el = $('#ag-pipe'); if (!el) return;
  const col = st => ({ thinking: '#c08512', done: '#1f7a4a', flagged: '#a8452e', failed: '#a8452e', stopped: '#66796a', skipped: '#cfdfc9' }[st] || '#a9c3a0');
  // A role with several copies is drawn as one box with a stack behind it and a count.
  const agg = id => {
    const ids = (run.inst && run.inst[id] && run.inst[id].length) ? run.inst[id].map(r => r.id) : [id];
    const sts = ids.map(i => (run.status[i] || {}));
    const has = k => sts.some(x => x.st === k);
    const st = sts.every(x => !x.st) ? (run.status[id] || {}).st || 'idle' : has('thinking') ? 'thinking' : has('waiting') ? 'waiting' : sts.every(x => x.st === 'failed') ? 'failed' : has('failed') ? 'flagged' : (run.status[id] || {}).st === 'skipped' ? 'skipped' : 'done';
    const nDone = sts.filter(x => x.st === 'done').length;
    const models = [...new Set(ids.map(i => String((run.status[i] || {}).model || (roleById[i] && roleById[i].model) || 'script').replace('claude-', '')))];
    const secs = Math.max(0, ...sts.map(x => x.seconds || 0));
    return { n: ids.length, st, nDone, models, secs };
  };
  const planned = id => run.inst && run.inst[id] ? run.inst[id].length : (TEAM_ROLES.includes(id) ? settings.team[id] : id === 'experts' ? settings.team.experts : 1);
  const node = (id, x, y, w) => {
    const r = roleById[id], a = agg(id), n = Math.max(a.n, planned(id)), st = a.st;
    const stack = n > 1 && TEAM_ROLES.includes(id) ? `<rect x="${x + 6}" y="${y - 5}" width="${w}" height="58" rx="6" fill="#f3f7f0" stroke="#bcd0b5"/>` + (n > 2 ? `<rect x="${x + 3}" y="${y - 2.5}" width="${w}" height="58" rx="6" fill="#f7faf5" stroke="#bcd0b5"/>` : '') : '';
    const count = n > 1 ? `<text x="${x + w - 10}" y="${y + 20}" class="pc" text-anchor="end">×${n}${id === 'experts' ? ' voices' : ''}</text>` : '';
    const stTxt = st === 'idle' ? '' : (a.n > 1 && st !== 'done' ? `${a.nDone}/${a.n} done` : st) + (a.secs ? ' · ' + a.secs.toFixed(0) + ' s' : '');
    return `<g>${stack}<rect x="${x}" y="${y}" width="${w}" height="58" rx="6" fill="#fff" stroke="${col(st)}" stroke-width="${st === 'thinking' ? 2.5 : 1.4}"/><circle cx="${x + 14}" cy="${y + 16}" r="5" fill="${col(st)}"/><text x="${x + 26}" y="${y + 20}" class="pn">${esc(r.name)}</text>${count}<text x="${x + 12}" y="${y + 38}" class="pm">${esc(a.models.join(' + '))}</text><text x="${x + 12}" y="${y + 52}" class="ps">${esc(stTxt)}</text></g>`;
  };
  const W = 900;
  el.innerHTML = `<svg viewBox="0 -6 ${W} 378" role="img" aria-label="Agent pipeline">
    <style>.pn{font:600 12px var(--sans);fill:#1c2e21}.pm{font:11px var(--mono);fill:#405645}.ps{font:11px var(--sans);fill:#66796a}.st{font:600 10.5px var(--mono);fill:#66796a;letter-spacing:.08em}.pc{font:600 12px var(--mono);fill:#2e5b3c}</style>
    <defs><marker id="pa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#7f9483"/></marker></defs>
    <text x="10" y="16" class="st">1 · ENGINE</text><text x="190" y="16" class="st">2 · ANALYZE</text><text x="440" y="16" class="st">3 · CHALLENGE</text><text x="690" y="16" class="st">4 · WRITE</text>
    <g><rect x="10" y="28" width="160" height="120" rx="6" fill="#ebf2e7" stroke="#a9c3a0"/><text x="22" y="50" class="pn">Certificate engine</text><text x="22" y="68" class="ps">numbers by code, not AI</text><text x="22" y="86" class="ps">→ facts sheet</text><text x="22" y="104" class="pm">${state.res ? state.res.recs.length.toLocaleString() + ' transitions' : ''}</text></g>
    ${node('certificate', 190, 28, 220)}${node('forecast', 190, 94, 220)}${node('data', 190, 160, 220)}${node('personal', 190, 226, 220)}
    ${node('librarian', 440, 28, 220)}${node('proofreader', 440, 94, 220)}${node('experts', 440, 160, 220)}${node('critic', 440, 226, 220)}
    <g><rect x="690" y="28" width="200" height="120" rx="6" fill="#ebf2e7" stroke="#a9c3a0"/><text x="702" y="50" class="pn">Tabs</text><text x="702" y="68" class="ps">Highlights &amp; summary</text><text x="702" y="84" class="ps">Analysis · Expert commentary</text><text x="702" y="100" class="ps">Sources · Future work</text></g>
    <path d="M170 88H186" stroke="#7f9483" marker-end="url(#pa)"/><path d="M410 123H436" stroke="#7f9483" marker-end="url(#pa)"/><path d="M660 88H686" stroke="#7f9483" marker-end="url(#pa)"/>
    <g>${node('supervisor', 10, 304, 880)}</g>
    <text x="300" y="344" class="ps">plans the run · briefs each analyst · gates the drafts · writes the summary · one fix if the proofreader flags it</text>
  </svg>`;
}

/* ------------------------------------------------------------------ panels and tabs */
function showRTab(name) {
  $$('.rtabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.rtab === name ? 'true' : 'false'));
  $('#out').hidden = name !== 'numbers';
  $$('.agview').forEach(v => { v.hidden = v.dataset.view !== name; });
}
function ensureTabs() {
  if ($('#rtabs')) return;
  const host = $('#results');
  const nav = document.createElement('nav');
  nav.className = 'rtabs'; nav.id = 'rtabs'; nav.hidden = true; nav.setAttribute('role', 'tablist');
  nav.innerHTML = [['numbers', 'Numbers'], ['highlights', 'Highlights & summary'], ['analysis', 'Analysis'], ['experts', 'Expert commentary'], ['sources', 'Sources'], ['future', 'Future work & missed opportunities'], ['agents', 'Agents']].map(([k, l]) => `<button type="button" role="tab" data-rtab="${k}" aria-selected="${k === 'numbers'}">${l}</button>`).join('');
  host.insertBefore(nav, $('#out'));
  const views = document.createElement('div');
  views.innerHTML = ['highlights', 'analysis', 'experts', 'sources', 'future'].map(k => `<section class="panel agview" data-view="${k}" hidden><div id="view-${k}"></div></section>`).join('') + `<section class="panel agview" data-view="agents" hidden id="view-agents"></section>`;
  host.appendChild(views);
  nav.addEventListener('click', e => { const b = e.target.closest('button[data-rtab]'); if (b) showRTab(b.dataset.rtab); });
}
function renderAgentsPanel() {
  const el = $('#view-agents'); if (!el) return;
  const mode = window.__agentMock ? 'Test mode (mock agents)' : claudeSample ? 'Your Claude account (this page asks before the first call)' : (settings.anthropicKey || settings.openaiKey) ? 'Your API key' : 'Not connected';
  el.innerHTML = `<header class="ag-head"><h2>The agent team</h2><span class="aside">${esc(mode)}</span></header>
  <p class="lead">Each agent gets a written brief and the facts sheet, never your raw data. The engine computes every number; agents interpret. A script checks every number they write, the critic argues against the drafts, and the supervisor fixes what is flagged once. You choose how big the team is: extra agents on a role each take a different angle and, if you like, a different model.</p>
  <div class="grid2" style="max-width:900px"><label class="fld"><span>Your goal (optional): what do you want to know or decide?</span><textarea id="ag-goal" rows="3" placeholder="e.g. I can move two mobile counters each hour. How often would I need to move them, and how far?"></textarea></label>
  <div class="fld"><span>&nbsp;</span><div class="row"><button type="button" class="primary small" id="ag-run">Run the agents</button><button type="button" id="ag-stop" disabled>Stop</button><button type="button" id="ag-export" disabled>Save report (Markdown)</button></div><div class="hint" id="ag-msg"></div></div></div>
  <div class="teambox"><div class="row" style="align-items:flex-end;gap:14px;flex-wrap:wrap">
    <label class="fld" style="min-width:300px"><span>Team size</span><select id="ag-preset">${Object.entries(PRESETS).map(([k, v]) => `<option value="${k}"${settings.preset === k ? ' selected' : ''}>${esc(v.label)}</option>`).join('')}<option value="custom"${settings.preset === 'custom' ? ' selected' : ''}>Custom</option></select></label>
    ${[['certificate', 'Certificate'], ['forecast', 'Forecast'], ['data', 'Data & geometry'], ['personal', 'Personal'], ['librarian', 'Librarians'], ['experts', 'Expert voices'], ['critic', 'Critics']].map(([k, l]) => `<label class="fld num"><span>${l}</span><input type="number" min="${k === 'experts' ? 2 : 1}" max="${TEAM_MAX[k]}" value="${settings.team[k]}" data-team="${k}"></label>`).join('')}
    <label class="chk"><input type="checkbox" id="ag-diverse"${settings.diverse ? ' checked' : ''}> extra copies use different models</label></div>
    <div class="hint" id="ag-est"></div></div>
  <div class="chart" id="ag-pipe" style="margin:10px 0"></div>
  <details class="more"><summary>Models and providers</summary>
    <div class="tablewrap"><table class="t" id="ag-models"><tr><th>Agent</th><th>Job</th><th>Provider</th><th>Model</th><th>Why this model</th></tr>
    ${ROLES.filter(r => r.model).map(r => `<tr><td>${esc(r.name)}</td><td>${esc(r.job)}</td><td><select data-role="${r.id}" data-k="provider"><option value="">default</option><option value="claude">Claude account</option><option value="anthropic">Anthropic key</option><option value="openai">OpenAI-compatible</option></select></td><td><input type="text" data-role="${r.id}" data-k="model" placeholder="${esc(r.model)}" style="min-width:170px"></td><td class="hint">${esc(r.why)}${r.effort ? ', effort ' + r.effort : ''}</td></tr>`).join('')}
    </table></div>
    <div class="grid3" style="margin-top:8px"><label class="fld"><span>Anthropic API key</span><input type="password" id="ag-akey" placeholder="sk-ant-…" autocomplete="off"></label><label class="fld"><span>OpenAI-compatible key</span><input type="password" id="ag-okey" placeholder="sk-…" autocomplete="off"></label><label class="fld"><span>OpenAI-compatible base URL</span><input type="text" id="ag-obase" value="${esc(settings.openaiBase)}"></label></div>
    <div class="hint">On claude.ai, agents run on your Claude account and the named models are used when your plan allows; otherwise Claude answers on the closest tier and the log says so. API keys are for copies of this page served elsewhere (GitHub Pages, your computer): they stay in this tab’s memory and go only to the provider you choose. An OpenAI-compatible endpoint such as OpenRouter lets you give agents models from other companies.</div>
  </details>
  <details class="more"><summary>What the agents see (facts sheet)</summary><pre class="code" id="ag-facts"></pre></details>
  <details class="more"><summary>Prompts sent in the last run</summary><div id="ag-prompts"></div></details>
  <h4>Log</h4><div id="ag-log" class="ag-log"></div>`;
  const est = () => {
    const goal = !!(($('#ag-goal') || {}).value || '').trim(), n = callsFor(settings.team, goal);
    const pools = settings.diverse ? ' Extra analysts rotate through Sonnet, Opus and Haiku; extra critics through Fable, Opus and Sonnet; extra librarians use Sonnet.' : ' Every copy uses its role’s model.';
    $('#ag-est').textContent = `About ${n} to ${n + 1} model calls per run (${n <= 12 ? 'a few minutes' : n <= 25 ? 'roughly five to ten minutes' : 'ten minutes or more'}${claudeSample ? ', on your own Claude usage' : ''}). Copies run three at a time.` + pools;
    drawPipeline();
  };
  $('#ag-preset').onchange = e => { settings.preset = e.target.value; if (PRESETS[settings.preset]) { settings.team = Object.assign({}, PRESETS[settings.preset].team); $$('[data-team]').forEach(i => { i.value = settings.team[i.dataset.team]; }); } est(); };
  $$('[data-team]').forEach(i => i.addEventListener('change', e => { const k = e.target.dataset.team, v = Math.max(+e.target.min, Math.min(TEAM_MAX[k], Math.round(+e.target.value || 1))); e.target.value = v; settings.team[k] = v; settings.preset = 'custom'; $('#ag-preset').value = 'custom'; est(); }));
  $('#ag-diverse').onchange = e => { settings.diverse = e.target.checked; est(); };
  $('#ag-goal').addEventListener('input', est);
  est();
  $('#ag-run').onclick = runAll;
  $('#ag-stop').onclick = () => run.ctl && run.ctl.abort();
  $('#ag-export').onclick = exportReport;
  $('#ag-akey').oninput = e => { settings.anthropicKey = e.target.value.trim(); };
  $('#ag-okey').oninput = e => { settings.openaiKey = e.target.value.trim(); };
  $('#ag-obase').oninput = e => { settings.openaiBase = e.target.value.trim(); };
  $$('#ag-models [data-role]').forEach(inp => inp.addEventListener('change', e => { const r = e.target.dataset.role, k = e.target.dataset.k; settings.perRole[r] = Object.assign(settings.perRole[r] || {}, { [k]: e.target.value.trim() }); }));
  const fe = $('#ag-facts'); if (fe && state.res) fe.textContent = JSON.stringify(buildFacts(null), null, 1).slice(0, 20000);
  if (run.running) { $('#ag-run').disabled = true; $('#ag-stop').disabled = false; }
  drawPipeline(); renderAgentViews();
}
function exportReport() {
  const o = run.out; const L = [];
  L.push(`# Agent report: ${run.facts.dataset.name}`, '', `Generated ${new Date().toISOString()} by the movement-certificate tool. Numbers come from the engine; text from the agents listed at the end.`, '');
  if (o.final) { L.push('## Highlights & summary', '', `**${o.final.headline}**`, '', o.final.summary || '', ''); (o.final.highlights || []).forEach(h => L.push(`- **${h.title}** (${h.kind}): ${h.detail}`)); L.push(''); if ((o.final.caveats || []).length) { L.push('Caveats:', ...o.final.caveats.map(c => '- ' + c), ''); } }
  for (const k of ['personal', 'certificate', 'forecast', 'data']) draftsOf(k).filter(d => d.text).forEach(d => L.push(`## ${k === 'personal' ? 'For your goal' : roleById[k].name}${d.lens ? ' (' + d.lens + ')' : ''}`, '', `_${(run.status[d.id] || {}).model || roleById[d.id].model}_`, '', d.text, ''));
  if (o.experts && o.experts.panel) { L.push('## Expert commentary (simulated)', ''); o.experts.panel.forEach(p => L.push(`### ${p.persona}`, '', p.comment, '', `Agrees with: ${p.agrees_with}`, `Disagrees with: ${p.disagrees_with}`, '')); }
  if (o.librarian) { L.push('## Sources', ''); o.librarian.sources.forEach(s => { const x = libById[s.id]; L.push(`- ${x.title} (${x.who}, ${x.year})${x.url ? ' ' + x.url : ''}: ${s.use}`); }); L.push(''); }
  if (o.critic) { L.push('## Future work & missed opportunities', ''); (o.critic.verdicts || []).forEach(v => L.push(`> ${v.by} critic (${v.model}): ${v.verdict}`, ''));  (o.critic.missed_opportunities || []).forEach(m => L.push(`- Missed: **${m.title}** (${m.effort}): ${m.why} How: ${m.how}`)); (o.critic.future_work || []).forEach(m => L.push(`- Future: **${m.title}** (${m.effort}): ${m.what_it_would_show}`)); (o.critic.overclaims || []).forEach(c => L.push(`- Overclaim: "${c.claim}" (${c.where}). ${c.why} Better: ${c.fix}`)); (o.critic.questions_for_authors || []).forEach(q => L.push(`- Question: ${q.text}`)); L.push(''); }
  L.push('## Agents and models', ''); Object.keys(run.status).forEach(id => { const s = run.status[id], r = roleById[id]; if (r && s.st) L.push(`- ${r.name}: ${s.model || r.model || 'script'}, ${s.st}${s.seconds ? ', ' + s.seconds.toFixed(1) + ' s' : ''}`); });
  L.push('', `Proofreader: ${run.flags.length} unverified number(s) in the drafts.`);
  A.saveBlob('agent_report.md', new Blob([L.join('\n')], { type: 'text/markdown' }), $('#ag-msg'));
}

/* ------------------------------------------------------------------ intake agent (sidebar, step 1) */
function ensureIntake() {
  if ($('#intake-box')) return;
  const meta = $('#data-meta'); if (!meta) return;
  const box = document.createElement('div'); box.id = 'intake-box';
  box.innerHTML = `<div class="row" style="margin-top:6px"><button type="button" id="intake-go">Check my data with the intake agent</button></div><div id="intake-out" class="meta"></div>`;
  meta.parentNode.insertBefore(box, meta.nextSibling);
  $('#intake-go').onclick = async () => {
    const prof = A.profileForAgent(); const out = $('#intake-out');
    if (!prof) { out.textContent = 'Load data first.'; return; }
    if (!providerFor(roleById.intake)) { out.innerHTML = '<div class="note warn">No model provider here. Open this page on claude.ai, or add an API key on the Agents tab after a run.</div>'; return; }
    $('#intake-go').disabled = true; out.innerHTML = '<div class="hint">The intake agent is reading the file profile…</div>';
    try {
      const r = await callAgent(roleById.intake, promptIntake(prof), {});
      const v = parseJSON(r.text);
      const sug = v.suggested || {};
      out.innerHTML = `<div class="note"><b>${esc(v.data_type || '')}</b><div>${esc(v.explanation || '')}</div>${(v.warnings || []).map(w => `<div style="color:var(--bad)">${esc(w)}</div>`).join('')}${Object.keys(sug).length ? `<div class="hint">Suggested: ${Object.entries(sug).map(([k, x]) => esc(k) + ' = ' + esc(String(x))).join(', ')}</div><div class="row"><button type="button" id="intake-apply">Apply these settings</button></div>` : ''}<div class="hint">${esc(r.modelApplied || r.model || '')} · ${r.seconds.toFixed(1)} s</div></div>`;
      const ap = $('#intake-apply'); if (ap) ap.onclick = () => { A.applySettings(sug); ap.disabled = true; ap.textContent = 'Applied'; };
    } catch (e) { out.innerHTML = `<div class="note bad">${esc(e.code === 'not_granted' ? 'You declined to let this page use Claude.' : (e.message || e.code))}</div>`; }
    finally { $('#intake-go').disabled = false; }
  };
}

/* ------------------------------------------------------------------ hooks */
window.CertAgents = {
  onResults() { ensureTabs(); $('#rtabs').hidden = false; Object.assign(run, { status: {}, out: {}, log: [], flags: [], prompts: null, stopped: null }); renderAgentsPanel(); showRTab('numbers'); },
  onClear() { if ($('#rtabs')) { $('#rtabs').hidden = true; $$('.agview').forEach(v => { v.hidden = true; }); } if (run.ctl && run.running) run.ctl.abort(); },
  onData() { ensureIntake(); const o = $('#intake-out'); if (o) o.innerHTML = ''; },
  _test: { buildFacts, proofread, parseJSON, searchLibrary, LIBRARY, ROLES, run, runAll }
};
ensureIntake();
})();
