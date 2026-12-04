(function () {
'use strict';
const E = window.CertEngine;
const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
const COL = { s1: '#1f7a4a', s2: '#2f6db5', s3: '#c08512', bad: '#a8452e', ink3: '#66796a', line: '#a9c3a0', soft: '#cfdfc9' };
const BLOCKS = ['train', 'tune', 'calibration', 'test'];

const state = { table: null, fileName: null, dataset: null, sub: null, coordsTable: null, distTable: null, extTable: null, res: null, input: null, runs: [], model: null, detail: null, worker: null };

/* ============================== formatting ============================== */
const fmt = (x, d = 3) => {
  if (x == null || Number.isNaN(x)) return '–';
  if (x === Infinity) return '∞'; if (x === -Infinity) return '−∞';
  const a = Math.abs(x);
  if (a !== 0 && (a < 1e-3 || a >= 1e5)) return x.toExponential(2);
  return (+x.toFixed(d)).toString();
};
const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '–';
const frac = (a, b) => `${a.toLocaleString()}<span class="den"> / ${b.toLocaleString()}</span>`;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pad = n => String(n).padStart(2, '0');
function fmtTime(ms, span) {
  if (ms == null) return '';
  const d = new Date(ms);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (span != null && span > 5 * 86400000) return date;
  if (span != null && span < 86400000) return time;
  return date + ' ' + time;
}
function setStatus(msg, kind) { const s = $('#status'); s.textContent = msg || ''; s.style.color = kind === 'bad' ? COL.bad : ''; }
function progress(p) { const b = $('#prog'); b.style.display = p == null ? 'none' : 'block'; $('#prog > div').style.width = ((p || 0) * 100).toFixed(1) + '%'; }

/* ============================== parsing ============================== */
const MISSING = new Set(['', 'na', 'nan', 'null', 'none', '-', '?', 'n/a', '#n/a', 'inf', '-inf']);
const isMissingTok = s => MISSING.has(String(s).trim().toLowerCase());
const isNumTok = s => { const t = String(s).trim(); return t !== '' && Number.isFinite(+t); };
function parseTime(s) {
  if (s == null) return NaN;
  let t = String(s).trim();
  if (!t) return NaN;
  if (/^-?\d+(\.\d+)?$/.test(t)) { const v = +t; if (v > 1e11) return v; if (v > 1e9) return v * 1000; return NaN; }
  if (/^\d{4}-\d{2}-\d{2}[ T]\d/.test(t)) { t = t.replace(' ', 'T'); if (!/(Z|[+-]\d{2}:?\d{2})$/.test(t)) t += 'Z'; }
  else if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00Z';
  const v = Date.parse(t);
  return Number.isFinite(v) ? v : NaN;
}
function splitLine(line, d) {
  if (d === 'ws') return line.trim().split(/\s+/);
  if (line.indexOf('"') < 0) return line.split(d);
  const out = []; let cur = '', inq = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inq) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inq = false; } else cur += ch; }
    else if (ch === '"') inq = true; else if (ch === d) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out;
}
function parseDelimited(text) {
  const lines = text.split(/\r\n|\n|\r/).filter(l => l.trim() !== '' && !/^\s*#/.test(l));
  if (!lines.length) throw new Error('The file is empty.');
  let delim = null, best = 0;
  for (const d of [',', '\t', ';', '|']) {
    const counts = lines.slice(0, 30).map(l => splitLine(l, d).length);
    if (counts[0] > 1 && counts.every(c => c === counts[0]) && counts[0] > best) { best = counts[0]; delim = d; }
  }
  if (!delim) { for (const d of [',', '\t', ';']) if (lines[0].includes(d)) { delim = d; break; } }
  if (!delim) delim = 'ws';
  const rows = lines.map(l => splitLine(l, delim).map(c => c.trim()));
  const r0 = rows[0], r1 = rows[1] || [];
  const nonNum = r => r.filter(c => !isNumTok(c) && !isMissingTok(c) && !Number.isFinite(parseTime(c))).length;
  const isDate = c => !isNumTok(c) && Number.isFinite(parseTime(c));
  const dateColHeader = r0.some((c, j) => !isDate(c) && rows.slice(1, 6).every(r => isDate(r[j])));
  const ints = r0.filter(isNumTok);
  const intHeader = ints.length >= Math.max(2, r0.length - 1) && ints.every(c => /^-?\d+$/.test(c)) && new Set(ints).size === ints.length && r1.some(c => isNumTok(c) && !/^-?\d+$/.test(c));
  const hasHeader = rows.length > 1 && (nonNum(r0) > nonNum(r1) || dateColHeader || intHeader || (r0.length && !isNumTok(r0[r0.length - 1]) && isNumTok(r1[r1.length - 1])));
  const header = hasHeader ? r0.map((h, i) => h || (i === 0 ? 'index' : 'col' + i)) : r0.map((_, i) => 'col' + i);
  return { header, rows: hasHeader ? rows.slice(1) : rows, hadHeader: hasHeader };
}
function parseJSON(text) {
  const j = JSON.parse(text);
  if (j && !Array.isArray(j) && Array.isArray(j.values) && Array.isArray(j.locations)) {
    return { native: j };
  }
  if (Array.isArray(j)) {
    if (!j.length) throw new Error('Empty JSON array.');
    if (Array.isArray(j[0])) {
      const first = j[0];
      const head = first.some(c => typeof c === 'string' && !isNumTok(c) && !Number.isFinite(parseTime(c)));
      const rows = (head ? j.slice(1) : j).map(r => r.map(c => c == null ? '' : String(c)));
      return { header: head ? first.map(String) : first.map((_, i) => 'col' + i), rows };
    }
    if (typeof j[0] === 'object') {
      const keys = []; const seen = new Set();
      j.slice(0, 200).forEach(o => Object.keys(o).forEach(k => { if (!seen.has(k)) { seen.add(k); keys.push(k); } }));
      return { header: keys, rows: j.map(o => keys.map(k => o[k] == null ? '' : String(o[k]))) };
    }
  }
  if (j && Array.isArray(j.data) && Array.isArray(j.columns)) {
    const hasIdx = Array.isArray(j.index);
    return { header: (hasIdx ? ['time'] : []).concat(j.columns.map(String)), rows: j.data.map((r, i) => (hasIdx ? [String(j.index[i])] : []).concat(r.map(c => c == null ? '' : String(c)))) };
  }
  if (j && typeof j === 'object') {
    const keys = Object.keys(j).filter(k => Array.isArray(j[k]));
    if (keys.length) { const L = Math.max(...keys.map(k => j[k].length)); return { header: keys, rows: Array.from({ length: L }, (_, i) => keys.map(k => j[k][i] == null ? '' : String(j[k][i]))) }; }
  }
  throw new Error('Unrecognised JSON layout. See “Data formats”.');
}
function parseNpy(buf) {
  const u8 = new Uint8Array(buf);
  if (u8[0] !== 0x93 || String.fromCharCode(...u8.slice(1, 6)) !== 'NUMPY') throw new Error('Not a .npy file.');
  const major = u8[6];
  const hlen = major === 1 ? (u8[8] | (u8[9] << 8)) : new DataView(buf).getUint32(8, true);
  const hstart = major === 1 ? 10 : 12;
  const header = new TextDecoder('latin1').decode(u8.slice(hstart, hstart + hlen));
  const descr = (header.match(/'descr':\s*'([^']+)'/) || [])[1];
  const fortran = /'fortran_order':\s*True/.test(header);
  const shape = ((header.match(/'shape':\s*\(([^)]*)\)/) || [])[1] || '').split(',').map(s => s.trim()).filter(Boolean).map(Number);
  const body = buf.slice(hstart + hlen);
  const map = { '<f8': Float64Array, '<f4': Float32Array, '<i4': Int32Array, '<i2': Int16Array, '|u1': Uint8Array, '<u1': Uint8Array, '|i1': Int8Array, '<u2': Uint16Array, '<u4': Uint32Array, '<i8': BigInt64Array };
  const Ctor = map[descr];
  if (!Ctor) throw new Error('Unsupported dtype ' + descr + ' (use little-endian float or int).');
  const raw = new Ctor(body);
  let a = Float64Array.from(raw, v => Number(v));
  if (fortran && shape.length > 1) {
    const total = a.length, out = new Float64Array(total);
    const rev = shape.slice().reverse();
    for (let f = 0; f < total; f++) {
      let rem = f; const idx = [];
      for (let k = 0; k < shape.length; k++) { idx.push(rem % shape[k]); rem = Math.floor(rem / shape[k]); }
      let c = 0; for (let k = 0; k < shape.length; k++) c = c * shape[k] + idx[k];
      out[c] = a[f];
    }
    void rev; a = out;
  }
  if (shape.length < 2 || shape.length > 3) throw new Error('Expected a 2-D (time × locations) or 3-D (time × rows × cols) array; got shape (' + shape.join(', ') + ').');
  return { npy: { a, shape } };
}

/* ---------- HDF5 / netCDF4 (pandas HDFStore, METR-LA, PEMS-BAY, OISST) via jsfive ---------- */
let jsfiveP = null;
function loadJsfive() {
  if (window.hdf5) return Promise.resolve(window.hdf5);
  if (!jsfiveP) jsfiveP = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/npm/jsfive@0.4.2/dist/browser/hdf5.js';
    sc.onload = () => window.hdf5 ? res(window.hdf5) : rej(new Error('HDF5 reader did not initialise.'));
    sc.onerror = () => { jsfiveP = null; rej(new Error('Could not load the HDF5 reader (jsfive) from cdn.jsdelivr.net. Check the connection, or convert the file to CSV with the snippet under “Data formats”.')); };
    document.head.appendChild(sc);
  });
  return jsfiveP;
}
const toNum = v => typeof v === 'bigint' ? Number(v) : +v;
const toStr = v => typeof v === 'string' ? v.replace(/\0+$/, '') : (v instanceof Uint8Array ? new TextDecoder().decode(v).replace(/\0+$/, '') : String(v));
function walkH5(node, path, out) {
  for (const k of (node.keys || [])) {
    let ch; try { ch = node.get(k); } catch (e) { continue; }
    const p = path + '/' + k;
    if (ch && ch.keys !== undefined && ch.shape === undefined) { out.groups.push({ path: p, node: ch }); walkH5(ch, p, out); }
    else if (ch && ch.shape) out.datasets.push({ path: p, node: ch, shape: ch.shape, dtype: String(ch.dtype) });
  }
  return out;
}
function timeUnitsToMs(units) {
  const m = /^\s*(seconds|minutes|hours|days)\s+since\s+(.+?)\s*$/i.exec(units || '');
  if (!m) return null;
  const base = parseTime(m[2].replace(/ UTC$/i, '').trim().length <= 10 ? m[2].trim() : m[2].trim());
  const mult = { seconds: 1000, minutes: 60000, hours: 3600000, days: 86400000 }[m[1].toLowerCase()];
  return Number.isFinite(base) ? v => base + v * mult : null;
}
async function readH5(file) {
  const h5 = await loadJsfive();
  const ab = await file.arrayBuffer();
  let f;
  try { f = new h5.File(ab, file.name); } catch (e) { throw new Error('Could not open ' + file.name + ' as HDF5: ' + (e.message || e)); }
  const tree = walkH5(f, '', { groups: [], datasets: [] });
  // 1) pandas HDFStore frame (fixed format): METR-LA, PEMS-BAY
  const frame = tree.groups.find(g => g.node.attrs && toStr(g.node.attrs.pandas_type || '') === 'frame' && toNum(g.node.attrs.ndim || 2) === 2);
  if (frame) {
    const g = frame.node, nb = toNum(g.attrs.nblocks || 1);
    const cols = Array.from(g.get('axis0').value, toStr);
    const idxDs = g.get('axis1'), idx = Array.from(idxDs.value, toNum);
    const kind = toStr((idxDs.attrs || {}).kind || '');
    const unit = (/datetime64\[(\w+)\]/.exec(kind) || [])[1] || (/datetime/.test(kind + toStr((idxDs.attrs || {}).index_class || '')) ? 'ns' : null);
    const div = { ns: 1e6, us: 1e3, ms: 1, s: 1e-3 }[unit];
    const times = div ? idx.map(v => v / div) : null;
    const T = idx.length, N = cols.length, a = new Float64Array(T * N).fill(NaN);
    const colIdx = new Map(cols.map((c, i) => [c, i]));
    for (let b = 0; b < nb; b++) {
      const items = Array.from(g.get(`block${b}_items`).value, toStr);
      const vals = g.get(`block${b}_values`); const v = vals.value; const nc = vals.shape[1];
      if (vals.shape[0] !== T) continue;
      items.forEach((it, j) => { const c = colIdx.get(it); if (c == null) return; for (let t = 0; t < T; t++) a[t * N + c] = toNum(v[t * nc + j]); });
    }
    return { h5: { a, T, N, names: cols, times, source: frame.path + ' (pandas frame)', options: [] } };
  }
  // 2) generic: the largest 2-D/3-D numeric dataset, size-1 axes squeezed (netCDF4 such as OISST sst: time × zlev × lat × lon)
  const cand = tree.datasets.map(d => ({ ...d, sq: d.shape.filter(x => x > 1) })).filter(d => d.sq.length >= 2 && d.sq.length <= 3 && !/^\|?S|^O/.test(d.dtype))
    .sort((x, y) => y.sq.reduce((p, q) => p * q, 1) - x.sq.reduce((p, q) => p * q, 1));
  if (!cand.length) throw new Error('No 2-D or 3-D numeric array found in ' + file.name + '. Datasets: ' + tree.datasets.map(d => d.path + ' (' + d.shape.join('×') + ')').join(', '));
  const pick = cand[0], ds = pick.node, at = ds.attrs || {};
  const sf = at.scale_factor != null ? toNum(at.scale_factor) : 1, off = at.add_offset != null ? toNum(at.add_offset) : 0;
  const fill = [at._FillValue, at.missing_value].filter(v => v != null).map(toNum);
  const raw = ds.value; const a = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i++) { const v = toNum(raw[i]); a[i] = (fill.includes(v) || !Number.isFinite(v)) ? NaN : v * sf + off; }
  const shape = pick.sq;
  const out = { h5: { a, shape, source: pick.path + ' (' + pick.shape.join('×') + ')', options: cand.map(c => c.path) } };
  // time and lat/lon coordinates if present (netCDF conventions)
  const byName = nm => tree.datasets.find(d => d.path.split('/').pop().toLowerCase() === nm);
  const tDs = byName('time'), latDs = byName('lat') || byName('latitude'), lonDs = byName('lon') || byName('longitude');
  if (tDs && tDs.shape[0] === shape[0]) { const conv = timeUnitsToMs(toStr((tDs.node.attrs || {}).units || '')); if (conv) out.h5.times = Array.from(tDs.node.value, v => conv(toNum(v))); }
  if (shape.length === 3 && latDs && lonDs && latDs.shape[0] === shape[1] && lonDs.shape[0] === shape[2]) {
    const la = Array.from(latDs.node.value, toNum), lo = Array.from(lonDs.node.value, toNum);
    out.h5.latlon = { lat: la, lon: lo.map(v => v > 180 ? v - 360 : v) };
  }
  return out;
}
function h5ToCsvParts(ds) {
  const parts = []; const head = ['time'].concat(ds.names.map(n => /[",\n]/.test(n) ? JSON.stringify(n) : n)).join(',') + '\n'; parts.push(head);
  let buf = '';
  for (let t = 0; t < ds.T; t++) {
    let line = ds.times ? new Date(ds.times[t]).toISOString().replace('T', ' ').replace('.000Z', '') : String(t);
    for (let i = 0; i < ds.N; i++) { const v = ds.X[t * ds.N + i]; line += ',' + (Number.isFinite(v) ? +v.toPrecision(7) : ''); }
    buf += line + '\n';
    if (buf.length > 4e6) { parts.push(buf); buf = ''; }
  }
  parts.push(buf); return parts;
}
async function saveBlob(name, blob, msgEl) {
  try {
    if (window.claude && window.claude.use) {
      const dl = await Promise.race([window.claude.use('downloads'), new Promise(r => setTimeout(() => r(null), 1500))]);
      if (dl) { await dl.save({ filename: name, data: blob }); if (msgEl) msgEl.textContent = 'Saved ' + name + '.'; return; }
    }
  } catch (e) { /* fall through */ }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  if (msgEl) msgEl.textContent = 'Started download of ' + name + '.';
}

async function readAny(file) {
  const name = file.name || 'data';
  if (/\.npy$/i.test(name)) return Object.assign(parseNpy(await file.arrayBuffer()), { name });
  if (/\.(h5|hdf5|he5|nc|nc4|cdf)$/i.test(name)) return Object.assign(await readH5(file), { name });
  if (/\.(npz|xlsx?|parquet)$/i.test(name)) throw new Error('This page does not read ' + name.split('.').pop() + ' files. See “Data formats” for a two-line conversion.');
  const text = await file.text();
  const t = text.trimStart();
  if (/\.json$/i.test(name) || t[0] === '[' || t[0] === '{') return Object.assign(parseJSON(text), { name });
  return Object.assign(parseDelimited(text), { name });
}

/* column profiling and layout detection */
function profile(tab) {
  const n = Math.min(tab.rows.length, 300);
  return tab.header.map((h, c) => {
    let num = 0, tim = 0, miss = 0; const vals = new Set();
    for (let r = 0; r < n; r++) {
      const v = tab.rows[r][c]; if (v == null || isMissingTok(v)) { miss++; continue; }
      if (isNumTok(v)) num++; if (Number.isFinite(parseTime(v)) && !/^-?\d+(\.\d+)?$/.test(String(v).trim())) tim++;
      if (vals.size < 400) vals.add(v);
    }
    const ok = n - miss || 1;
    return { name: h, c, num: num / ok, time: tim / ok, distinct: vals.size, timeName: /^(time|timestamp|date|datetime|ts|t|index|unnamed: ?0)$/i.test(h.trim()) };
  });
}
function guessLayout(tab, prof) {
  const timeCol = prof.find(p => p.time > 0.8) || prof.find(p => p.timeName && p.num < 1) || prof.find(p => p.timeName && tab.rows.length > 1 && isMonotone(tab, p.c));
  const numericCols = prof.filter(p => p.num > 0.95 && p !== timeCol);
  let catCol = prof.find(p => p !== timeCol && p.num < 0.5 && p.time < 0.5);
  let valCol = numericCols.length ? numericCols[numericCols.length - 1] : null;
  let layout = 'wide';
  if (tab.header.length <= 5 && timeCol && tab.rows.length > 20) {
    const distinct = c => { const s = new Set(); for (const r of tab.rows) s.add(r[c]); return s.size; };
    const dT = distinct(timeCol.c);
    if (dT < tab.rows.length * 0.9) {
      const others = prof.filter(p => p !== timeCol).map(p => ({ p, d: distinct(p.c) }));
      const named = others.find(o => /sensor|station|loc|node|site|cell|id|detector|name/i.test(o.p.name));
      const loc = named || others.slice().sort((a, b) => a.d - b.d)[0];
      const vals = others.filter(o => o !== loc && o.p.num > 0.9).sort((a, b) => b.d - a.d);
      if (loc && vals.length && loc.d > 1 && loc.d * dT >= tab.rows.length * 0.5) { layout = 'long'; catCol = loc.p; valCol = vals[0].p; }
    }
  }
  if (layout === 'wide' && !timeCol && catCol && catCol.c === 0 && tab.header.slice(1).filter(h => Number.isFinite(parseTime(h))).length > tab.header.length * 0.6) layout = 'transposed';
  return { layout, timeCol: timeCol ? timeCol.c : -1, catCol: catCol ? catCol.c : -1, valCol: valCol ? valCol.c : -1 };
}
function isMonotone(tab, c) { let prev = -Infinity; for (let r = 0; r < Math.min(50, tab.rows.length); r++) { const v = +tab.rows[r][c]; if (!(v > prev)) return false; prev = v; } return true; }

function num(v, zeroMiss) { if (v == null || isMissingTok(v)) return NaN; const x = +v; if (!Number.isFinite(x)) return NaN; if (zeroMiss && x === 0) return NaN; return x; }

/* Build dataset {X, T, N, names, times, coords, coordKind, gridW} from the loaded source and current options */
function buildDataset() {
  const src = state.table;
  const zeroMiss = $('#zeromiss').checked;
  let ds;
  if (src.demo) {
    const d = src.demo;
    ds = { X: Float64Array.from(d.X), T: d.T, N: d.n, names: d.names.slice(), times: d.times ? d.times.slice() : null, coords: d.coords, coordKind: d.coordKind, gridW: d.gridW, note: d.note };
  } else if (src.native) {
    const j = src.native; const T = j.values.length, N = j.locations.length, X = new Float64Array(T * N);
    j.values.forEach((row, t) => row.forEach((v, i) => { X[t * N + i] = num(v, zeroMiss); }));
    ds = { X, T, N, names: j.locations.map(String), times: j.times ? j.times.map(parseTime) : null, coords: j.coords || null, coordKind: j.coordKind || (j.coords ? 'latlon' : null) };
  } else if (src.h5 && src.h5.names) {
    const h = src.h5; const X = new Float64Array(h.a.length); for (let i = 0; i < X.length; i++) X[i] = num(h.a[i], zeroMiss);
    ds = { X, T: h.T, N: h.N, names: h.names.slice(), times: h.times };
  } else if (src.h5) {
    const h = src.h5, shape = h.shape, T = shape[0], N = shape.length === 3 ? shape[1] * shape[2] : shape[1], W = shape.length === 3 ? shape[2] : null;
    const X = new Float64Array(T * N); for (let i = 0; i < X.length; i++) X[i] = num(h.a[i], zeroMiss);
    ds = { X, T, N, times: h.times || null };
    if (W) {
      if (h.latlon) { ds.names = Array.from({ length: N }, (_, i) => `${h.latlon.lat[Math.floor(i / W)].toFixed(3)},${h.latlon.lon[i % W].toFixed(3)}`); }
      else ds.names = Array.from({ length: N }, (_, i) => `r${Math.floor(i / W)}c${i % W}`);
      ds.coords = Array.from({ length: N }, (_, i) => [i % W, Math.floor(i / W)]); ds.coordKind = 'grid'; ds.gridW = W;
      if (h.latlon) ds.geo = Array.from({ length: N }, (_, i) => [h.latlon.lat[Math.floor(i / W)], h.latlon.lon[i % W]]);
    } else ds.names = Array.from({ length: N }, (_, i) => 'loc' + i);
  } else if (src.npy) {
    const { a, shape } = src.npy;
    const T = shape[0], N = shape.length === 3 ? shape[1] * shape[2] : shape[1];
    const X = new Float64Array(T * N); for (let i = 0; i < X.length; i++) X[i] = num(a[i], zeroMiss);
    const W = shape.length === 3 ? shape[2] : (+$('#gridw').value || N);
    const isGrid = shape.length === 3 || $('#layout').value === 'grid';
    ds = { X, T, N, names: Array.from({ length: N }, (_, i) => isGrid ? `r${Math.floor(i / W)}c${i % W}` : 'loc' + i), times: null, coords: isGrid ? Array.from({ length: N }, (_, i) => [i % W, Math.floor(i / W)]) : null, coordKind: isGrid ? 'grid' : null, gridW: isGrid ? W : null };
  } else {
    const layout = $('#layout').value === 'auto' ? src.guess.layout : $('#layout').value;
    const tc = +$('#timecol').value;
    const hasTime = $('#timecol').value !== '' && tc >= 0;
    if (layout === 'long') {
      const lc = +$('#loccol').value, vc = +$('#valcol').value;
      const tIdx = new Map(), lIdx = new Map(), tKeys = [], lKeys = [];
      for (const r of src.rows) { const tk = hasTime ? r[tc] : ''; const lk = r[lc]; if (!tIdx.has(tk)) { tIdx.set(tk, tKeys.length); tKeys.push(tk); } if (!lIdx.has(lk)) { lIdx.set(lk, lKeys.length); lKeys.push(lk); } }
      const order = tKeys.map((k, i) => [i, hasTime ? parseTime(k) : i]);
      if (hasTime && order.every(o => Number.isFinite(o[1]))) order.sort((a, b) => a[1] - b[1]);
      const pos = new Int32Array(tKeys.length); order.forEach(([i], p) => { pos[i] = p; });
      const T = tKeys.length, N = lKeys.length, X = new Float64Array(T * N).fill(NaN);
      for (const r of src.rows) X[pos[tIdx.get(hasTime ? r[tc] : '')] * N + lIdx.get(r[lc])] = num(r[vc], zeroMiss);
      ds = { X, T, N, names: lKeys.map(String), times: hasTime ? order.map(o => o[1]) : null };
    } else if (layout === 'transposed') {
      const N = src.rows.length, cols = src.header.slice(1), T = cols.length, X = new Float64Array(T * N);
      src.rows.forEach((r, i) => { for (let t = 0; t < T; t++) X[t * N + i] = num(r[t + 1], zeroMiss); });
      const tm = cols.map(parseTime);
      ds = { X, T, N, names: src.rows.map(r => r[0]), times: tm.every(Number.isFinite) ? tm : null };
    } else {
      const locCols = src.header.map((_, c) => c).filter(c => !(hasTime && c === tc) && src.prof[c].num > 0.5);
      let rows = src.rows;
      let times = hasTime ? rows.map(r => parseTime(r[tc])) : null;
      if (times && !times.every(Number.isFinite)) {
        const numeric = rows.map(r => +r[tc]);
        times = numeric.every(Number.isFinite) ? null : null;
      }
      if (times) { const ord = times.map((t, i) => [t, i]).sort((a, b) => a[0] - b[0]); rows = ord.map(o => src.rows[o[1]]); times = ord.map(o => o[0]); }
      const T = rows.length, N = locCols.length, X = new Float64Array(T * N);
      rows.forEach((r, t) => locCols.forEach((c, i) => { X[t * N + i] = num(r[c], zeroMiss); }));
      ds = { X, T, N, names: locCols.map(c => src.header[c]), times };
      if (layout === 'grid') { const W = Math.max(1, +$('#gridw').value || 1); ds.coords = Array.from({ length: N }, (_, i) => [i % W, Math.floor(i / W)]); ds.coordKind = 'grid'; ds.gridW = W; }
    }
  }
  // screen locations by missingness
  const thr = Math.max(0, Math.min(100, +$('#missmax').value)) / 100;
  const keep = [];
  for (let i = 0; i < ds.N; i++) { let miss = 0; for (let t = 0; t < ds.T; t++) if (!Number.isFinite(ds.X[t * ds.N + i])) miss++; ds.missFrac = ds.missFrac || []; ds.missFrac[i] = miss / ds.T; if (miss / ds.T <= thr) keep.push(i); }
  ds.keep = keep;
  // timestamp step and gaps
  if (ds.times) {
    const diffs = []; for (let t = 1; t < ds.T; t++) diffs.push(ds.times[t] - ds.times[t - 1]);
    ds.step = E.median(diffs);
    ds.gapBefore = new Uint8Array(ds.T); let gaps = 0;
    for (let t = 1; t < ds.T; t++) if (Math.abs(ds.times[t] - ds.times[t - 1] - ds.step) > 0.01 * ds.step) { ds.gapBefore[t] = 1; gaps++; }
    ds.gaps = gaps;
  }
  return ds;
}

/* ============================== geometry ============================== */
function haversine(a, b) { const R = 6371, r = Math.PI / 180; const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r; const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }
function matchCoords(ds) {
  // returns {coords: per kept location or null, kind}
  if (state.coordsTable) {
    const tab = state.coordsTable; const H = tab.header.map(h => h.toLowerCase());
    let latC = H.findIndex(h => /^(lat|latitude|y)$/.test(h)), lonC = H.findIndex(h => /^(lon|lng|long|longitude|x)$/.test(h));
    let kind = (latC >= 0 && /lat/.test(H[latC])) ? 'latlon' : 'xy';
    if (latC < 0 || lonC < 0) { lonC = tab.header.length - 1; latC = tab.header.length - 2; const v = tab.rows.slice(0, 50).map(r => +r[latC]); kind = v.every(x => Math.abs(x) <= 90) ? 'latlon' : 'xy'; }
    const names = new Map(); ds.names.forEach((nm, i) => { names.set(String(nm).trim(), i); if (isNumTok(nm)) names.set(String(+nm), i); });
    let best = { c: -1, hits: 0 };
    for (let c = 0; c < tab.header.length; c++) { if (c === latC || c === lonC) continue; let hits = 0; for (const r of tab.rows) { const v = String(r[c]).trim(); if (names.has(v) || (isNumTok(v) && names.has(String(+v)))) hits++; } if (hits > best.hits) best = { c, hits }; }
    const out = new Array(ds.N).fill(null);
    if (best.hits > 0) for (const r of tab.rows) { const v = String(r[best.c]).trim(); const i = names.has(v) ? names.get(v) : names.get(String(+v)); if (i != null) out[i] = kind === 'latlon' ? [+r[latC], +r[lonC]] : [+r[lonC], +r[latC]]; }
    else if (tab.rows.length === ds.N) tab.rows.forEach((r, i) => { out[i] = kind === 'latlon' ? [+r[latC], +r[lonC]] : [+r[lonC], +r[latC]]; });
    const matched = out.filter(Boolean).length;
    return { coords: out, kind, matched };
  }
  if (ds.coords) return { coords: ds.coords, kind: ds.coordKind === 'latlon' ? 'latlon' : ds.coordKind === 'grid' ? 'grid' : ds.coordKind === 'path' ? 'path' : 'xy', matched: ds.N };
  return null;
}
function distLookup(ds) {
  if (!state.distTable) return null;
  const tab = state.distTable;
  const names = new Map(); ds.names.forEach((nm, i) => { names.set(String(nm).trim(), i); if (isNumTok(nm)) names.set(String(+nm), i); });
  const id = v => { const s = String(v).trim(); return names.has(s) ? names.get(s) : (isNumTok(s) ? names.get(String(+s)) : undefined); };
  const edges = [];
  if (tab.header.length === 3 && tab.rows.length > 3) {
    for (const r of tab.rows) { const a = id(r[0]), b = id(r[1]), w = +r[2]; if (a != null && b != null && a !== b && Number.isFinite(w) && w >= 0) edges.push([a, b, Math.max(w, 1e-9)]); }
  } else {
    const hasRowNames = !isNumTok(tab.rows[0][0]) || tab.rows[0].length === tab.header.length && tab.rows.length === tab.header.length - 1;
    const off = hasRowNames ? 1 : 0;
    tab.rows.forEach((r, i) => { for (let j = off; j < r.length; j++) { const w = +r[j]; const a = hasRowNames ? id(r[0]) : i, b = tab.hadHeader ? id(tab.header[j]) : j - off; if (a != null && b != null && a !== b && Number.isFinite(w) && w > 0) edges.push([a, b, w]); } });
  }
  return edges;
}
function buildGraph(ds) {
  const N = ds.N, keep = ds.keep, kk = Math.max(1, +$('#knn').value || 3);
  const inKeep = new Int32Array(N).fill(-1); keep.forEach((g, i) => { inKeep[g] = i; });
  const M = keep.length;
  const adj = Array.from({ length: M }, () => new Map());
  const link = (a, b, w) => { if (a === b || a < 0 || b < 0) return; const cur = adj[a].get(b); if (cur == null || w < cur) { adj[a].set(b, w); adj[b].set(a, w); } };
  let mode = $('#graphsrc').value;
  const cm = matchCoords(ds);
  const dl = distLookup(ds);
  if (mode === 'auto') mode = dl && dl.length ? 'dist' : (cm && cm.kind === 'grid') ? 'grid4' : (cm && cm.kind === 'path') ? 'chain' : (cm && cm.matched >= M * 0.8) ? 'coords' : 'chain';
  let desc = '', metricUnit = 'hops';
  if (mode === 'dist') {
    if (!dl || !dl.length) throw new Error('Choose a distance file, or pick another movement graph.');
    const out = Array.from({ length: M }, () => []);
    for (const [a, b, w] of dl) { const A = inKeep[a], B = inKeep[b]; if (A >= 0 && B >= 0) out[A].push([B, w]); }
    out.forEach((lst, a) => { lst.sort((x, y) => x[1] - y[1]); lst.slice(0, kk).forEach(([b, w]) => link(a, b, w)); });
    desc = `${kk} nearest by the distance file, symmetrised`; metricUnit = 'distance-file units';
  } else if (mode === 'coords') {
    if (!cm) throw new Error('No coordinates available. Upload a coordinates file or choose another graph.');
    const pts = keep.map(g => cm.coords[g]);
    const dist = (a, b) => cm.kind === 'latlon' ? haversine(a, b) : Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (M > 4000) throw new Error('Too many located points for nearest-neighbour search here (' + M + '). Crop the region first.');
    for (let a = 0; a < M; a++) { if (!pts[a]) continue; const ds2 = []; for (let b = 0; b < M; b++) if (b !== a && pts[b]) ds2.push([b, dist(pts[a], pts[b])]); ds2.sort((x, y) => x[1] - y[1]); ds2.slice(0, kk).forEach(([b, w]) => link(a, b, Math.max(w, 1e-9))); }
    desc = `${kk} nearest by ${cm.kind === 'latlon' ? 'great-circle' : 'Euclidean'} distance, symmetrised`; metricUnit = cm.kind === 'latlon' ? 'km' : 'coordinate units';
  } else if (mode === 'grid4' || mode === 'grid8') {
    if (!cm || cm.kind !== 'grid') throw new Error('Grid neighbours need a gridded layout (set Layout to “Gridded field” or load a 3-D .npy).');
    const key = new Map(); keep.forEach((g, i) => key.set(cm.coords[g][0] + ',' + cm.coords[g][1], i));
    const offs = mode === 'grid4' ? [[1, 0], [0, 1]] : [[1, 0], [0, 1], [1, 1], [1, -1]];
    keep.forEach((g, i) => { const [x, y] = cm.coords[g]; for (const [dx, dy] of offs) { const j = key.get((x + dx) + ',' + (y + dy)); if (j != null) link(i, j, Math.hypot(dx, dy)); } });
    desc = mode === 'grid4' ? 'grid, 4 neighbours' : 'grid, 8 neighbours'; metricUnit = 'grid steps';
  } else if (mode === 'corr') {
    if (M > 600) throw new Error('Correlation neighbours are limited to 600 locations.');
    const T1 = Math.max(10, Math.floor(ds.T * (+$('#ftrain').value || 0.5)));
    const cols = keep.map(g => { const v = []; for (let t = 0; t < T1; t++) v.push(ds.X[t * N + g]); return v; });
    const corr = (a, b) => { let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, c = 0; for (let t = 0; t < T1; t++) { const x = a[t], y = b[t]; if (!Number.isFinite(x) || !Number.isFinite(y)) continue; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; c++; } if (c < 3) return 0; const cov = sab / c - sa * sb / c / c, va = saa / c - sa * sa / c / c, vb = sbb / c - sb * sb / c / c; return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0; };
    for (let a = 0; a < M; a++) { const lst = []; for (let b = 0; b < M; b++) if (b !== a) lst.push([b, 1 - Math.abs(corr(cols[a], cols[b]))]); lst.sort((x, y) => x[1] - y[1]); lst.slice(0, kk).forEach(([b, w]) => link(a, b, Math.max(w, 1e-6))); }
    desc = `${kk} nearest by 1 − |correlation| on training rows`; metricUnit = '1 − |corr|';
  } else {
    for (let a = 0; a + 1 < M; a++) link(a, a + 1, 1);
    desc = cm && cm.kind === 'path' ? 'path in column order' : 'chain in column order (no physical geometry)'; metricUnit = 'positions';
  }
  return { adj: adj.map(mp => Array.from(mp.entries())), mode, desc, metricUnit, cm };
}
function components(adj) {
  const M = adj.length, comp = new Int32Array(M).fill(-1); let k = 0; const sizes = [];
  for (let s = 0; s < M; s++) { if (comp[s] >= 0) continue; const q = [s]; comp[s] = k; let h = 0; while (h < q.length) { const u = q[h++]; for (const [v] of adj[u]) if (comp[v] < 0) { comp[v] = k; q.push(v); } } sizes.push(q.length); k++; }
  return { comp, sizes };
}
function buildSubnetwork(ds) {
  const G = buildGraph(ds);
  const { comp, sizes } = components(G.adj);
  const big = sizes.indexOf(Math.max(...sizes));
  const inBig = G.adj.map((_, i) => comp[i] === big);
  // start-location options
  const sel = $('#startloc'); const prev = sel.value;
  const opts = []; for (let i = 0; i < G.adj.length && opts.length < 3000; i++) if (inBig[i]) opts.push(i);
  sel.innerHTML = opts.map(i => `<option value="${i}">${esc(ds.names[ds.keep[i]])}</option>`).join('');
  if (prev !== '' && opts.includes(+prev)) sel.value = prev; else if (opts.length) sel.value = String(opts[0]);
  const start = sel.value === '' ? opts[0] : +sel.value;
  const want = Math.max(3, Math.min(+$('#nsel').value || 25, sizes[big]));
  let chosen = [];
  if ($('#selrule').value === 'first') { for (let i = 0; i < G.adj.length && chosen.length < want; i++) if (inBig[i]) chosen.push(i); }
  else { const seen = new Set([start]); const q = [start]; let h = 0; while (h < q.length && chosen.length < want) { const u = q[h++]; chosen.push(u); const nb = G.adj[u].slice().sort((a, b) => a[1] - b[1] || a[0] - b[0]); for (const [v] of nb) if (!seen.has(v)) { seen.add(v); q.push(v); } } }
  const loc = new Map(chosen.map((g, i) => [g, i]));
  const n = chosen.length;
  let adj = chosen.map(g => G.adj[g].filter(([v]) => loc.has(v)).map(([v, w]) => [loc.get(v), w]));
  // 'first n' can be disconnected: keep the largest piece
  const cc = components(adj);
  let warn = '';
  if (cc.sizes.length > 1) {
    const bb = cc.sizes.indexOf(Math.max(...cc.sizes));
    const keepIdx = []; for (let i = 0; i < n; i++) if (cc.comp[i] === bb) keepIdx.push(i);
    const re = new Map(keepIdx.map((v, i) => [v, i]));
    warn = `The first ${n} locations are not connected on the movement graph; kept the largest connected piece (${keepIdx.length}).`;
    chosen = keepIdx.map(i => chosen[i]);
    adj = keepIdx.map(i => adj[i].filter(([v]) => re.has(v)).map(([v, w]) => [re.get(v), w]));
  }
  const nn = chosen.length;
  const weighted = $('#metric').value === 'weighted';
  const D = E.allPairs(adj, nn, weighted);
  let diam = 0; for (let i = 0; i < D.length; i++) if (Number.isFinite(D[i])) diam = Math.max(diam, D[i]);
  const gIdx = chosen.map(i => ds.keep[i]);
  const X = new Float64Array(ds.T * nn);
  for (let t = 0; t < ds.T; t++) for (let i = 0; i < nn; i++) X[t * nn + i] = ds.X[t * ds.N + gIdx[i]];
  const coords = G.cm ? gIdx.map(g => G.cm.coords[g]) : null;
  return { n: nn, X, gIdx, names: gIdx.map(g => ds.names[g]), adj, D, diam, weighted, graph: G, coords, coordKind: G.cm ? G.cm.kind : null, compSizes: sizes, warn, edges: adj.reduce((s, a) => s + a.length, 0) / 2 };
}

/* ============================== UI: data loading ============================== */
function srcMode() { return $('input[name=src]:checked').value; }
function showSrc() { const m = srcMode(); $('#src-demo').hidden = m !== 'demo'; $('#src-file').hidden = m !== 'file'; $('#src-url').hidden = m !== 'url'; }
function looksLikeEdgeList(tab) {
  if (!tab.rows || tab.header.length !== 3 || tab.rows.length < 20) return false;
  const H = tab.header.map(h => h.toLowerCase());
  if (/^(from|src|source|i)$/.test(H[0]) && /^(to|dst|target|j)$/.test(H[1])) return true;
  const sample = tab.rows.slice(0, 2000);
  const ids = new Set(), self = sample.filter(r => r[0] === r[1]).length;
  sample.forEach(r => { ids.add(r[0]); ids.add(r[1]); });
  const intish = sample.every(r => /^\w+$/.test(String(r[0]).trim()) && /^\w+$/.test(String(r[1]).trim()) && Number(r[2]) >= 0);
  return intish && ids.size < sample.length * 0.6 && (self > 0 || ids.size < 400);
}
function clearResults() {
  state.res = null; state.detail = null;
  $('#out').hidden = true; $('#out').innerHTML = ''; $('#empty').hidden = false;
  if (window.CertAgents) window.CertAgents.onClear();
}
function setTable(tab) {
  clearResults();
  if (window.CertAgents) window.CertAgents.onData();
  if (!tab.demo && !tab.native && !tab.npy && looksLikeEdgeList(tab)) {
    $('#data-meta').innerHTML = `<div class="note warn" style="margin-top:8px"><b>${esc(tab.name || 'This file')}</b> looks like a distance list (from, to, cost), not measurements over time. It belongs in step 2 as the movement-graph distance file. The measurements (for PEMS-BAY, <code>pems-bay.h5</code> converted to CSV) go here.<div class="row"><button type="button" id="mv-dist">Use it as the distance file</button></div></div>`;
    $('#mv-dist').addEventListener('click', () => { state.distTable = tab; $('#dist-name').textContent = tab.name; $('#geo-files').open = true; $('#data-meta').innerHTML = '<div class="note" style="margin-top:8px">Distance file set. Now upload the measurements here (see <a href="#formats">Data formats</a> for the two-line .h5 → CSV conversion).</div>'; refreshGeo(); });
    state.table = null; state.dataset = null; state.sub = null; $('#geo-meta').innerHTML = '';
    return;
  }
  state.table = tab; state.fileName = tab.name || null;
  if (tab.demo) {
    $('#layout').value = 'auto'; $('#layout').disabled = true; $('#timecol').innerHTML = '<option value="">built in</option>'; $('#timecol').disabled = true;
  } else if (tab.native || tab.npy || tab.h5) {
    $('#layout').disabled = !!tab.native; $('#timecol').innerHTML = '<option value="">' + (tab.native || (tab.h5 && tab.h5.times) ? 'from file' : 'none') + '</option>'; $('#timecol').disabled = true; if (tab.h5) $('#layout').disabled = true;
    if (tab.npy) { $('#layout').value = tab.npy.shape.length === 3 ? 'grid' : 'wide'; if (tab.npy.shape.length === 3) $('#gridw').value = tab.npy.shape[2]; }
  } else {
    $('#layout').disabled = false; $('#timecol').disabled = false;
    tab.prof = profile(tab); tab.guess = guessLayout(tab, tab.prof);
    const opt = (c, label) => `<option value="${c}">${esc(label)}</option>`;
    $('#timecol').innerHTML = '<option value="">none</option>' + tab.header.map((h, c) => opt(c, h)).join('');
    $('#timecol').value = tab.guess.timeCol >= 0 ? String(tab.guess.timeCol) : '';
    $('#loccol').innerHTML = tab.header.map((h, c) => opt(c, h)).join('');
    $('#valcol').innerHTML = tab.header.map((h, c) => opt(c, h)).join('');
    if (tab.guess.catCol >= 0) $('#loccol').value = tab.guess.catCol;
    if (tab.guess.valCol >= 0) $('#valcol').value = tab.guess.valCol;
    $('#layout').value = 'auto';
  }
  layoutOpts();
  refreshData();
}
function layoutOpts() {
  const t = state.table; const lay = $('#layout').value === 'auto' && t && t.guess ? t.guess.layout : $('#layout').value;
  $('#long-opts').hidden = lay !== 'long'; $('#grid-opts').hidden = lay !== 'grid' || !!(t && t.npy && t.npy.shape.length === 3);
}
function presetFor(ds) {
  const step = ds.step;
  const isDemo = state.table && state.table.demo;
  if (isDemo) {
    const k = $('#demo-kind').value;
    const p = { traffic: { q: 48, K: 4, period: 288 }, ocean: { q: 60, K: 3, period: 0 }, regimes: { q: 48, K: 3, period: 0 } }[k];
    $('#q').value = p.q; $('#K').value = p.K; $('#period').value = p.period;
    $('#zeromiss').checked = false;
    $('#models input[value=seasonal]').checked = p.period > 0;
    return;
  }
  if (step) {
    const perDay = Math.round(86400000 / step);
    if (step < 86400000 && perDay > 1) { $('#period').value = perDay; $('#q').value = Math.max(8, Math.min(perDay / 6 | 0, 96)); }
    else if (Math.abs(step - 86400000) < 3600000) { $('#period').value = 365; $('#q').value = 60; }
    else { $('#period').value = 0; }
  }
}
function refreshData() {
  try {
    if (!state.table) return;
    if (state.res) clearResults();
    const ds = buildDataset();
    state.dataset = ds;
    const miss = ds.keep.length < ds.N ? `, ${ds.N - ds.keep.length} dropped for missingness` : '';
    const tr = ds.times ? `${fmtTime(ds.times[0])} → ${fmtTime(ds.times[ds.T - 1])}, step ${fmtStep(ds.step)}${ds.gaps ? `, ${ds.gaps} gap${ds.gaps > 1 ? 's' : ''}` : ''}` : 'no timestamps (rows assumed consecutive)';
    let totMiss = 0; for (const i of ds.keep) totMiss += ds.missFrac[i];
    const h5note = state.table.h5 ? `<div class="note" style="margin-top:8px">Read <b>${esc(state.table.h5.source)}</b> from the HDF5 file in your browser.<div class="row"><button type="button" id="h5csv">Save as CSV</button><span class="hint" id="h5csv-msg"></span></div></div>` : '';
    $('#data-meta').innerHTML = h5note + `<div style="margin-top:8px"><b>${ds.T.toLocaleString()}</b> times × <b>${ds.N.toLocaleString()}</b> locations${miss}.</div><div>${tr}.</div><div>Missing in kept locations: ${(100 * totMiss / Math.max(1, ds.keep.length)).toFixed(2)}%.</div>${ds.note ? `<div class="hint">${esc(ds.note)}</div>` : ''}`;
    if ($('#h5csv')) $('#h5csv').addEventListener('click', () => { const m = $('#h5csv-msg'); m.textContent = 'Building CSV…'; setTimeout(() => saveBlob((state.fileName || 'data').replace(/\.[^.]+$/, '') + '.csv', new Blob(h5ToCsvParts(ds), { type: 'text/csv' }), m), 30); });
    if (!ds.keep.length) throw new Error('Every location exceeds the missingness limit. Raise it, or check the missing-value settings.');
    if (state.presetFor !== state.table) { presetFor(ds); state.presetFor = state.table; }
    refreshGeo();
  } catch (err) { $('#data-meta').innerHTML = `<div class="note bad">${esc(err.message || err)}</div>`; state.dataset = null; }
}
function fmtStep(ms) { if (!ms) return '?'; if (ms < 60000) return (ms / 1000) + ' s'; if (ms < 3600000) return (ms / 60000) + ' min'; if (ms < 86400000) return (ms / 3600000) + ' h'; return (ms / 86400000) + ' d'; }
function refreshGeo() {
  try {
    if (!state.dataset) { if (state.distTable && !state.table) $('#geo-meta').innerHTML = `<div style="margin-top:8px">Distance file loaded (${state.distTable.rows.length.toLocaleString()} pairs). Waiting for measurements.</div>`; return; }
    if (state.res) clearResults();
    const sub = buildSubnetwork(state.dataset);
    state.sub = sub;
    const big = Math.max(...sub.compSizes);
    const chainWarn = sub.graph.mode === 'chain' && !(sub.coordKind === 'path') ? '<div class="note warn">No coordinates, distances or grid were found, so movement is measured along the column order. Upload a coordinates or distance file for a physical radius.</div>' : '';
    $('#geo-meta').innerHTML = `<div style="margin-top:8px">Graph: ${esc(sub.graph.desc)}. Largest connected component <b>${big}</b> of ${state.dataset.keep.length}.</div><div>Subnetwork: <b>${sub.n}</b> locations, <b>${sub.edges}</b> edges, diameter <b>${fmt(sub.diam, 2)}</b> ${sub.weighted ? esc(sub.graph.metricUnit) : 'hops'}.</div>${sub.warn ? `<div class="note warn">${esc(sub.warn)}</div>` : ''}${chainWarn}`;
    comboHint();
  } catch (err) { $('#geo-meta').innerHTML = `<div class="note bad">${esc(err.message || err)}</div>`; state.sub = null; }
}
function comboHint() {
  const n = state.sub ? state.sub.n : +$('#nsel').value, m = +$('#m').value, K = +$('#K').value;
  const c = E.nChooseK(n, m);
  let msg = `${c.toLocaleString()} configurations of ${m} among ${n} are enumerated for every window.`;
  if (m > K) msg = `m must not exceed K (the undersampled case of the theorem).`;
  else if (c > 30000) msg += ' That is slow; lower n or m.';
  $('#combo-hint').textContent = msg;
}

async function loadDemo() {
  const kind = $('#demo-kind').value;
  const d = E.demo(kind);
  setTable({ demo: d, name: 'example: ' + kind });
}
async function loadFile(file) {
  try { setStatus('Reading ' + file.name + '…'); const tab = await readAny(file); setStatus(''); setTable(tab); }
  catch (err) { setStatus(err.message || String(err), 'bad'); }
}
async function loadUrl() {
  let u = $('#url').value.trim(); if (!u) return;
  u = u.replace(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\//, 'https://raw.githubusercontent.com/$1/$2/');
  setStatus('Fetching…');
  try {
    const r = await fetch(u); if (!r.ok) throw new Error('HTTP ' + r.status);
    const name = u.split('/').pop().split('?')[0] || 'data.csv';
    const blob = await r.blob();
    const file = new File([blob], name);
    await loadFile(file);
  } catch (err) {
    setStatus('Could not fetch that URL (' + (err.message || err) + '). If this page is open inside claude.ai the host blocks network requests; download the file and use Upload.', 'bad');
  }
}
async function readSide(file, key, label) {
  try {
    const tab = await readAny(file);
    if (tab.npy || tab.native) { if (key !== 'extTable') throw new Error('Use a CSV for this file.'); }
    state[key] = tab; $(label).textContent = file.name; refreshGeo(); setStatus('');
  } catch (err) { setStatus(err.message || String(err), 'bad'); }
}

/* external forecast aligned to the analysed subnetwork */
function externalFor(sub, ds) {
  const t = state.extTable; if (!t) return null;
  const n = sub.n, T = ds.T, out = new Float64Array(T * n).fill(NaN);
  if (t.npy) {
    const { a, shape } = t.npy; const N = shape.length === 3 ? shape[1] * shape[2] : shape[1];
    if (shape[0] !== T || N !== ds.N) throw new Error(`Forecast array has shape (${shape.join(', ')}), data is ${T} × ${ds.N}.`);
    for (let r = 0; r < T; r++) for (let i = 0; i < n; i++) out[r * n + i] = a[r * N + sub.gIdx[i]];
    return out;
  }
  const prof = profile(t);
  const tc = prof.findIndex(p => p.time > 0.8 || p.timeName);
  const colOf = new Map(t.header.map((h, c) => [String(h).trim(), c]));
  const cols = sub.names.map(nm => colOf.get(String(nm).trim()));
  if (cols.some(c => c == null)) throw new Error('The forecast file lacks some analysed location columns (e.g. ' + sub.names[cols.findIndex(c => c == null)] + ').');
  if (tc >= 0 && ds.times) {
    const rowOf = new Map(ds.times.map((tm, r) => [tm, r]));
    for (const row of t.rows) { const r = rowOf.get(parseTime(row[tc])); if (r == null) continue; cols.forEach((c, i) => { out[r * n + i] = num(row[c], false); }); }
  } else {
    if (t.rows.length !== T) throw new Error(`Forecast file has ${t.rows.length} rows, data has ${T}. Add a time column or match the row count.`);
    t.rows.forEach((row, r) => cols.forEach((c, i) => { out[r * n + i] = num(row[c], false); }));
  }
  return out;
}

/* ============================== run ============================== */
function config() {
  const models = $$('#models input:checked').map(i => i.value);
  if (state.extTable) models.push('external');
  return {
    q: Math.max(2, +$('#q').value | 0), K: Math.max(1, +$('#K').value | 0), m: Math.max(1, +$('#m').value | 0),
    center: $('#center').value, maxTransitions: Math.max(200, +$('#maxT').value | 0),
    prospective: $('#do-prosp').checked, models, lags: Math.max(1, +$('#lags').value | 0), varLags: 2,
    seasonPeriod: Math.max(0, +$('#period').value | 0), alpha: Math.min(0.5, Math.max(0.005, +$('#alpha').value)),
    buffer: $('#buffer').value, calib: $('#calib').value, aciGamma: 0.01, aciWindow: 500,
    split: { train: +$('#ftrain').value, tune: +$('#ftune').value, cal: +$('#fcal').value },
    externalLabel: $('#ext-label').value || 'Uploaded forecast'
  };
}
function getWorker() {
  if (state.worker !== null) return state.worker;
  try {
    const el = document.getElementById('engine-src');
    const src = el.textContent.trim();
    // Inline engine (single-file build) or the prefetched text of engine.js (multi-file): either way a blob worker.
    const text = src || state.engineText;
    if (!text) return false;  // not fetched yet: run on the main thread this time
    state.worker = new Worker(URL.createObjectURL(new Blob([text], { type: 'text/javascript' })));
  } catch (e) { state.worker = false; }
  return state.worker;
}
(function prefetchEngine() {
  const el = document.getElementById('engine-src');
  if (el && !el.textContent.trim() && el.getAttribute('src') && location.protocol !== 'file:')
    fetch(el.getAttribute('src')).then(r => r.ok ? r.text() : null).then(t => { if (t) state.engineText = t; }).catch(() => {});
})();
function callWorker(msg, onProgress) {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    if (!w) {
      setTimeout(() => {
        try {
          if (msg.cmd === 'run') { state.lastInput = msg.input; resolve(E.run(msg.input, onProgress)); }
          else if (msg.cmd === 'detail') resolve(E.detail(state.lastInput, msg.t, msg.extra));
          else if (msg.cmd === 'sweep') resolve(E.sweep(state.lastInput, msg.grid, msg.maxT, onProgress));
        } catch (e) { reject(e); }
      }, 30);
      return;
    }
    const handler = ev => {
      const d = ev.data;
      if (d.type === 'progress') { if (onProgress) onProgress(d.p); return; }
      w.removeEventListener('message', handler);
      if (d.type === 'error') reject(new Error(d.message)); else resolve(d.res || d.rows);
    };
    w.addEventListener('message', handler);
    w.onerror = e => { w.removeEventListener('message', handler); state.worker = false; reject(new Error('Worker failed: ' + (e.message || 'unknown'))); };
    w.postMessage(msg);
  });
}
async function runAnalysis() {
  if (!state.dataset || !state.sub) { setStatus(state.distTable && !state.table ? 'Upload the measurements in step 1 first; the distance file only defines the movement graph.' : 'Load data and fix the messages above first.', 'bad'); return; }
  const cfg = config(), sub = state.sub, ds = state.dataset;
  if (cfg.m > cfg.K) { setStatus('Sensors m must not exceed rank K.', 'bad'); return; }
  if (cfg.K >= sub.n) { setStatus('Rank K must be smaller than the number of locations n.', 'bad'); return; }
  if (cfg.q < cfg.K) { setStatus('Window q should be at least K.', 'bad'); return; }
  if (E.nChooseK(sub.n, cfg.m) > 60000) { setStatus('Too many configurations to enumerate; lower n or m.', 'bad'); return; }
  if (cfg.split.train + cfg.split.tune + cfg.split.cal >= 0.95) { setStatus('Train + tune + calibrate must leave room for a test block.', 'bad'); return; }
  let external = null;
  try { external = externalFor(sub, ds); } catch (err) { setStatus(err.message, 'bad'); return; }
  const neighbors = sub.adj.map(a => a.map(x => x[0]));
  const input = { X: sub.X, T: ds.T, n: sub.n, cfg, D: sub.D, neighbors, gapBefore: ds.gapBefore || null, external };
  state.input = input;
  $('#run').disabled = true; progress(0); setStatus('Running…');
  const t0 = performance.now();
  try {
    const res = await callWorker({ cmd: 'run', input }, p => { progress(p); setStatus('Evaluating transitions… ' + Math.round(p * 100) + '%'); });
    res.elapsed = (performance.now() - t0) / 1000;
    state.res = res; state.cfg = cfg;
    state.model = pickBestModel(res);
    rememberRun(res);
    render();
    setStatus(`Done in ${res.elapsed.toFixed(1)} s.`);
  } catch (err) { setStatus('Run failed: ' + (err.message || err), 'bad'); console.error(err); }
  finally { $('#run').disabled = false; progress(null); }
}
function pickBestModel(res) {
  let best = null;
  for (const k of res.modelKeys) { const s = res.summaries[k]; if (!s) continue; const score = s.nontrivial * 1e6 - s.failures * 1e3 - (s.medEQ || 0); if (!best || score > best.score) best = { k, score }; }
  return best ? best.k : null;
}
function datasetLabel() { return state.table.demo ? $('#demo-kind').selectedOptions[0].textContent.split('(')[0].trim() : (state.fileName || 'data'); }
function rememberRun(res) {
  const s = res.retro.all;
  state.runs.push({ label: datasetLabel() + ` (q=${state.cfg.q}, K=${state.cfg.K})`, medE: s.medE, nontrivRate: s.usable ? s.nontrivial / s.usable : 0, eligRate: s.usable ? s.eligible / s.usable : 0 });
  if (state.runs.length > 8) state.runs.shift();
}

/* ============================== charts ============================== */
const NS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, parent) { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; }
function niceTicks(min, max, count) {
  if (!(max > min)) { max = min + 1; }
  const step0 = (max - min) / (count || 5), mag = Math.pow(10, Math.floor(Math.log10(step0))), err = step0 / mag;
  const step = (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1) * mag;
  const out = []; for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}
function tickFmt(v) { const a = Math.abs(v); if (a === 0) return '0'; if (a >= 1e4 || a < 1e-3) return v.toExponential(0); return String(+v.toPrecision(4)); }
const tip = () => $('#tip');
function showTip(html, ev) { const t = tip(); t.innerHTML = html; t.style.display = 'block'; const w = t.offsetWidth, h = t.offsetHeight; let x = ev.clientX + 14, y = ev.clientY + 12; if (x + w > innerWidth - 8) x = ev.clientX - w - 14; if (y + h > innerHeight - 8) y = ev.clientY - h - 12; t.style.left = x + 'px'; t.style.top = y + 'px'; }
function hideTip() { tip().style.display = 'none'; }
function legend(items) {
  return '<div class="legend">' + items.map(it => `<span><i class="${it.kind || ''}" style="${it.kind === 'dot' || it.kind === 'box' ? 'background' : 'border-color'}:${it.color}"></i>${esc(it.name)}</span>`).join('') + '</div>';
}
function frame(container, height, m) {
  container.innerHTML = '';
  const W = Math.max(300, container.clientWidth || 600), H = height;
  const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img' }, container);
  return { svg, W, H, x0: m.l, x1: W - m.r, y0: H - m.b, y1: m.t };
}
function axes(f, xs, ys, xTicks, yTicks, xf, yf, xLabel, yLabel) {
  const g = sv('g', { class: 'grid' }, f.svg);
  yTicks.forEach(v => { const y = ys(v); sv('line', { x1: f.x0, x2: f.x1, y1: y, y2: y }, g); const t = sv('text', { x: f.x0 - 6, y: y + 3.5, 'text-anchor': 'end' }, f.svg); t.textContent = yf(v); });
  const ax = sv('g', { class: 'axis' }, f.svg);
  sv('line', { x1: f.x0, x2: f.x1, y1: f.y0, y2: f.y0 }, ax);
  xTicks.forEach(v => { const x = xs(v); sv('line', { x1: x, x2: x, y1: f.y0, y2: f.y0 + 4 }, ax); const t = sv('text', { x, y: f.y0 + 16, 'text-anchor': 'middle' }, f.svg); t.textContent = xf(v); });
  if (xLabel) { const t = sv('text', { x: (f.x0 + f.x1) / 2, y: f.H - 3, 'text-anchor': 'middle', class: 'lab' }, f.svg); t.textContent = xLabel; }
  if (yLabel) { const t = sv('text', { x: 12, y: (f.y0 + f.y1) / 2, 'text-anchor': 'middle', class: 'lab', transform: `rotate(-90 12 ${(f.y0 + f.y1) / 2})` }, f.svg); t.textContent = yLabel; }
}
/* line chart: opts {x[], xTime, series[{name,color,values,dash}], yLog, yLabel, xLabel, hlines[{y,label,color}], height, onClick(i), fmtY} */
function lineChart(container, o) {
  const f = frame(container, o.height || 230, { l: 56, r: 16, t: 10, b: o.xLabel ? 40 : 28 });
  const x = o.x; if (!x.length) { container.innerHTML = '<div class="hint">No points.</div>'; return; }
  const ok = v => Number.isFinite(v) && (!o.yLog || v > 0);
  let ymin = Infinity, ymax = -Infinity;
  o.series.forEach(s => s.values.forEach(v => { if (ok(v)) { ymin = Math.min(ymin, v); ymax = Math.max(ymax, v); } }));
  (o.hlines || []).forEach(h => { if (ok(h.y)) { ymin = Math.min(ymin, h.y); ymax = Math.max(ymax, h.y); } });
  if (!Number.isFinite(ymin)) { ymin = o.yLog ? 0.01 : 0; ymax = 1; }
  if (o.yClip) { ymin = Math.max(ymin, o.yClip[0]); ymax = Math.min(ymax, o.yClip[1]); }
  let ys, yTicks;
  if (o.yLog) {
    const a = Math.floor(Math.log10(ymin)), b = Math.ceil(Math.log10(ymax)); const lo = Math.pow(10, a), hi = Math.pow(10, b === a ? a + 1 : b);
    ys = v => f.y0 - (Math.log10(Math.min(Math.max(v, lo), hi)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)) * (f.y0 - f.y1);
    yTicks = []; for (let k = a; k <= Math.log10(hi); k++) yTicks.push(Math.pow(10, k));
  } else {
    if (!o.zeroBase) { const pad = (ymax - ymin) * 0.06 || 1; ymin -= pad; ymax += pad; } else ymin = Math.min(0, ymin);
    yTicks = niceTicks(ymin, ymax, 5); ymin = Math.min(ymin, yTicks[0]); ymax = Math.max(ymax, yTicks[yTicks.length - 1]);
    ys = v => f.y0 - (Math.min(Math.max(v, ymin), ymax) - ymin) / (ymax - ymin) * (f.y0 - f.y1);
  }
  const xmin = x[0], xmax = x[x.length - 1] === xmin ? xmin + 1 : x[x.length - 1];
  const xs = v => f.x0 + (v - xmin) / (xmax - xmin) * (f.x1 - f.x0);
  const span = xmax - xmin;
  const xTicks = o.xTime ? timeTicks(xmin, xmax) : niceTicks(xmin, xmax, 6);
  axes(f, xs, ys, xTicks, yTicks, o.xTime ? v => fmtTime(v, span) : tickFmt, tickFmt, o.xLabel, o.yLabel);
  (o.hlines || []).forEach(h => { const y = ys(h.y); sv('line', { x1: f.x0, x2: f.x1, y1: y, y2: y, stroke: h.color || COL.ink3, 'stroke-dasharray': '4 3', 'stroke-width': 1 }, f.svg); if (h.label) { const t = sv('text', { x: f.x1 - 4, y: y - 4, 'text-anchor': 'end', class: 'lab' }, f.svg); t.textContent = h.label; } });
  o.series.forEach(s => {
    let d = '', pen = false;
    s.values.forEach((v, i) => { if (!ok(v)) { pen = false; return; } if (o.step && pen) d += 'H' + xs(x[i]).toFixed(1); d += (pen ? 'L' : 'M') + xs(x[i]).toFixed(1) + ',' + ys(v).toFixed(1); pen = true; });
    if (o.step && pen) d += 'H' + f.x1.toFixed(1);
    sv('path', { d, fill: 'none', stroke: s.color, 'stroke-width': s.width || 1.6, 'stroke-dasharray': s.dash ? '5 3' : 'none', 'stroke-linejoin': 'round', opacity: s.opacity || 1 }, f.svg);
    if (s.marks) s.marks.forEach(i => { if (ok(s.values[i])) sv('circle', { cx: xs(x[i]), cy: ys(s.values[i]), r: 4, fill: s.markColor || s.color, stroke: '#f5f8f2', 'stroke-width': 1.5 }, f.svg); });
  });
  if (o.vmark != null && x[o.vmark] != null) sv('line', { x1: xs(x[o.vmark]), x2: xs(x[o.vmark]), y1: f.y1, y2: f.y0, stroke: COL.s3, 'stroke-width': 2 }, f.svg);
  const cross = sv('line', { y1: f.y1, y2: f.y0, stroke: COL.ink3, 'stroke-width': 1, opacity: 0 }, f.svg);
  const hit = sv('rect', { x: f.x0, y: f.y1, width: f.x1 - f.x0, height: f.y0 - f.y1, fill: 'transparent', style: o.onClick ? 'cursor:crosshair' : '' }, f.svg);
  const nearest = ev => { const r = f.svg.getBoundingClientRect(); const px = (ev.clientX - r.left) * f.W / r.width; const v = xmin + (px - f.x0) / (f.x1 - f.x0) * (xmax - xmin); let lo = 0, hi = x.length - 1; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (x[mid] < v) lo = mid; else hi = mid; } return Math.abs(x[lo] - v) < Math.abs(x[hi] - v) ? lo : hi; };
  hit.addEventListener('mousemove', ev => {
    const i = nearest(ev); const X0 = xs(x[i]); cross.setAttribute('x1', X0); cross.setAttribute('x2', X0); cross.setAttribute('opacity', 0.6);
    const head = o.xTime ? fmtTime(x[i]) : (o.xName || 'x') + ' ' + tickFmt(x[i]);
    showTip(`<b>${head}</b>` + o.series.map(s => `<div><span class="sw" style="background:${s.color}"></span>${esc(s.name)}: ${fmt(s.values[i], 4)}</div>`).join('') + (o.extraTip ? o.extraTip(i) : '') + (o.onClick ? '<div style="opacity:.7">click to inspect</div>' : ''), ev);
  });
  hit.addEventListener('mouseleave', () => { cross.setAttribute('opacity', 0); hideTip(); });
  if (o.onClick) hit.addEventListener('click', ev => o.onClick(nearest(ev)));
}
function timeTicks(a, b) {
  const span = b - a, H = 3600000, D = 86400000;
  const steps = [5 * 60000, 15 * 60000, H, 3 * H, 6 * H, 12 * H, D, 2 * D, 7 * D, 14 * D, 30 * D, 91 * D, 182 * D, 365 * D];
  const st = steps.find(s => span / s <= 7) || 365 * D;
  const out = []; for (let v = Math.ceil(a / st) * st; v <= b; v += st) out.push(v);
  return out;
}
/* integer-pair bubble chart */
function bubbleChart(container, o) {
  const f = frame(container, o.height || 250, { l: 46, r: 14, t: 10, b: 38 });
  const groups = new Map();
  o.pairs.forEach(p => { const k = p.x + '|' + p.y + '|' + (p.bad ? 1 : 0); const g = groups.get(k) || { x: p.x, y: p.y, bad: p.bad, c: 0, ts: [] }; g.c++; if (g.ts.length < 1) g.ts.push(p.t); groups.set(k, g); });
  const all = Array.from(groups.values());
  const maxV = Math.max(1, ...all.map(g => Math.max(g.x, g.y)), o.max || 0);
  const lo = -0.04 * maxV - 0.3, hi = maxV * 1.04 + 0.3;
  const xs = v => f.x0 + (v - lo) / (hi - lo) * (f.x1 - f.x0), ys = v => f.y0 - (v - lo) / (hi - lo) * (f.y0 - f.y1);
  const ticks = niceTicks(0, maxV, Math.min(8, Math.ceil(maxV)));
  axes(f, xs, ys, ticks, ticks, tickFmt, tickFmt, o.xLabel, o.yLabel);
  sv('line', { x1: xs(lo), y1: ys(lo), x2: xs(hi), y2: ys(hi), stroke: COL.ink3, 'stroke-dasharray': '4 3' }, f.svg);
  const t = sv('text', { x: xs(maxV) - 4, y: ys(maxV) + 14, 'text-anchor': 'end', class: 'lab' }, f.svg); t.textContent = o.diagLabel || 'equal';
  const cmax = Math.max(...all.map(g => g.c), 1);
  all.sort((a, b) => b.c - a.c).forEach(g => {
    const r = 3 + 13 * Math.sqrt(g.c / cmax);
    const c = sv('circle', { cx: xs(g.x), cy: ys(g.y), r, fill: g.bad ? COL.bad : COL.s1, 'fill-opacity': 0.55, stroke: g.bad ? COL.bad : COL.s1, 'stroke-width': 1.2, style: o.onClick ? 'cursor:pointer' : '' }, f.svg);
    c.addEventListener('mousemove', ev => showTip(`<b>${o.xName} = ${fmt(g.x)}, ${o.yName} = ${fmt(g.y)}</b><div>${g.c.toLocaleString()} transition${g.c > 1 ? 's' : ''}${g.bad ? ' (failures)' : ''}</div>${o.onClick ? '<div style="opacity:.7">click to inspect one</div>' : ''}`, ev));
    c.addEventListener('mouseleave', hideTip);
    if (o.onClick) c.addEventListener('click', () => o.onClick(g.ts[0]));
  });
  if (!all.length) { const tt = sv('text', { x: (f.x0 + f.x1) / 2, y: (f.y0 + f.y1) / 2, 'text-anchor': 'middle', class: 'lab' }, f.svg); tt.textContent = o.emptyText || 'No eligible transitions'; }
}
function scatterChart(container, o) {
  const f = frame(container, o.height || 240, { l: 56, r: 14, t: 10, b: 38 });
  const pts = o.pts.filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && (!o.yLog || p[1] > 0) && (!o.xLog || p[0] > 0));
  if (!pts.length) { container.innerHTML = '<div class="hint">No points to plot.</div>'; return; }
  const ext = (k, log) => { let a = Math.min(...pts.map(p => p[k])), b = Math.max(...pts.map(p => p[k])); if (k === 1 && o.hlines) o.hlines.forEach(h => { if (Number.isFinite(h.y)) { a = Math.min(a, h.y); b = Math.max(b, h.y); } }); if (log) return [Math.pow(10, Math.floor(Math.log10(a))), Math.pow(10, Math.ceil(Math.log10(b)) + (Math.floor(Math.log10(a)) === Math.ceil(Math.log10(b)) ? 1 : 0))]; const t = niceTicks(a, b, 5); return [Math.min(a, t[0]), Math.max(b, t[t.length - 1])]; };
  const [xa, xb] = o.xDom || ext(0, o.xLog), [ya, yb] = o.yDom || ext(1, o.yLog);
  const sc = (v, a, b, p0, p1, log) => log ? p0 + (Math.log10(v) - Math.log10(a)) / (Math.log10(b) - Math.log10(a)) * (p1 - p0) : p0 + (v - a) / ((b - a) || 1) * (p1 - p0);
  const xs = v => sc(v, xa, xb, f.x0, f.x1, o.xLog), ys = v => sc(v, ya, yb, f.y0, f.y1, o.yLog);
  const lt = (a, b) => { const out = []; for (let k = Math.round(Math.log10(a)); k <= Math.round(Math.log10(b)); k++) out.push(Math.pow(10, k)); return out; };
  axes(f, xs, ys, o.xLog ? lt(xa, xb) : niceTicks(xa, xb, 6), o.yLog ? lt(ya, yb) : niceTicks(ya, yb, 5), tickFmt, tickFmt, o.xLabel, o.yLabel);
  (o.hlines || []).forEach(h => { if (!Number.isFinite(h.y)) return; const y = ys(h.y); sv('line', { x1: f.x0, x2: f.x1, y1: y, y2: y, stroke: h.color || COL.ink3, 'stroke-dasharray': '4 3' }, f.svg); const t = sv('text', { x: f.x1 - 4, y: y - 4, 'text-anchor': 'end', class: 'lab' }, f.svg); t.textContent = h.label || ''; });
  pts.forEach(p => { const c = sv('circle', { cx: xs(p[0]), cy: ys(p[1]), r: o.r || 3.2, fill: p[2] || COL.s1, 'fill-opacity': o.r ? 0.85 : 0.5, stroke: o.r ? '#f5f8f2' : 'none', 'stroke-width': 1.5 }, f.svg); if (p[4]) { const right = xs(p[0]) > f.x1 - 140; const t = sv('text', { x: xs(p[0]) + (right ? -9 : 9), y: ys(p[1]) + 4, 'text-anchor': right ? 'end' : 'start', class: 'lab' }, f.svg); t.textContent = p[4]; } if (p[3]) { c.addEventListener('mousemove', ev => showTip(p[3], ev)); c.addEventListener('mouseleave', hideTip); } });
}
/* case study: loss vs distance + margin step curve */
function landscapeChart(container, d) {
  const f = frame(container, 250, { l: 56, r: 14, t: 10, b: 38 });
  const pts = d.pts.filter(p => Number.isFinite(p[1]));
  const lines = [{ y: d.cert.B, label: 'B(ρ)', color: COL.s1 }]; if (d.pcert) lines.push({ y: d.pcert.B, label: 'B(r_pred)', color: COL.s3 }); if (d.nom) lines.push({ y: d.nom.B, label: 'B(ρ̂)', color: COL.ink3 });
  const finiteM = d.margin.filter(Number.isFinite);
  const cap = Math.max(...lines.map(l => Number.isFinite(l.y) ? l.y : 0), ...finiteM, 0.5) * 1.6;
  const ymax = Math.min(cap, Math.max(...pts.map(p => p[1]), cap / 2));
  const xmax = Math.max(1, d.Pmax);
  const xs = v => f.x0 + v / xmax * (f.x1 - f.x0), ys = v => f.y0 - Math.min(v, ymax) / ymax * (f.y0 - f.y1);
  axes(f, xs, ys, d.radii.length < 14 ? d.radii : niceTicks(0, xmax, 7), niceTicks(0, ymax, 5), tickFmt, tickFmt, 'matching distance from S*(t)', 'old-objective loss');
  pts.forEach((p, pi) => sv('circle', { cx: xs(p[0]) + (((pi * 0.6180339) % 1) - 0.5) * 6, cy: ys(p[1]), r: 2.4, fill: COL.ink3, 'fill-opacity': p[1] > ymax ? 0.15 : 0.35 }, f.svg));
  // step curve of M(P)
  let path = '';
  d.radii.forEach((r, j) => { const m = d.margin[j]; const y = ys(Number.isFinite(m) ? m : ymax); const xa = xs(r), xb = xs(j + 1 < d.radii.length ? d.radii[j + 1] : xmax); path += (j ? 'L' : 'M') + xa + ',' + y + 'L' + xb + ',' + y; });
  sv('path', { d: path, fill: 'none', stroke: COL.s2, 'stroke-width': 2 }, f.svg);
  lines.forEach(h => { if (!Number.isFinite(h.y)) return; const y = ys(h.y); sv('line', { x1: f.x0, x2: f.x1, y1: y, y2: y, stroke: h.color, 'stroke-dasharray': '5 3', 'stroke-width': 1.5 }, f.svg); const t = sv('text', { x: f.x0 + 4, y: y - 4, class: 'lab' }, f.svg); t.textContent = h.label + ' = ' + fmt(h.y, 3); });
  let vk = 0;
  const vline = (x, label, color) => { if (!Number.isFinite(x)) return; const X = xs(x); sv('line', { x1: X, x2: X, y1: f.y1, y2: f.y0, stroke: color, 'stroke-width': 1.2, 'stroke-dasharray': vk ? '2 2' : 'none' }, f.svg); const right = X > f.x1 - 60; const t = sv('text', { x: right ? X - 4 : X + 4, y: f.y1 + 11 + 13 * vk, class: 'lab', 'text-anchor': right ? 'end' : 'start' }, f.svg); t.textContent = label + ' = ' + fmt(x); vk++; };
  vline(d.Pact, 'P_act', COL.ink3); if (d.cert.eligible) vline(d.cert.Pcert, 'P_cert', COL.s1); if (d.pcert && d.pcert.eligible) vline(d.pcert.Pcert, 'P_pcert', COL.s3);
  // hover on step
  const hit = sv('rect', { x: f.x0, y: f.y1, width: f.x1 - f.x0, height: f.y0 - f.y1, fill: 'transparent' }, f.svg);
  hit.addEventListener('mousemove', ev => { const r = f.svg.getBoundingClientRect(); const px = (ev.clientX - r.left) * f.W / r.width; const P = (px - f.x0) / (f.x1 - f.x0) * xmax; let j = 0; while (j + 1 < d.radii.length && d.radii[j + 1] <= P) j++; const m = d.margin[j]; const R = d.cert.B > 0 ? m / d.cert.B : (m > 0 ? Infinity : NaN); showTip(`<b>P = ${fmt(d.radii[j])}</b><div>M(P) = ${fmt(m, 4)}</div><div>R(P; ρ) = M/B = ${fmt(R, 3)}</div>`, ev); });
  hit.addEventListener('mouseleave', hideTip);
}
function layoutFor(sub) {
  if (sub.layout) return sub.layout;
  const n = sub.n;
  if (sub.coords && sub.coords.every(Boolean)) {
    if (sub.coordKind === 'latlon') { const lat0 = sub.coords.reduce((s, c) => s + c[0], 0) / n; sub.layout = sub.coords.map(c => [c[1] * Math.cos(lat0 * Math.PI / 180), c[0]]); }
    else sub.layout = sub.coords.map(c => [c[0], c[1]]);
    return sub.layout;
  }
  // deterministic force layout
  const p = Array.from({ length: n }, (_, i) => [Math.cos(2 * Math.PI * i / n), Math.sin(2 * Math.PI * i / n)]);
  const k = 1 / Math.sqrt(n);
  for (let it = 0; it < 400; it++) {
    const disp = p.map(() => [0, 0]); const temp = 0.1 * (1 - it / 400);
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) { const dx = p[a][0] - p[b][0], dy = p[a][1] - p[b][1]; const d2 = dx * dx + dy * dy + 1e-6; const fr = k * k / d2; disp[a][0] += dx * fr; disp[a][1] += dy * fr; disp[b][0] -= dx * fr; disp[b][1] -= dy * fr; }
    sub.adj.forEach((lst, a) => lst.forEach(([b]) => { if (a < b) { const dx = p[a][0] - p[b][0], dy = p[a][1] - p[b][1]; const d = Math.sqrt(dx * dx + dy * dy) + 1e-9; const fa = d / k; disp[a][0] -= dx / d * fa * d; disp[a][1] -= dy / d * fa * d; disp[b][0] += dx / d * fa * d; disp[b][1] += dy / d * fa * d; } }));
    for (let a = 0; a < n; a++) { const L = Math.hypot(disp[a][0], disp[a][1]) || 1; p[a][0] += disp[a][0] / L * Math.min(L, temp); p[a][1] += disp[a][1] / L * Math.min(L, temp); }
  }
  sub.layout = p; return p;
}

/* ============================== render results ============================== */
function render() {
  const res = state.res, cfg = state.cfg, sub = state.sub, ds = state.dataset;
  $('#empty').hidden = true; const out = $('#out'); out.hidden = false;
  const r = res.retro.all, rt = res.retro.test;
  const mk = state.model, ms = mk ? res.summaries[mk] : null;
  const timeOf = t => ds.times ? ds.times[t + 1] : null;
  const blocksTxt = ds.times ? BLOCKS.map((b, i) => { const a = [0, res.blocks.b1, res.blocks.b2, res.blocks.b3][i], z = [res.blocks.b1, res.blocks.b2, res.blocks.b3, res.blocks.T][i] - 1; return z >= a ? `${b} ${fmtTime(ds.times[a])} – ${fmtTime(ds.times[Math.max(a, z)])}` : `${b} empty`; }).join('; ') : BLOCKS.map((b, i) => `${b} rows ${[0, res.blocks.b1, res.blocks.b2, res.blocks.b3][i]}–${[res.blocks.b1, res.blocks.b2, res.blocks.b3, res.blocks.T][i] - 1}`).join('; ');
  const sampled = res.recs.length < res.nAll ? `${res.recs.length.toLocaleString()} of ${res.nAll.toLocaleString()} usable transitions (strides ${res.strides.join('/')} by block)` : `all ${res.nAll.toLocaleString()} usable transitions`;

  let html = '';
  html += `<section class="panel"><header><h2>Summary</h2><span class="aside">${esc(datasetLabel())} · n=${sub.n}, q=${cfg.q}, K=${cfg.K}, m=${cfg.m} · ${sampled}</span></header>
  <div class="stats">
    <div class="stat"><div class="k">Retrospectively eligible</div><div class="v">${pct(r.eligible, r.usable)}</div><div class="d">${r.eligible.toLocaleString()} of ${r.usable.toLocaleString()} transitions</div></div>
    <div class="stat"><div class="k">Nontrivial among eligible</div><div class="v">${pct(r.nontrivial, r.eligible)}</div><div class="d">P<sub>cert</sub> &lt; P<sub>max</sub> in ${r.nontrivial.toLocaleString()}</div></div>
    <div class="stat"><div class="k">Optimum moved (P<sub>act</sub> &gt; 0)</div><div class="v">${pct(r.movedAll, r.usable)}</div><div class="d">${r.moved.toLocaleString()} of them eligible</div></div>
    <div class="stat"><div class="k">Violations of P<sub>act</sub> ≤ P<sub>cert</sub></div><div class="v" style="${r.viol ? 'color:' + COL.bad : ''}">${r.viol}</div><div class="d">${r.viol ? 'check tolerances' : 'as the theorem requires'}</div></div>
    ${ms ? `<div class="stat"><div class="k">Prospective, ${esc(res.models[mk].label)}</div><div class="v">${pct(ms.nontrivial, ms.nTest)}</div><div class="d">nontrivial certificates on test, ${ms.failures} failure${ms.failures === 1 ? '' : 's'}</div></div>` : ''}
  </div>
  <div class="hint">Blocks by time: ${esc(blocksTxt)}. Run time ${res.elapsed.toFixed(1)} s, ${res.combosCount.toLocaleString()} configurations per window.</div>
  <h4>Retrospective certificate</h4>
  <div class="tablewrap"><table class="t"><tr><th></th><th class="r">Transitions</th><th class="r">Eligible</th><th class="r">Fails r ≤ λ*/2</th><th class="r">Fails only r ≤ d*e<sup>−η₁</sup>/2</th><th class="r">P<sub>act</sub>&gt;0 (eligible)</th><th class="r">Nontrivial</th><th class="r">Sharp, moved</th><th class="r">Violations</th><th class="r">Median P<sub>cert</sub>−P<sub>act</sub></th></tr>
  ${[['All sampled', r], ['Test block only', rt]].map(([lab, s]) => `<tr><td>${lab}</td><td class="r">${s.usable.toLocaleString()}</td><td class="r">${frac(s.eligible, s.usable)}</td><td class="r">${s.failC1.toLocaleString()}</td><td class="r">${s.failC2only.toLocaleString()}</td><td class="r">${frac(s.moved, s.eligible)}</td><td class="r">${frac(s.nontrivial, s.eligible)}</td><td class="r">${s.sharp}</td><td class="r">${s.viol}</td><td class="r">${fmt(s.medGap, 2)}</td></tr>`).join('')}
  </table></div>`;
  if (cfg.prospective && res.modelKeys.length) {
    html += `<h4>Prospective certificate on the test block</h4>
    <div class="tablewrap"><table class="t" id="ptable"><tr><th>Forecaster</th><th class="r">Signal RMSE</th><th class="r">Median e<sub>Q</sub></th><th class="r">95% e<sub>Q</sub></th><th class="r">ζ</th><th class="r">Covered (all test)</th><th class="r">Issued</th><th class="r">Nontrivial (of test)</th><th class="r">Covered (issued)</th><th class="r">Failures (issued)</th><th class="r">Median P<sub>pcert</sub>−P<sub>cert</sub></th></tr>
    ${res.modelKeys.map(k => { const s = res.summaries[k]; return `<tr data-k="${k}" class="${k === mk ? 'sel' : ''}" style="cursor:pointer"><td>${esc(res.models[k].label)} <span class="hint">${esc(res.models[k].info || '')}</span>${s.fallbacks ? ` <span class="pill">${s.fallbacks} fallbacks</span>` : ''}</td><td class="r">${fmt(s.meanRmse, 3)}</td><td class="r">${fmt(s.medEQ, 4)}</td><td class="r">${fmt(s.q95EQ, 4)}</td><td class="r">${fmt(cfg.calib === 'aci' ? s.zetaMed : s.zeta, 4)}</td><td class="r">${frac(s.covered, s.nTest)}</td><td class="r">${frac(s.issued, s.nTest)}</td><td class="r">${frac(s.nontrivial, s.nTest)}</td><td class="r">${frac(s.coveredIssued, s.issued)}</td><td class="r" style="${s.failures ? 'color:' + COL.bad : ''}">${frac(s.failures, s.issued)}</td><td class="r">${fmt(s.medExtra, 2)} <span class="den">(${s.both})</span></td></tr>`; }).join('')}
    </table></div>
    <div class="hint">Click a row to switch the charts below. ${cfg.calib === 'aci' ? 'ζ is the median of the adaptive buffer over the test block.' : 'ζ is the split-conformal quantile at level 1 − α = ' + (1 - cfg.alpha).toFixed(2) + ' from ' + (ms ? ms.nCal : 0) + ' calibration transitions.'} ${cfg.buffer === 'direct' ? 'Covered means ρ ≤ r<sub>pred</sub> (direct buffer).' : 'Covered means e<sub>Q</sub> = ‖Q̂ − Q(t+1)‖ ≤ ζ.'} Coverage is an observed frequency; overlapping windows are not exchangeable, so it is not a guarantee. The last column compares radii only where both certificates exist.</div>`;
    const anyIssued = res.modelKeys.some(k => res.summaries[k].issued > 0);
    const infZ = res.modelKeys.filter(k => res.summaries[k].zeta === Infinity && cfg.calib !== 'aci');
    if (infZ.length && ms && ms.nTest) html += `<div class="note warn">ζ is infinite: with ${ms.nCal} calibration transitions the conformal index ⌈(n+1)(1−α)⌉ exceeds n, so every prospective certificate abstains. Use a larger calibration block or a larger α.</div>`;
    if (ms && ms.nTest === 0) html += `<div class="note warn">The test block has no usable transitions (every window there contains a missing value or a gap). Lower the window q, relax the missingness screen, or change the block fractions.</div>`;
    else if (!anyIssued) html += `<div class="note warn">No forecaster produced an eligible prospective radius. With r = ρ̂ + ζ the drift bound roughly doubles relative to ρ, so the smallness conditions fail unless ρ is well below λ*/2 and d*e<sup>−η₁</sup>/2. Try a larger α, the direct buffer, adaptive calibration, a smaller K, or a longer window q.</div>`;
  }
  html += `</section>`;

  // drift chart
  html += `<section class="panel"><header><h2>Drift and eligibility over time</h2><span class="aside">click a point to open it below</span></header>
    <div class="toolbar">Show <select id="blocksel"><option value="3">test block</option><option value="2">calibration block</option><option value="all">all sampled</option></select>${cfg.prospective && res.modelKeys.length ? ` Forecaster <select id="modelsel">${res.modelKeys.map(k => `<option value="${k}" ${k === mk ? 'selected' : ''}>${esc(res.models[k].label)}</option>`).join('')}</select>` : ''}</div>
    <div id="leg-drift"></div><div class="chart" id="ch-drift"></div>
    <div id="leg-elig" style="margin-top:10px"></div><div class="chart" id="ch-elig"></div></section>`;

  html += `<section class="panel"><header><h2>Actual versus certified movement</h2><span class="aside">bubble area = number of transitions</span></header>
    <div class="twocol"><div><h4>Retrospective, all eligible</h4><div class="chart" id="ch-bub1"></div></div><div><h4 id="bub2-title">Prospective, issued on test</h4><div class="chart" id="ch-bub2"></div></div></div>
    <div class="hint">Points on or above the dashed line obey the bound. Red marks a prospective failure (the realized optimizer left the issued radius); it can only happen when the buffer did not cover.</div></section>`;

  if (cfg.prospective && res.modelKeys.length) {
    html += `<section class="panel"><header><h2>Signal error versus subspace error</h2><span class="aside">does a better forecast of x give a better forecast of Q?</span></header>
      <div class="twocol"><div><h4>Per transition, selected forecaster</h4><div class="chart" id="ch-sig"></div></div><div><h4>Per forecaster, test medians</h4><div class="chart" id="ch-sigm"></div></div></div></section>`;
  }

  if (cfg.prospective && res.modelKeys.length) html += `<section class="panel" id="predpanel"><header><h2>Predicting the next optimal sensor set</h2><span class="aside">test block · forecast + movement bound + distance margin</span></header><div id="pred-body"></div></section>`;

  html += `<section class="panel" id="case"><header><h2>Transition explorer</h2><span class="aside" id="case-time"></span></header>
    <div class="toolbar exbar"><button id="ex-prev" type="button" aria-label="Previous transition">◀</button><button id="ex-play" type="button">Play</button><button id="ex-next" type="button" aria-label="Next transition">▶</button><input type="range" id="ex-slider" min="0" value="0" aria-label="Transition"><span class="num" id="ex-pos"></span></div>
    <div class="toolbar">Jump to <select id="casepick"><option value="sharp">sharpest nontrivial movement</option><option value="largest">largest eligible movement</option><option value="fail">a prospective failure</option><option value="predmiss">a mispredicted next set</option><option value="tight">smallest certified radius with movement</option><option value="ineligible">an ineligible transition with movement</option></select> Colour nodes by <select id="ex-colour"><option value="lev0">leverage Q(t)ᵢᵢ</option><option value="dlev">change in leverage, t → t+1</option><option value="dist">distance from S*(t)</option><option value="none">nothing</option></select> <label class="checks" style="display:inline-flex"><label><input type="checkbox" id="ex-labels" checked>names</label></label></div>
    <div class="chart" id="ex-strip"></div>
    <div id="case-body"><div class="hint">Loading…</div></div></section>`;

  html += `<section class="panel"><header><h2>Is this dataset a good fit?</h2><span class="aside">four observable properties</span></header><div id="fit"></div></section>`;

  if ($('#do-tod').checked && ds.times && ds.step < 86400000) html += `<section class="panel"><header><h2>When does the optimum move?</h2><span class="aside">by hour of day (UTC), all sampled transitions</span></header><div id="leg-tod"></div><div class="chart" id="ch-tod"></div></section>`;

  html += `<section class="panel"><header><h2>Sensitivity to q and K</h2><span class="aside">retrospective only, up to 600 transitions each</span></header>
    <div class="grid2" style="max-width:520px"><label class="fld"><span>Window lengths q</span><input type="text" id="sw-q" value="${[Math.max(cfg.K + 1, cfg.q >> 1), cfg.q, cfg.q * 2].join(', ')}"></label><label class="fld"><span>Ranks K</span><input type="text" id="sw-K" value="${[Math.max(cfg.m, cfg.K - 1), cfg.K, cfg.K + 1].filter((v, i, a) => a.indexOf(v) === i).join(', ')}"></label></div>
    <div class="row"><button id="sw-run">Run sweep</button><span class="hint" id="sw-status"></span></div><div id="sw-out"></div></section>`;

  html += `<section class="panel"><header><h2>Export</h2><span class="aside">for the paper and the repository</span></header>
    <div class="row"><button data-exp="trans">Per-transition CSV</button><button data-exp="summary">Summary CSV</button><button data-exp="config">Frozen config JSON</button></div>
    <div class="hint">The config records the chosen location ids, block boundaries, preprocessing switches and a data checksum. Commit it to <a href="https://github.com/sdg-bella/continuous-graph-sampling">the repository</a> next to the scripts that produced the paper’s figures.</div><div id="exp-msg" class="hint"></div></section>`;

  out.innerHTML = html;
  if (window.CertAgents) window.CertAgents.onResults();

  // wiring
  $$('#ptable tr[data-k]').forEach(tr => tr.addEventListener('click', () => { state.model = tr.dataset.k; if ($('#modelsel')) $('#modelsel').value = state.model; $$('#ptable tr').forEach(x => x.classList.toggle('sel', x.dataset.k === state.model)); drawTimeCharts(); drawBubbles(); drawSignal(); renderPred(); pickCase(); }));
  if ($('#modelsel')) $('#modelsel').addEventListener('change', e => { state.model = e.target.value; $$('#ptable tr').forEach(x => x.classList.toggle('sel', x.dataset.k === state.model)); drawTimeCharts(); drawBubbles(); drawSignal(); renderPred(); pickCase(); });
  $('#blocksel').addEventListener('change', () => { drawTimeCharts(); setExList(); });
  $('#casepick').addEventListener('change', pickCase);
  $('#ex-prev').addEventListener('click', () => stepCase(-1));
  $('#ex-next').addEventListener('click', () => stepCase(1));
  $('#ex-slider').addEventListener('input', e => { const r = state.exList[+e.target.value]; if (r) openCase(r.t, true); });
  $('#ex-play').addEventListener('click', togglePlay);
  ['#ex-colour', '#ex-labels'].forEach(sel => $(sel).addEventListener('change', () => { if (state.detail) drawCase(); }));
  $('#sw-run').addEventListener('click', runSweep);
  $$('[data-exp]').forEach(b => b.addEventListener('click', () => doExport(b.dataset.exp)));
  if (!cfg.prospective || !res.modelKeys.length) $('#blocksel').value = 'all';
  drawTimeCharts(); drawBubbles(); drawSignal(); renderFit(); drawTod(); renderPred(); setExList(); pickCase();
  void timeOf;
}
function recsFor(block) { const res = state.res; return block === 'all' ? res.recs : res.recs.filter(r => r.block === +block); }
function drawTimeCharts() {
  const res = state.res, ds = state.dataset, mk = state.model;
  const rs = recsFor($('#blocksel').value);
  const useTime = !!ds.times;
  const x = rs.map(r => useTime ? ds.times[r.t + 1] : r.t + 1);
  const series = [{ name: 'ρ(t) = ‖Q(t) − Q(t+1)‖, actual drift', color: COL.s1, values: rs.map(r => r.rho) }];
  const eSeries = [{ name: 'E(ρ), retrospective', color: COL.s1, values: rs.map(r => r.E) }];
  const hasM = mk && rs.some(r => r.models[mk] && r.models[mk].rPred != null);
  if (mk && rs.some(r => r.models[mk])) {
    series.push({ name: 'ρ̂(t), predicted drift', color: COL.s2, values: rs.map(r => r.models[mk] ? r.models[mk].rhoHat : NaN) });
    if (hasM) { series.push({ name: 'r_pred = ρ̂ + ζ', color: COL.s3, dash: true, values: rs.map(r => r.models[mk] && r.models[mk].rPred != null ? r.models[mk].rPred : NaN) }); eSeries.push({ name: 'E(r_pred), prospective', color: COL.s3, dash: true, values: rs.map(r => r.models[mk] && r.models[mk].E != null ? r.models[mk].E : NaN) }); }
  }
  const lam2 = rs.map(r => r.lam / 2);
  series.push({ name: 'λ*/2, first smallness bound', color: COL.ink3, width: 1, opacity: 0.7, values: lam2 });
  $('#leg-drift').innerHTML = legend(series.map(s => ({ name: s.name, color: s.color, kind: s.dash ? 'dash' : '' })));
  const moved = rs.map((r, i) => r.Pact > 0 ? i : -1).filter(i => i >= 0);
  series[0].marks = moved.length < 400 ? moved : [];
  series[0].markColor = COL.s1;
  const onClick = i => openCase(rs[i].t);
  lineChart($('#ch-drift'), { x, xTime: useTime, xName: 'row', series, yLog: true, yLabel: 'spectral norm', height: 240, onClick, extraTip: i => `<div>P<sub>act</sub> = ${fmt(rs[i].Pact)}, P<sub>cert</sub> = ${rs[i].eligible ? fmt(rs[i].Pcert) : 'ineligible'}</div>` });
  $('#leg-elig').innerHTML = legend(eSeries.map(s => ({ name: s.name, color: s.color, kind: s.dash ? 'dash' : '' })).concat([{ name: 'dots mark P_act > 0', color: COL.s1, kind: 'dot' }]));
  lineChart($('#ch-elig'), { x, xTime: useTime, xName: 'row', series: eSeries, yLog: true, yLabel: 'eligibility index E', height: 200, hlines: [{ y: 1, label: 'E = 1: eligible below', color: COL.ink3 }], onClick, yClip: [1e-4, 1e4] });
}
function drawBubbles() {
  const res = state.res, mk = state.model, w = state.sub.weighted;
  const rnd = v => w ? +v.toFixed(2) : v;
  const el = res.recs.filter(r => r.eligible).map(r => ({ x: rnd(r.Pact), y: rnd(r.Pcert), t: r.t, bad: r.viol }));
  const Pm = Math.max(...res.recs.map(r => r.Pmax));
  bubbleChart($('#ch-bub1'), { pairs: el, xLabel: 'P_act (actual movement)', yLabel: 'P_cert', xName: 'P_act', yName: 'P_cert', max: Pm, onClick: t => openCase(t), diagLabel: 'P_cert = P_act' });
  if (mk) {
    const pp = res.recs.filter(r => r.models[mk] && r.models[mk].eligible).map(r => ({ x: rnd(r.Pact), y: rnd(r.models[mk].Ppcert), t: r.t, bad: r.models[mk].fail }));
    $('#bub2-title').textContent = 'Prospective, ' + res.models[mk].label;
    bubbleChart($('#ch-bub2'), { pairs: pp, xLabel: 'P_act (actual movement)', yLabel: 'P_pcert', xName: 'P_act', yName: 'P_pcert', max: Pm, onClick: t => openCase(t), diagLabel: 'P_pcert = P_act', emptyText: 'No prospective certificates issued' });
  } else { $('#bub2-title').textContent = 'Prospective'; $('#ch-bub2').innerHTML = '<div class="hint">Turn on the prospective certificate to fill this panel.</div>'; }
}
function drawSignal() {
  const res = state.res, mk = state.model; if (!$('#ch-sig')) return;
  if (!mk) return;
  const rs = res.recs.filter(r => r.block === 3 && r.models[mk]);
  const s = res.summaries[mk];
  const pts = rs.map(r => [r.models[mk].sig, r.models[mk].eQ, r.models[mk].covered === false ? COL.bad : COL.s1, `<b>${state.dataset.times ? fmtTime(state.dataset.times[r.t + 1]) : 'row ' + (r.t + 1)}</b><div>signal RMSE ${fmt(r.models[mk].sig, 3)}</div><div>e<sub>Q</sub> ${fmt(r.models[mk].eQ, 4)}</div>`]);
  if (res.models[mk].kind === 'subspace') $('#ch-sig').innerHTML = '<div class="hint">This forecaster predicts the subspace directly, so it has no signal error. Pick a signal forecaster.</div>';
  else scatterChart($('#ch-sig'), { pts, xLabel: 'signal RMSE of x̂(t+1)', yLabel: 'e_Q = ‖Q̂ − Q(t+1)‖', yLog: true, xLog: false, hlines: state.cfg.buffer === 'triangle' ? [{ y: state.cfg.calib === 'aci' ? s.zetaMed : s.zeta, label: 'ζ', color: COL.s3 }] : [] });
  const short = k => ({ persistence: 'persistence', seasonal: 'seasonal', ridge: 'ridge AR', graph: 'graph ridge', var: 'VAR', external: 'uploaded' }[k] || k);
  const mpts = res.modelKeys.filter(k => Number.isFinite(res.summaries[k].meanRmse)).map(k => [res.summaries[k].meanRmse, res.summaries[k].medEQ, k === mk ? COL.s3 : COL.s2, `<b>${esc(res.models[k].label)}</b><div>RMSE ${fmt(res.summaries[k].meanRmse, 3)}</div><div>median e<sub>Q</sub> ${fmt(res.summaries[k].medEQ, 4)}</div>`, short(k)]);
  const sub = res.modelKeys.find(k => res.models[k].kind === 'subspace' && k === 'subspace');
  scatterChart($('#ch-sigm'), { pts: mpts, xLabel: 'test RMSE (log scale)', yLabel: 'median e_Q (log scale)', xLog: true, yLog: true, r: 6, hlines: sub ? [{ y: res.summaries[sub].medEQ, label: 'subspace persistence', color: COL.ink3 }] : [] });
}
function drawTod() {
  const el = $('#ch-tod'); if (!el) return;
  const ds = state.dataset, rs = state.res.recs;
  const H = Array.from({ length: 24 }, () => ({ n: 0, e: 0, mv: 0 }));
  rs.forEach(r => { const h = new Date(ds.times[r.t + 1]).getUTCHours(); H[h].n++; if (r.eligible) H[h].e++; if (r.Pact > 0) H[h].mv++; });
  const series = [{ name: 'share eligible', color: COL.s1, values: H.map(h => h.n ? h.e / h.n : NaN) }, { name: 'share with P_act > 0', color: COL.s2, values: H.map(h => h.n ? h.mv / h.n : NaN) }];
  $('#leg-tod').innerHTML = legend(series.map(s => ({ name: s.name, color: s.color })));
  lineChart(el, { x: H.map((_, i) => i), series, yLabel: 'share of transitions', xLabel: 'hour of day', xName: 'hour', zeroBase: true, height: 200, extraTip: i => `<div>${H[i].n} transitions</div>` });
}
function renderFit() {
  const res = state.res, sub = state.sub, cfg = state.cfg, r = res.retro.all;
  const rs = res.recs;
  const mode = sub.graph.mode;
  const geoOk = mode === 'chain' ? 'no' : mode === 'corr' ? 'part' : 'ok';
  const eligRate = r.usable ? r.eligible / r.usable : 0, ntRate = r.eligible ? r.nontrivial / r.eligible : 0;
  const mk = state.model, ms = mk ? res.summaries[mk] : null;
  const subRef = res.summaries.subspace;
  const fcOk = !ms ? (r.medGapRatio > 1.5 ? 'part' : 'no') : (subRef && ms.medEQ < subRef.medEQ * 0.95 ? 'ok' : (ms.medEQ < r.medRho ? 'part' : 'no'));
  const condRate = r.usable ? r.failC1 / r.usable : 1;
  const condOk = condRate < 0.3 ? 'ok' : condRate < 0.7 ? 'part' : 'no';
  const sepOk = !r.eligible ? 'no' : ntRate >= 0.6 ? 'ok' : ntRate >= 0.25 ? 'part' : 'no';
  const label = { ok: 'holds', part: 'partly', no: 'fails' };
  const mkRow = (st, what, sub2, ev) => `<div class="verdict"><span class="mark ${st}" aria-hidden="true"></span><div class="what">${what} <span class="pill ${st === 'no' ? 'bad' : ''}">${label[st]}</span><small>${sub2}</small></div><div class="ev">${ev}</div></div>`;
  let regime, why;
  if (eligRate >= 0.3 && ntRate >= 0.5) { regime = 'A · stable and separated'; why = 'Certificates are frequent and informative.'; }
  else if (eligRate >= 0.3) { regime = 'B · stable but flat'; why = 'Drift is small enough, but distant configurations score almost as well, so the certified radius often covers everything.'; }
  else if (r.failC1 >= r.failC2only) { regime = 'C · drift too large'; why = 'Most transitions fail r ≤ λ*/2: the subspace moves too much relative to the conditioning at the optimum.'; }
  else { regime = 'D · poorly conditioned optimum'; why = 'The first condition usually holds but r ≤ d*e<sup>−η₁</sup>/2 fails: the optimal compression has a small determinant.'; }
  state.fit = { regime, why: why.replace(/<[^>]+>/g, ''), properties: [
    { name: 'Fixed, meaningful movement geometry', verdict: label[geoOk], evidence: `graph: ${sub.graph.desc}; diameter ${fmt(sub.diam, 2)} ${sub.weighted ? sub.graph.metricUnit : 'hops'}` },
    { name: 'Forecastable low-dimensional structure', verdict: label[fcOk], evidence: `median sigma_K/sigma_K+1 ${fmt(r.medGapRatio, 2)}; median rho ${fmt(r.medRho, 4)}${ms ? `; ${res.models[mk].label} median e_Q ${fmt(ms.medEQ, 4)}` : ''}${subRef ? `; subspace persistence median e_Q ${fmt(subRef.medEQ, 4)}` : ''}` },
    { name: 'Well-conditioned current design', verdict: label[condOk], evidence: `median lambda* ${fmt(r.medLam, 3)}, d* ${fmt(r.medDet, 3)}; fails r <= lambda*/2 in ${pct(r.failC1, r.usable)}; only the determinant condition in ${pct(r.failC2only, r.usable)}` },
    { name: 'Distant alternatives clearly worse', verdict: label[sepOk], evidence: `nontrivial in ${pct(r.nontrivial, r.eligible)} of eligible; median P_cert - P_act ${fmt(r.medGap, 2)}` }] };
  let html = `<div class="twocol"><div>
    ${mkRow(geoOk, 'Fixed, meaningful movement geometry', 'radius measured on a physical graph', `Graph: ${esc(sub.graph.desc)}; diameter <b>${fmt(sub.diam, 2)}</b> ${sub.weighted ? esc(sub.graph.metricUnit) : 'hops'}.`)}
    ${mkRow(fcOk, 'Forecastable low-dimensional structure', 'next subspace predictable', `Median σ<sub>K</sub>/σ<sub>K+1</sub> <b>${fmt(r.medGapRatio, 2)}</b>; median ρ <b>${fmt(r.medRho, 4)}</b>${ms ? `; ${esc(res.models[mk].label)} median e<sub>Q</sub> <b>${fmt(ms.medEQ, 4)}</b>${subRef ? ` vs <b>${fmt(subRef.medEQ, 4)}</b> for subspace persistence` : ''}` : ''}.`)}
    ${mkRow(condOk, 'Well-conditioned current design', 'λ*, d* not small relative to drift', `Median λ* <b>${fmt(r.medLam, 3)}</b>, d* <b>${fmt(r.medDet, 3)}</b>; fails r ≤ λ*/2 in <b>${pct(r.failC1, r.usable)}</b>, only the determinant condition in <b>${pct(r.failC2only, r.usable)}</b>.`)}
    ${mkRow(sepOk, 'Distant alternatives clearly worse', 'margin rises above B before P<sub>max</sub>', `Nontrivial in <b>${pct(r.nontrivial, r.eligible)}</b> of eligible transitions; median P<sub>cert</sub> − P<sub>act</sub> <b>${fmt(r.medGap, 2)}</b>.`)}
    <div style="margin-top:12px"><div class="hint">Regime (heuristic: eligible ≥ 30% and nontrivial ≥ 50% of eligible for A)</div><div class="regime">${regime}</div><div class="ev" style="font-size:13px;color:var(--ink-2)">${why}</div></div>
  </div><div><h4 style="margin-top:0">Where this run sits, with earlier runs in this session</h4><div class="chart" id="ch-phase"></div></div></div>`;
  $('#fit').innerHTML = html;
  const pts = state.runs.map((u, i) => [Math.max(1.1e-2, Math.min(9e2, u.medE)), u.nontrivRate, i === state.runs.length - 1 ? COL.s3 : COL.s2, `<b>${esc(u.label)}</b><div>median E(ρ) ${fmt(u.medE, 3)}</div><div>eligible ${pct(u.eligRate, 1)}, nontrivial ${pct(u.nontrivRate, 1)} of all</div>`]);
  scatterChart($('#ch-phase'), { pts, xLog: true, xDom: [1e-2, 1e3], yDom: [0, 1], r: 6, xLabel: 'median eligibility index E(ρ)  (≤ 1 is eligible)', yLabel: 'share with nontrivial certificate', height: 260, hlines: [{ y: 0.5, label: '', color: COL.soft }] });
  const svgEl = $('#ch-phase svg');
  if (svgEl) { const W = svgEl.viewBox.baseVal.width; const x1 = 56 + (Math.log10(1) + 2) / 5 * (W - 70); sv('line', { x1, x2: x1, y1: 10, y2: 222, stroke: COL.ink3, 'stroke-dasharray': '4 3' }, svgEl); [['A', 30, 'stable, separated'], ['B', 200, 'stable, flat'], ['C/D', 30, 'ineligible']].forEach(([lab, y, txt], i) => { const t = sv('text', { x: i < 2 ? 62 : x1 + 6, y: i === 2 ? 30 : y, class: 'lab' }, svgEl); t.textContent = lab + ': ' + txt; }); }
}

/* ---------- prediction panel ---------- */
function renderPred() {
  const el = $('#pred-body'); if (!el) return;
  const res = state.res, mk = state.model;
  const rows = res.modelKeys.map(k => ({ k, p: res.summaries[k].pred })).filter(x => x.p);
  if (!rows.length) { el.innerHTML = '<div class="hint">No test transitions.</div>'; return; }
  el.innerHTML = `<p class="lead">Each forecaster gives a predicted projector Q̂(t+1). Its D-optimal set Ŝ is a prediction of where the sensors should go next. The movement bound is then used twice. Plugging the predicted drift ρ̂ into B(r) and the distance margin M(P) gives a <i>nominal radius</i>, a point prediction of how far the optimum can move. When a prospective certificate is issued, Ŝ is searched only inside P<sub>pcert</sub> of S*(t), the ball that holds every true maximizer whenever the buffer covers.</p>
  <div class="tablewrap"><table class="t"><tr><th>Forecaster</th><th class="r">Next set right, free Ŝ</th><th class="r">Next set right, Ŝ in radius</th><th class="r">Mean objective regret</th><th class="r">Moves caught</th><th class="r">False alarms</th><th class="r">Nominal radius issued</th><th class="r">P<sub>act</sub> ≤ nominal</th><th class="r">Median nominal − P<sub>act</sub></th><th class="r">Ŝ changed by radius</th></tr>
  ${rows.map(({ k, p }) => `<tr class="${k === mk ? 'sel' : ''}"><td>${esc(res.models[k].label)}</td><td class="r">${frac(p.freeHit, p.n)}</td><td class="r">${frac(p.conHit, p.n)}</td><td class="r">${fmt(p.freeReg, 4)} → ${fmt(p.conReg, 4)}</td><td class="r">${frac(p.tp, p.moved)}</td><td class="r">${(p.predMoved - p.tp).toLocaleString()}</td><td class="r">${frac(p.nomEligible, p.n)}</td><td class="r">${frac(p.nomCover, p.nomEligible)}</td><td class="r">${fmt(p.nomGap, 2)}</td><td class="r">${p.conChanged}</td></tr>`).join('')}</table></div>
  <div class="hint">“Right” means Ŝ is one of the true maximizers of F<sub>t+1</sub>. Regret is F<sub>t+1</sub>(S*(t+1)) − F<sub>t+1</sub>(Ŝ), free → in radius. A move is caught when both Ŝ and the true optimum leave S*(t). The nominal radius uses r = ρ̂ with no buffer, so it is a prediction, not a guarantee; its coverage column is how often it held. Only P<sub>pcert</sub> carries the theorem’s guarantee, on the event the buffer covers.</div>`;
}

/* ---------- transition explorer ---------- */
function setExList() {
  const res = state.res; if (!res || !$('#ex-slider')) return;
  state.exList = recsFor($('#blocksel').value);
  const sl = $('#ex-slider'); sl.max = Math.max(0, state.exList.length - 1);
  drawStrip();
}
function exIndex(t) { return (state.exList || []).findIndex(r => r.t === t); }
function stepCase(d) {
  const L = state.exList || []; if (!L.length) return;
  let i = exIndex(state.detail ? state.detail.t : L[0].t); if (i < 0) i = 0;
  i = Math.max(0, Math.min(L.length - 1, i + d));
  return openCase(L[i].t, true);
}
function togglePlay() {
  const b = $('#ex-play');
  if (state.playing) { state.playing = false; b.textContent = 'Play'; return; }
  state.playing = true; b.textContent = 'Pause';
  const tick = async () => {
    if (!state.playing || !$('#ex-play')) return;
    const L = state.exList || []; const i = exIndex(state.detail ? state.detail.t : -1);
    if (i >= L.length - 1) { state.playing = false; b.textContent = 'Play'; return; }
    await stepCase(1);
    setTimeout(tick, 650);
  };
  tick();
}
function drawStrip() {
  const el = $('#ex-strip'); if (!el) return;
  const ds = state.dataset, L = state.exList || [];
  if (!L.length) { el.innerHTML = ''; return; }
  const cur = state.detail ? exIndex(state.detail.t) : -1;
  const x = L.map(r => ds.times ? ds.times[r.t + 1] : r.t + 1);
  lineChart(el, { x, xTime: !!ds.times, xName: 'row', height: 120, yLog: true, yLabel: 'ρ', series: [{ name: 'ρ(t)', color: COL.s1, values: L.map(r => r.rho), width: 1.2, marks: L.length < 600 ? L.map((r, i) => r.Pact > 0 ? i : -1).filter(i => i >= 0) : [] }], vmark: cur >= 0 ? cur : null, onClick: i => openCase(L[i].t, true) });
}
function pickCase() {
  const res = state.res, mk = state.model; if (!res) return;
  const how = $('#casepick').value;
  const el = res.recs.filter(r => r.eligible);
  let pick = null, note = '';
  if (how === 'sharp') pick = el.filter(r => r.Pact > 0 && r.Pcert === r.Pact && r.nontrivial).sort((a, b) => b.Pact - a.Pact || a.t - b.t)[0]
    || el.filter(r => r.Pact > 0 && r.nontrivial).sort((a, b) => (a.Pcert - a.Pact) - (b.Pcert - b.Pact) || b.Pact - a.Pact)[0];
  if (how === 'largest' || (!pick && how === 'sharp')) pick = el.filter(r => r.Pact > 0).sort((a, b) => b.Pact - a.Pact || a.t - b.t)[0];
  if (how === 'fail') { pick = mk ? res.recs.find(r => r.models[mk] && r.models[mk].fail) : null; if (!pick) note = 'no prospective failure; showing another transition'; }
  if (how === 'predmiss') { pick = mk ? res.recs.find(r => r.models[mk] && r.models[mk].op && !r.models[mk].conHit) : null; if (!pick) note = 'no mispredicted set; showing another transition'; }
  if (how === 'tight') pick = el.filter(r => r.Pact > 0).sort((a, b) => a.Pcert - b.Pcert || b.Pact - a.Pact)[0];
  if (how === 'ineligible') pick = res.recs.filter(r => !r.eligible && r.Pact > 0).sort((a, b) => b.Pact - a.Pact)[0];
  if (!pick) pick = el[0] || res.recs[0];
  if (!pick) { $('#case-body').innerHTML = '<div class="hint">No transitions.</div>'; return; }
  if (pick && state.exList && exIndex(pick.t) < 0) { $('#blocksel').value = 'all'; drawTimeCharts(); setExList(); }
  openCase(pick.t, true, note);
}
let caseSeq = 0;
async function openCase(t, quiet, note) {
  const res = state.res, mk = state.model;
  const rec = res.recs.find(r => r.t === t);
  const M = rec && mk ? rec.models[mk] : null;
  const extra = M ? { rPred: M.rPred != null ? M.rPred : null, rhoHat: M.rhoHat } : null;
  if (!quiet) document.getElementById('case').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const my = ++caseSeq;
  try {
    const d = await callWorker({ cmd: 'detail', t, extra });
    if (my !== caseSeq) return;
    state.detail = d; state.detailNote = note || '';
    drawCase();
  } catch (err) { $('#case-body').innerHTML = `<div class="note bad">${esc(err.message || err)}</div>`; }
}
function comboSets() {
  const key = state.sub.n + ':' + state.cfg.m;
  if (!state.comboCache || state.comboCache.key !== key) state.comboCache = { key, C: E.combos(state.sub.n, state.cfg.m) };
  const C = state.comboCache.C, m = state.cfg.m;
  return s => s == null || s < 0 ? null : Array.from(C.slice(m * s, m * s + m));
}
function drawCase() {
  const d = state.detail, res = state.res, mk = state.model, ds = state.dataset, sub = state.sub;
  const t = d.t, rec = res.recs.find(r => r.t === t);
  const M = rec && mk ? rec.models[mk] : null;
  const setOf = comboSets();
  const pred = M && M.con != null ? setOf(M.con) : (M && M.op ? setOf(M.op.free) : null);
  const predFree = M && M.op ? setOf(M.op.free) : null;
  const i = exIndex(t), L = state.exList || [];
  if (i >= 0) { $('#ex-slider').value = i; $('#ex-pos').textContent = `${i + 1} / ${L.length}`; } else $('#ex-pos').textContent = 'outside this block';
  const when = ds.times ? `${fmtTime(ds.times[t])} → ${fmtTime(ds.times[t + 1])}` : `rows ${t} → ${t + 1}`;
  $('#case-time').textContent = (state.detailNote ? state.detailNote + ' · ' : '') + when + (rec ? ' · ' + BLOCKS[rec.block] : '');
  drawStrip();
  const nm = s => s ? s.map(i2 => esc(sub.names[i2])).join(', ') : '–';
  const status = d.cert.eligible ? (d.cert.nontrivial ? 'eligible, nontrivial' : 'eligible, trivial (P_cert = P_max)') : `ineligible (${!d.cert.c1 ? 'r > λ*/2' : 'r > d*e^(−η₁)/2'})`;
  let kv = `<dl class="kv">
    <dt>S*(t)</dt><dd>${nm(d.ref)}</dd>
    <dt>S*(t+1)</dt><dd>${d.next.map(nm).join(' | ')}${d.next.length > 1 ? ' (tied)' : ''}</dd>
    <dt>Movement</dt><dd>${d.match && d.match.pairs.some(p => p[0] !== p[1]) ? d.match.pairs.filter(p => p[0] !== p[1]).map(p => `${esc(sub.names[p[0]])} → ${esc(sub.names[p[1]])} (${fmt(sub.D[p[0] * sub.n + p[1]], 3)})`).join(', ') : 'none'}</dd>
    <dt>ρ(t), E(ρ)</dt><dd>${fmt(d.rho, 5)}, ${fmt(d.cert.E, 4)}</dd>
    <dt>λ*, d*</dt><dd>${fmt(d.lam, 4)}, ${fmt(d.det, 4)}</dd>
    <dt>Retrospective</dt><dd>${status}</dd>
    <dt>P_act / P_cert / P_max</dt><dd>${fmt(d.Pact)} / ${d.cert.eligible ? fmt(d.cert.Pcert) : '–'} / ${fmt(d.Pmax)}</dd>`;
  if (M) {
    kv += `<dt>Forecaster</dt><dd>${esc(res.models[mk].label)}</dd>
    <dt>ρ̂, nominal radius</dt><dd>${fmt(M.rhoHat, 5)}, ${M.nomElig ? fmt(M.Pnom) : 'not eligible'}</dd>`;
    if (M.rPred != null) kv += `<dt>ζ, r_pred, e_Q</dt><dd>${fmt(M.zeta, 5)}, ${fmt(M.rPred, 5)}, ${fmt(M.eQ, 5)} (${M.covered ? 'covered' : 'not covered'})</dd>
    <dt>Prospective</dt><dd>${M.eligible ? `P_pcert = ${fmt(M.Ppcert)}${M.fail ? ' — FAILED' : ''}` : 'abstained, E(r_pred) = ' + fmt(M.E, 3)}</dd>
    <dt>Predicted Ŝ</dt><dd>${nm(pred)} ${M.conHit ? '(right)' : '(wrong)'}${predFree && pred && predFree.join() !== pred.join() ? `; free Ŝ ${nm(predFree)}` : ''}</dd>
    <dt>Search radius</dt><dd>${M.ballWhy === 'pcert' ? 'P_pcert' : M.ballWhy === 'nominal' ? 'nominal radius' : 'none'} ${M.ballWhy !== 'none' ? '= ' + fmt(M.ballR) : ''}</dd>`;
    else if (M.op) kv += `<dt>Predicted Ŝ</dt><dd>${nm(predFree)} ${M.op.freeHit ? '(right)' : '(wrong)'}; prospective radius is computed on the test block only</dd>`;
  } else if (mk && rec) kv += `<dt>Prospective</dt><dd>forecasts are evaluated from the tune block on (this is ${BLOCKS[rec.block]})</dd>`;
  kv += `<dt>σ₁…σ<sub>K+4</sub></dt><dd>${d.sv.map(v => fmt(v, 3)).join(', ')}</dd></dl>`;
  const mode = $('#ex-colour').value;
  const gl = [{ name: 'S*(t)', color: '#173d27', kind: 'dot' }, { name: 'S*(t+1)', color: COL.s2, kind: 'ring' }];
  if (pred) gl.push({ name: 'predicted Ŝ', color: COL.s3, kind: 'ring' });
  gl.push({ name: 'within P_cert', color: COL.s1, kind: 'ring' });
  if (d.pcert && d.pcert.eligible) gl.push({ name: 'within P_pcert', color: COL.s3, kind: 'dash' });
  const lg = [{ name: 'every configuration', color: COL.ink3, kind: 'dot' }, { name: 'distance margin M(P)', color: COL.s2 }, { name: 'B(ρ)', color: COL.s1, kind: 'dash' }];
  if (d.pcert) lg.push({ name: 'B(r_pred)', color: COL.s3, kind: 'dash' });
  if (d.nom) lg.push({ name: 'B(ρ̂), nominal', color: COL.ink3, kind: 'dash' });
  $('#case-body').innerHTML = `<div class="explorer"><div>${legend(gl)}<div class="chart" id="ch-graph"></div><div id="ch-key"></div></div><div>${kv}</div></div>
    <div class="twocol"><div><h4>Old-objective landscape</h4>${legend(lg)}<div class="chart" id="ch-land"></div></div><div><h4 class="plain">Normalized margin R(P; r) = M(P) / B(r)</h4><div id="leg-ratio"></div><div class="chart" id="ch-ratio"></div></div></div>`;
  landscapeChart($('#ch-land'), d);
  ratioChart(d);
  graphView($('#ch-graph'), sub, d, layoutFor(sub), { pred, mode, labels: $('#ex-labels').checked });
}
function ratioChart(d) {
  const series = [{ name: 'R(P; ρ), retrospective', color: COL.s1, values: d.margin.map(m => d.cert.B > 0 ? m / d.cert.B : (m > 0 ? 1e4 : NaN)) }];
  if (d.pcert) series.push({ name: 'R(P; r_pred), prospective', color: COL.s3, dash: true, values: d.margin.map(m => m / d.pcert.B) });
  if (d.nom) series.push({ name: 'R(P; ρ̂), nominal', color: COL.ink3, dash: true, values: d.margin.map(m => d.nom.B > 0 ? m / d.nom.B : (m > 0 ? 1e4 : NaN)) });
  series.forEach(s => { s.values = s.values.map(v => v === Infinity ? 1e4 : v); });
  $('#leg-ratio').innerHTML = legend(series.map(s => ({ name: s.name, color: s.color, kind: s.dash ? 'dash' : '' })));
  lineChart($('#ch-ratio'), { x: d.radii, series, yLog: true, yClip: [1e-3, 1e4], xName: 'P', xLabel: 'radius P', yLabel: 'R (certified where > 1)', height: 250, hlines: [{ y: 1, label: 'R = 1', color: COL.ink3 }], step: true });
}
function lerpHex(a, b, u) { const pa = [1, 3, 5].map(i => parseInt(a.slice(i, i + 2), 16)), pb = [1, 3, 5].map(i => parseInt(b.slice(i, i + 2), 16)); return '#' + pa.map((v, i) => Math.round(v + (pb[i] - v) * u).toString(16).padStart(2, '0')).join(''); }
function graphView(container, sub, d, layout, opt) {
  opt = opt || {};
  const W = Math.max(300, container.clientWidth || 520), H = 380, pad = 26;
  container.innerHTML = '';
  const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, height: H }, container);
  const P = layout;
  const xsA = P.map(p => p[0]), ysA = P.map(p => p[1]);
  const xa = Math.min(...xsA), xb = Math.max(...xsA), ya = Math.min(...ysA), yb = Math.max(...ysA);
  const sc = Math.min((W - 2 * pad) / ((xb - xa) || 1), (H - 2 * pad) / ((yb - ya) || 1));
  const ox = (W - (xb - xa) * sc) / 2, oy = (H - (yb - ya) * sc) / 2;
  const X = i => ox + (P[i][0] - xa) * sc, Y = i => oy + (yb - P[i][1]) * sc;
  const n = sub.n, Dm = sub.D;
  const ref = new Set(d.ref), next = new Set(d.next.flat()), pred = new Set(opt.pred || []);
  const ball = rad => { const out = new Set(); if (!Number.isFinite(rad)) return out; for (let i = 0; i < n; i++) for (const r of d.ref) if (Dm[r * n + i] <= rad + 1e-9) out.add(i); return out; };
  const bc = d.cert.eligible ? ball(d.cert.Pcert) : new Set(), bp = d.pcert && d.pcert.eligible ? ball(d.pcert.Pcert) : new Set();
  const distTo = i => Math.min(...d.ref.map(r => Dm[r * n + i]));
  // node colour
  let val = null, lo = 0, hi = 1, kind = 'seq', label = '';
  if (opt.mode === 'lev0') { val = d.lev0; label = 'leverage Q(t)ᵢᵢ'; }
  else if (opt.mode === 'dlev') { val = d.lev1.map((v, i) => v - d.lev0[i]); kind = 'div'; label = 'Q(t+1)ᵢᵢ − Q(t)ᵢᵢ'; }
  else if (opt.mode === 'dist') { val = Array.from({ length: n }, (_, i) => distTo(i)); kind = 'rev'; label = 'distance from S*(t)'; }
  if (val) { const f = val.filter(Number.isFinite); lo = Math.min(...f); hi = Math.max(...f); if (kind === 'div') { const a = Math.max(Math.abs(lo), Math.abs(hi)) || 1; lo = -a; hi = a; } }
  const colour = i => {
    if (!val) return '#ffffff';
    const u = hi > lo ? (val[i] - lo) / (hi - lo) : 0.5;
    if (kind === 'div') return u < 0.5 ? lerpHex('#2f6db5', '#eef1ec', u * 2) : lerpHex('#eef1ec', '#a8452e', (u - 0.5) * 2);
    if (kind === 'rev') return lerpHex('#1f5b37', '#f1f6ee', u);
    return lerpHex('#f1f6ee', '#1f5b37', u);
  };
  const defs = sv('defs', {}, svg);
  const mk = sv('marker', { id: 'mv-arrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, defs);
  sv('path', { d: 'M0 0L10 5L0 10z', fill: COL.s2 }, mk);
  sub.adj.forEach((lst, a) => lst.forEach(([b]) => { if (a < b) sv('line', { x1: X(a), y1: Y(a), x2: X(b), y2: Y(b), stroke: COL.line, 'stroke-width': 1.3 }, svg); }));
  // movement arrows (bottleneck matching S*(t) -> S*(t+1))
  if (d.match) d.match.pairs.forEach(([a, b]) => { if (a === b) return; const x1 = X(a), y1 = Y(a), x2 = X(b), y2 = Y(b); const mx = (x1 + x2) / 2 - (y2 - y1) * 0.18, my = (y1 + y2) / 2 + (x2 - x1) * 0.18; const len = Math.hypot(x2 - x1, y2 - y1) || 1; const ex = x2 - (x2 - mx) / Math.hypot(x2 - mx, y2 - my) * 12, ey = y2 - (y2 - my) / Math.hypot(x2 - mx, y2 - my) * 12; void len; sv('path', { d: `M${x1},${y1} Q${mx},${my} ${ex},${ey}`, fill: 'none', stroke: COL.s2, 'stroke-width': 2, 'stroke-dasharray': '5 3', 'marker-end': 'url(#mv-arrow)' }, svg); });
  for (let i = 0; i < n; i++) {
    const g = sv('g', {}, svg);
    if (bp.has(i)) sv('circle', { cx: X(i), cy: Y(i), r: 15, fill: 'none', stroke: COL.s3, 'stroke-width': 1.4, 'stroke-dasharray': '3 2' }, g);
    if (bc.has(i)) sv('circle', { cx: X(i), cy: Y(i), r: 12, fill: 'none', stroke: COL.s1, 'stroke-width': 1.4 }, g);
    sv('circle', { cx: X(i), cy: Y(i), r: ref.has(i) ? 7.5 : 6, fill: ref.has(i) ? '#173d27' : colour(i), stroke: ref.has(i) ? '#f5f8f2' : '#7f9483', 'stroke-width': ref.has(i) ? 2 : 0.8 }, g);
    if (next.has(i)) sv('circle', { cx: X(i), cy: Y(i), r: 10, fill: 'none', stroke: COL.s2, 'stroke-width': 2.4 }, g);
    if (pred.has(i)) sv('rect', { x: X(i) - 5, y: Y(i) - 5, width: 10, height: 10, fill: 'none', stroke: COL.s3, 'stroke-width': 2.2, transform: `rotate(45 ${X(i)} ${Y(i)})` }, g);
    if (opt.labels && (ref.has(i) || next.has(i) || pred.has(i))) { const tx = sv('text', { x: X(i) + 13, y: Y(i) - 9, class: 'lab', style: 'font-size:11px;fill:#1c2e21;paint-order:stroke;stroke:#f5f8f2;stroke-width:3px' }, g); tx.textContent = sub.names[i]; }
    const hit = sv('circle', { cx: X(i), cy: Y(i), r: 13, fill: 'transparent' }, g);
    hit.addEventListener('mousemove', ev => showTip(`<b>${esc(sub.names[i])}</b><div>${[ref.has(i) ? 'in S*(t)' : '', next.has(i) ? 'in S*(t+1)' : '', pred.has(i) ? 'in predicted Ŝ' : ''].filter(Boolean).join(', ') || '&nbsp;'}</div><div>leverage Q(t)ᵢᵢ ${fmt(d.lev0[i], 4)} → ${fmt(d.lev1[i], 4)}</div><div>distance to S*(t): ${fmt(distTo(i), 3)}</div>`, ev));
    hit.addEventListener('mouseleave', hideTip);
  }
  const key = container.parentNode.querySelector('#ch-key');
  if (key) key.innerHTML = val ? `<div class="ckey"><span>${esc(label)}</span><span class="num">${fmt(lo, 3)}</span><i style="background:linear-gradient(90deg,${kind === 'div' ? '#2f6db5,#eef1ec,#a8452e' : kind === 'rev' ? '#1f5b37,#f1f6ee' : '#f1f6ee,#1f5b37'})"></i><span class="num">${fmt(hi, 3)}</span></div>` : '';
}
/* ---------- sweep ---------- */
async function runSweep() {
  const parse = s => s.split(/[,\s]+/).map(Number).filter(v => Number.isFinite(v) && v > 0).map(v => Math.round(v));
  const grid = { q: parse($('#sw-q').value).slice(0, 5), K: parse($('#sw-K').value).slice(0, 5) };
  if (!grid.q.length || !grid.K.length) return;
  $('#sw-run').disabled = true; $('#sw-status').textContent = 'Running…';
  try {
    const rows = await callWorker({ cmd: 'sweep', grid, maxT: 600 }, p => { $('#sw-status').textContent = 'Running… ' + Math.round(p * 100) + '%'; });
    state.sweepRows = rows;
    $('#sw-out').innerHTML = `<div class="tablewrap"><table class="t"><tr><th class="r">q</th><th class="r">K</th><th class="r">Transitions</th><th class="r">Eligible</th><th class="r">Nontrivial</th><th class="r">P<sub>act</sub>&gt;0</th><th class="r">Violations</th><th class="r">Median ρ</th><th class="r">Median E(ρ)</th><th class="r">Rank-K energy</th></tr>${rows.map(r => r.skipped ? `<tr><td class="r">${r.q}</td><td class="r">${r.K}</td><td colspan="8" class="hint">skipped (needs m ≤ K &lt; n)</td></tr>` : `<tr><td class="r">${r.q}</td><td class="r">${r.K}</td><td class="r">${r.usable}</td><td class="r">${frac(r.eligible, r.usable)}</td><td class="r">${frac(r.nontrivial, r.eligible)}</td><td class="r">${frac(r.moved, r.usable)}</td><td class="r">${r.viol}</td><td class="r">${fmt(r.medRho, 4)}</td><td class="r">${fmt(r.medE, 3)}</td><td class="r">${fmt(100 * r.medExpl, 3)}%</td></tr>`).join('')}</table></div><div class="hint">Choose q and K on development data from structure (energy, forecast error), not from certificate success, so the final test stays honest.</div>`;
    $('#sw-status').textContent = '';
  } catch (err) { $('#sw-status').textContent = 'Failed: ' + (err.message || err); }
  finally { $('#sw-run').disabled = false; }
}

/* ---------- export ---------- */
function checksum(X) { let h = 2166136261 >>> 0; const step = Math.max(1, Math.floor(X.length / 200000)); for (let i = 0; i < X.length; i += step) { const v = Number.isFinite(X[i]) ? Math.round(X[i] * 1e6) : -1; h ^= v & 0xffffffff; h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); }
function exportText(kind) {
  const res = state.res, ds = state.dataset, sub = state.sub, cfg = state.cfg;
  if (kind === 'config') {
    const b = res.blocks; const tsOf = r => ds.times ? new Date(ds.times[Math.min(r, ds.T - 1)]).toISOString() : r;
    return { name: 'certificate_config.json', type: 'application/json', text: JSON.stringify({
      created: new Date().toISOString(), dataset: datasetLabel(), rows: ds.T, locations_total: ds.N, checksum: checksum(ds.X),
      preprocessing: { layout: $('#layout').value, time_column: $('#timecol').selectedOptions[0] ? $('#timecol').selectedOptions[0].textContent : null, zero_is_missing: $('#zeromiss').checked, max_missing_fraction: +$('#missmax').value / 100, windows_never_cross_gaps: true },
      movement_graph: { source: sub.graph.mode, description: sub.graph.desc, k: +$('#knn').value, distance: sub.weighted ? 'edge length (' + sub.graph.metricUnit + ')' : 'hops', subnetwork_rule: $('#selrule').value, start_location: sub.names[0], n: sub.n, diameter: sub.diam, location_ids: sub.names },
      model: { q: cfg.q, K: cfg.K, m: cfg.m, window_matrix: cfg.center, max_transitions: cfg.maxTransitions, strides_by_block: res.strides },
      split: { fractions: cfg.split, boundaries: { tune_start: tsOf(b.b1), calibration_start: tsOf(b.b2), test_start: tsOf(b.b3), end: tsOf(b.T - 1) } },
      prospective: cfg.prospective ? { forecasters: res.modelKeys.map(k => ({ key: k, label: res.models[k].label, selected: res.models[k].info })), lags: cfg.lags, seasonal_period: cfg.seasonPeriod, alpha: cfg.alpha, buffer: cfg.buffer, calibration: cfg.calib, aci_gamma: cfg.aciGamma, conformal_quantile: 'ceil((n_cal+1)(1-alpha))-th smallest' } : null,
      tolerances: { singular_det: 1e-13, maximizer_tie: '1e-9 + 1e-9*max(1,|Fmax|)', margin_zero: 1e-10, smallness: 1e-12 }
    }, null, 2) };
  }
  if (kind === 'summary') {
    const lines = [['section', 'name', 'quantity', 'value', 'denominator'].join(',')];
    const r = res.retro;
    for (const [nm, s] of [['all', r.all], ['test', r.test]]) for (const [k, v, den] of [['usable', s.usable, ''], ['eligible', s.eligible, s.usable], ['fail_c1', s.failC1, s.usable], ['fail_c2_only', s.failC2only, s.usable], ['moved_eligible', s.moved, s.eligible], ['nontrivial', s.nontrivial, s.eligible], ['sharp_moved', s.sharp, s.eligible], ['violations', s.viol, s.eligible], ['median_Pcert_minus_Pact', s.medGap, '']]) lines.push(['retrospective', nm, k, v, den].join(','));
    for (const k of res.modelKeys) { const s = res.summaries[k]; for (const [q2, v, den] of [['test_transitions', s.nTest, ''], ['calibration_transitions', s.nCal, ''], ['zeta', cfg.calib === 'aci' ? s.zetaMed : s.zeta, ''], ['signal_rmse', s.meanRmse, ''], ['median_eQ', s.medEQ, ''], ['q95_eQ', s.q95EQ, ''], ['covered_all', s.covered, s.nTest], ['issued', s.issued, s.nTest], ['nontrivial', s.nontrivial, s.nTest], ['covered_issued', s.coveredIssued, s.issued], ['failures', s.failures, s.issued], ['median_Ppcert_minus_Pcert', s.medExtra, s.both]]) lines.push(['prospective', JSON.stringify(res.models[k].label), q2, v, den].join(',')); }
    return { name: 'certificate_summary.csv', type: 'text/csv', text: lines.join('\n') };
  }
  const keys = res.modelKeys;
  const head = ['t_index', 'time_t1', 'block', 'rho', 'lambda_star', 'det_star', 'B', 'E', 'cond1', 'cond2', 'eligible', 'P_cert', 'P_act', 'P_max', 'nontrivial', 'violation', 'tied_maximizers', 'rank_K_energy', 'sv_ratio', 'S_star', 'S_next'];
  keys.forEach(k => head.push(...['rhoHat', 'eQ', 'signal_rmse', 'zeta', 'r_pred', 'E_pred', 'issued', 'P_pcert', 'covered', 'failure'].map(c => k + '_' + c)));
  const C = E.combos(sub.n, cfg.m);
  const setName = s => C.slice(cfg.m * s, cfg.m * s + cfg.m).map(i => sub.names[i]).join('|');
  const lines = [head.join(',')];
  res.recs.forEach(r => {
    const row = [r.t, ds.times ? new Date(ds.times[r.t + 1]).toISOString() : r.t + 1, BLOCKS[r.block], r.rho, r.lam, r.det, r.B, r.E, +r.c1, +r.c2, +r.eligible, r.eligible ? r.Pcert : '', r.Pact, r.Pmax, +r.nontrivial, +r.viol, r.ties, r.expl, r.gap, JSON.stringify(setName(r.ref)), JSON.stringify(setName(r.next))];
    keys.forEach(k => { const M = r.models[k]; if (!M) row.push('', '', '', '', '', '', '', '', '', ''); else row.push(M.rhoHat, M.eQ, Number.isFinite(M.sig) ? M.sig : '', M.zeta != null ? M.zeta : '', M.rPred != null ? M.rPred : '', M.E != null ? M.E : '', M.eligible != null ? +M.eligible : '', M.eligible ? M.Ppcert : '', M.covered != null ? +M.covered : '', M.fail != null ? +M.fail : ''); });
    lines.push(row.join(','));
  });
  return { name: 'certificate_transitions.csv', type: 'text/csv', text: lines.join('\n') };
}
async function doExport(kind) {
  const f = exportText(kind); const msg = $('#exp-msg');
  try {
    if (window.claude && window.claude.use) {
      const dl = await Promise.race([window.claude.use('downloads'), new Promise(r => setTimeout(() => r(null), 1500))]);
      if (dl) { await dl.save({ filename: f.name, data: new Blob([f.text], { type: f.type }) }); msg.textContent = 'Saved ' + f.name + '.'; return; }
    }
  } catch (e) { /* fall through */ }
  try {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([f.text], { type: f.type })); a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
    msg.innerHTML = `Started download of ${esc(f.name)}. If nothing happened, <button class="link" id="exp-copy">copy it to the clipboard</button> instead.`;
  } catch (e) { msg.innerHTML = `<button class="link" id="exp-copy">Copy ${esc(f.name)} to the clipboard</button>`; }
  const cp = $('#exp-copy'); if (cp) cp.addEventListener('click', async () => { try { await navigator.clipboard.writeText(f.text); msg.textContent = 'Copied ' + f.name + ' (' + f.text.length.toLocaleString() + ' characters).'; } catch (e) { msg.textContent = 'The clipboard is not available here.'; } });
}

/* ============================== related work ============================== */
const RELATED = [
  ['Tracking a moving subspace', [
    { t: 'Online Identification and Tracking of Subspaces from Highly Incomplete Information (GROUSE)', w: 'Balzano, Nowak, Recht, 2010', u: 'https://arxiv.org/abs/1006.4046', p: 'Incremental gradient steps on the Grassmannian that update a subspace estimate from each new, possibly partial, observation in time linear in the dimension.', use: 'A streaming alternative to recomputing the rolling SVD, and a way to keep a projector estimate when only the selected sensors report.' },
    { t: 'Subspace Learning and Imputation for Streaming Big Data Matrices and Tensors', w: 'Mardani, Mateos, Giannakis, 2015', u: 'https://arxiv.org/abs/1404.4667', p: 'Tracks low-rank structure in incomplete streams and places PAST-style recursive least squares and GROUSE in one framework, with network-traffic examples.', use: 'Background for the observation model the mentor flagged: forecasting from all locations versus from selected sensors only.' },
    { t: 'Dynamic Subspace Estimation with Grassmannian Geodesics', w: 'arXiv:2303.14851, 2023', u: 'https://arxiv.org/abs/2303.14851', p: 'Models a time-varying subspace as a piecewise geodesic on the Grassmannian and estimates it from data, noting that accuracy guarantees for tracking under dynamics are largely open.', use: 'Justifies the Grassmann geodesic extrapolation forecaster on this page, and suggests fitting the geodesic over several past windows instead of two.' }
  ]],
  ['Predicting a subspace directly', [
    { t: 'Geodesic Regression on the Grassmannian', w: 'Hong, Kwitt, Singh, Davis, Vasconcelos, Niethammer, ECCV 2014', u: 'https://doi.org/10.1007/978-3-319-10605-2_41', p: 'Generalises least-squares regression to points on the Grassmannian, parametrised by a starting point and velocity; one application is predicting traffic speed from subspace representations of surveillance video.', use: 'The closest precedent for “regress a subspace on time, then extrapolate”. Their parametric (cubic-spline, time-warped) extensions are natural next forecasters for Q̂(t+1).' },
    { t: 'An Interpolation Method for Adapting Reduced-Order Models to Parameter Changes', w: 'Amsallem & Farhat, AIAA Journal, 2008', u: 'https://web.stanford.edu/group/frg/publications/recent/aiaa_j_grassmann.pdf', p: 'Interpolates POD bases on the tangent space of the Grassmann manifold rather than entrywise, so interpolated bases stay orthonormal and angles vary sensibly.', use: 'The same log/exp maps implemented here; supports forecasting in the tangent space (where linear models make sense) and mapping back.' },
    { t: 'Ridge Regression on Riemannian Manifolds for Time-Series Prediction', w: 'Nava-Yazdani, 2024', u: 'https://arxiv.org/abs/2411.18339', p: 'Extends ridge regression to manifold-valued time series using intrinsic polynomials.', use: 'A regularised version of geodesic extrapolation, closer in spirit to the ridge baselines used for the signal.' }
  ]],
  ['Forecasting fields through low-rank projections', [
    { t: 'Multi-Resolution Dynamic Mode Decomposition', w: 'Kutz, Fu, Brunton, 2016', u: 'https://arxiv.org/abs/1506.00564', p: 'Once DMD modes and eigenvalues are fitted, a future state is obtained by plugging in the desired time; no reduced dynamics need to be integrated.', use: 'A cheap linear forecaster whose spatial modes are themselves a subspace; comparing the DMD-mode span with Q(t) is an easy extension.' },
    { t: 'PyDMD: a Python package for robust dynamic mode decomposition', w: 'Ichinaga et al., 2024', u: 'https://arxiv.org/abs/2402.07463', p: 'Maintained implementations of DMD variants, including ones aimed at noisy real-world data.', use: 'Drop-in baseline for the repository’s forecast script; its predictions can be uploaded here as an external forecast.' },
    { t: 'Data-driven forecasting via space–time projection', w: 'Schmidt, Proc. R. Soc. A, 2026', u: 'https://flowphysics.ucsd.edu/assets/papers/Schmidt_2026_RSPA.pdf', p: 'Forecasts high-dimensional processes by projecting onto space–time POD modes, compared against DMD and LSTM.', use: 'Recent evidence that projection-based forecasters can compete with neural ones on structured fields, relevant to the OISST pilot.' }
  ]],
  ['Choosing sensors from a learned basis', [
    { t: 'Optimal Sensor and Actuator Selection Using Balanced Model Reduction', w: 'Manohar, Kutz, Brunton, IEEE TAC, 2022', u: 'https://par.nsf.gov/servlets/purl/10427615', p: 'Greedy QR pivoting on balanced low-rank bases avoids the combinatorial search, with runtime linear in the state dimension.', use: 'A scalable selector to compare against exact enumeration once n or m is too large for the margin computation.' },
    { t: 'Optimized Sampling for Multiscale Dynamics', w: 'Manohar, Kaiser, Brunton, Kutz, 2017', u: 'https://arxiv.org/abs/1712.05085', p: 'Chooses sensors by QR pivots of multiresolution DMD modes, so sensors follow coherent structures at specific time scales.', use: 'Shows sensor sets that change with the time scale of the dynamics, the setting where movement certificates matter.' },
    { t: 'Dynamic Sensor Placement Based on Sampling Theory for Graph Signals', w: 'Nomura, Hara, Higashi, Tanaka, 2024', u: 'https://doi.org/10.1109/OJSP.2024.3466133', p: 'Learned dictionaries with P-hop and Voronoi-restricted local updates.', use: 'The local-update scheme whose losslessness Paper 1 certifies; Paper 2 asks whether the radius can be issued in advance.' }
  ]],
  ['Calibrating the buffer ζ on dependent data', [
    { t: 'Adaptive Conformal Inference Under Distribution Shift', w: 'Gibbs & Candès, NeurIPS 2021', u: 'https://arxiv.org/abs/2106.00170', p: 'Updates the miscoverage level online so that the long-run frequency of misses approaches α whatever the data-generating process, instead of relying on exchangeability.', use: 'Implemented as the “Adaptive (ACI)” option. Gives a defensible long-run statement for traffic, where split-conformal exchangeability fails.' },
    { t: 'Adaptive Conformal Predictions for Time Series', w: 'Zaffran, Dieuleveut, Féron, Goude, Josse, ICML 2022', u: 'https://arxiv.org/abs/2202.07282', p: 'Studies how the ACI learning rate affects efficiency and proposes AgACI, which aggregates several rates online.', use: 'Removes the need to hand-pick γ; a good follow-up once ACI is in the paper.' }
  ]],
  ['Benchmarks used here', [
    { t: 'Diffusion Convolutional Recurrent Neural Network (DCRNN)', w: 'Li, Yu, Shahabi, Liu, ICLR 2018', u: 'https://arxiv.org/abs/1707.01926', p: 'Source of the METR-LA and PEMS-BAY benchmarks and a standard graph forecaster.', use: 'Train it in Python, export x̂ for the test rows, and upload it as an external forecast to compare with the ridge baselines on equal terms.' }
  ]]
];
function renderRelated() {
  $('#related-body').innerHTML = `<h2>How others use subspaces and projectors for prediction</h2>
  <p>Paper 2 forecasts the next data window and reads the next subspace from it. The work below either predicts subspaces directly, forecasts through a low-rank projection, selects sensors from a learned basis, or calibrates prediction errors on time series. Each entry ends with what it suggests for this project.</p>` +
  RELATED.map(([h, items]) => `<h3>${esc(h)}</h3>` + items.map(it => `<div class="ref"><div class="title"><a href="${it.u}">${esc(it.t)}</a></div><div class="who">${esc(it.w)}</div><p>${esc(it.p)}</p><div class="use">${esc(it.use)}</div></div>`).join('')).join('') +
  `<h3>Gaps this project can fill</h3><ul>
  <li>As far as we found, the subspace-prediction work above does not ask what a forecast error does to a combinatorial optimum such as a D-optimal sensor set. The forecast-to-certificate pipeline is that link.</li>
  <li>Subspace trackers report principal-angle error; the certificate needs the spectral-norm projector error, which equals the sine of the largest principal angle. Reporting it lets results from that literature be plugged in directly.</li>
  <li>Calibrating ζ for dependent data is open in this setting. ACI gives a long-run frequency guarantee; a per-transition guarantee would need mixing assumptions on the traffic process.</li></ul>`;
}

/* ============================== routing & wiring ============================== */
function route() {
  const h = (location.hash || '#analyze').slice(1);
  const v = ['analyze', 'method', 'related', 'formats'].includes(h) ? h : 'analyze';
  $$('.view').forEach(s => s.classList.toggle('on', s.id === 'view-' + v));
  $$('nav.tabs a').forEach(a => a.setAttribute('aria-current', a.getAttribute('href') === '#' + v ? 'page' : 'false'));
}
window.__certApp = { state, fmt, esc, pct, fmtTime, E, BLOCKS, saveBlob, recsFor: b => recsFor(b), profileForAgent: () => profileForAgent(), applySettings: o => applySettings(o) };
function profileForAgent() {
  const t = state.table; if (!t) return null;
  const ds = state.dataset;
  const out = { file: state.fileName || (t.demo ? 'built-in example' : 'data'), source: t.demo ? 'example' : t.h5 ? 'hdf5' : t.npy ? 'npy' : t.native ? 'json' : 'table' };
  if (t.header) { out.columns = t.header.length; out.header_sample = t.header.slice(0, 12); out.first_rows = (t.rows || []).slice(0, 3).map(r => r.slice(0, 8)); out.detected_layout = t.guess ? t.guess.layout : null; }
  if (t.h5) out.hdf5_source = t.h5.source;
  out.current_settings = { layout: $('#layout').value, time_column: $('#timecol').selectedOptions[0] ? $('#timecol').selectedOptions[0].textContent : null, zero_is_missing: $('#zeromiss').checked, max_missing_pct: +$('#missmax').value, q: +$('#q').value, K: +$('#K').value, m: +$('#m').value, n: +$('#nsel').value, graph: $('#graphsrc').value, distance_file: state.distTable ? ($('#dist-name').textContent) : null, coordinates_file: state.coordsTable ? $('#coords-name').textContent : null };
  if (ds) {
    let zeros = 0, miss = 0, cnt = 0, mn = Infinity, mx = -Infinity; const zc = [];
    const stepT = Math.max(1, Math.floor(ds.T / 4000));
    for (let i = 0; i < ds.N; i++) { let z = 0, c = 0; for (let t = 0; t < ds.T; t += stepT) { const v = ds.X[t * ds.N + i]; c++; if (!Number.isFinite(v)) { miss++; continue; } if (v === 0) { z++; zeros++; } mn = Math.min(mn, v); mx = Math.max(mx, v); } cnt += c; zc.push(z / c); }
    zc.sort((a, b) => a - b);
    out.data = { rows: ds.T, locations: ds.N, kept_locations: ds.keep.length, time_step_minutes: ds.step ? ds.step / 60000 : null, start: ds.times ? fmtTime(ds.times[0]) : null, end: ds.times ? fmtTime(ds.times[ds.T - 1]) : null, gaps: ds.gaps || 0, missing_pct: +(100 * miss / cnt).toFixed(2), exact_zero_pct: +(100 * zeros / cnt).toFixed(2), median_location_zero_pct: +(100 * zc[zc.length >> 1]).toFixed(2), max_location_zero_pct: +(100 * zc[zc.length - 1]).toFixed(2), min_value: mn, max_value: mx };
  }
  return out;
}
function applySettings(o) {
  const set = (sel, v) => { if (v == null || !$(sel)) return; const el = $(sel); if (el.type === 'checkbox') el.checked = !!v; else el.value = v; };
  set('#zeromiss', o.zero_is_missing); set('#missmax', o.max_missing_pct); set('#q', o.q); set('#K', o.K); set('#m', o.m); set('#nsel', o.n);
  if (o.layout && ['auto', 'wide', 'long', 'transposed', 'grid'].includes(o.layout) && !$('#layout').disabled) set('#layout', o.layout);
  layoutOpts(); refreshData();
}
function wire() {
  window.addEventListener('hashchange', () => { route(); window.scrollTo(0, 0); }); route();
  $$('input[name=src]').forEach(r => r.addEventListener('change', () => { showSrc(); if (srcMode() === 'demo') loadDemo(); }));
  $('#demo-kind').addEventListener('change', loadDemo);
  const drop = $('#drop'), fi = $('#file');
  drop.addEventListener('click', () => fi.click());
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  fi.addEventListener('change', () => { if (fi.files[0]) { drop.innerHTML = `<b>${esc(fi.files[0].name)}</b><br><span class="hint">click to choose another</span>`; loadFile(fi.files[0]); } });
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) { drop.innerHTML = `<b>${esc(f.name)}</b><br><span class="hint">click to choose another</span>`; loadFile(f); } });
  $('#url-go').addEventListener('click', loadUrl);
  $('#layout').addEventListener('change', () => { layoutOpts(); refreshData(); });
  ['#timecol', '#loccol', '#valcol', '#gridw', '#missmax', '#zeromiss'].forEach(s => $(s).addEventListener('change', refreshData));
  ['#graphsrc', '#knn', '#metric', '#nsel', '#selrule', '#startloc'].forEach(s => $(s).addEventListener('change', refreshGeo));
  ['#m', '#K'].forEach(s => $(s).addEventListener('input', comboHint));
  $('#coords-btn').addEventListener('click', () => $('#coords-file').click());
  $('#dist-btn').addEventListener('click', () => $('#dist-file').click());
  $('#ext-btn').addEventListener('click', () => $('#ext-file').click());
  $('#coords-file').addEventListener('change', e => e.target.files[0] && readSide(e.target.files[0], 'coordsTable', '#coords-name'));
  $('#dist-file').addEventListener('change', e => e.target.files[0] && readSide(e.target.files[0], 'distTable', '#dist-name'));
  $('#ext-file').addEventListener('change', e => e.target.files[0] && readSide(e.target.files[0], 'extTable', '#ext-name'));
  $('#do-prosp').addEventListener('change', () => { $('#prosp-opts').style.display = $('#do-prosp').checked ? '' : 'none'; });
  $('#run').addEventListener('click', runAnalysis);
  let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.res) { drawTimeCharts(); drawBubbles(); drawSignal(); renderFit(); drawTod(); if (state.detail) drawCase(); renderPred(); } }, 200); });
  renderRelated();
  showSrc(); loadDemo();
}
wire();
})();
