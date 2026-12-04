#!/usr/bin/env python3
"""
certify_forecast.py — train a forecaster on your sensor data and test it with the
movement certificate.

  Paper 1 (Yin & Schaposnik): retrospective movement certificate, Theorem 3.4.
  Paper 2 (draft):            forecast-assisted certificate, Theorem 3.1.

What it does
  1. Loads a spatiotemporal table: pandas .h5 (METR-LA, PEMS-BAY), .csv, or .npy.
  2. Builds the movement graph (distance file, coordinates, grid or chain) and the
     same 25-location breadth-first subnetwork the website uses (or the ids in a
     config exported by the website).
  3. Splits time into train / tune / calibrate / test blocks.
  4. Trains a spatiotemporal transformer to forecast x(t+1). Its loss adds a
     subspace-consistency term: the forecast should lie in the true next rank-K
     subspace, which is what the certificate needs.
  5. For every test transition: predicted projector Q^(t+1), predicted drift rho^,
     calibrated buffer zeta, prospective radius P_pcert (or abstain), the predicted
     next D-optimal set (free, and restricted to the certified ball), and the
     nominal radius from rho^ and the distance margin.
  6. Trains a small "movement head" on margin features (R(P; rho^) = M(P)/B(rho^),
     lambda*, d*, ...) to predict how far the optimum moves, and clips that
     prediction to P_pcert whenever a certificate is issued.
  7. Writes a forecast CSV the website accepts under "Bring your own forecaster",
     a per-transition CSV, and a JSON summary.

Example
  python certify_forecast.py --data metr-la.h5 --dist distances_la_2012.csv \
      --zero-missing --out runs/metr-la
  python certify_forecast.py --data pems-bay.h5 --dist distances_bay_2017.csv \
      --zero-missing --config certificate_config.json --out runs/pems-bay

Requires numpy, pandas, torch (and PyTables for .h5).
"""
from __future__ import annotations

import argparse
import itertools
import json
import math
import time
from pathlib import Path

import numpy as np
import pandas as pd

try:
    import torch
    import torch.nn as nn
except ImportError:  # the certificate part still runs; only the transformer needs torch
    torch = None

BLOCKS = ["train", "tune", "calibration", "test"]


# ----------------------------------------------------------------------------- data
def load_table(path: str, zero_missing: bool) -> tuple[pd.DataFrame, dict]:
    """Return a time x location DataFrame and geometry hints."""
    p = Path(path)
    hints: dict = {}
    if p.suffix.lower() in {".h5", ".hdf5"}:
        with pd.HDFStore(p, "r") as st:
            key = st.keys()[0]
        df = pd.read_hdf(p, key=key)
    elif p.suffix.lower() == ".npy":
        a = np.load(p)
        if a.ndim == 3:
            T, H, W = a.shape
            df = pd.DataFrame(a.reshape(T, H * W), columns=[f"r{i // W}c{i % W}" for i in range(H * W)])
            hints["grid"] = (H, W)
        elif a.ndim == 2:
            df = pd.DataFrame(a, columns=[f"loc{i}" for i in range(a.shape[1])])
        else:
            raise SystemExit(f"expected a 2-D or 3-D array, got shape {a.shape}")
    else:
        sep = "\t" if p.suffix.lower() in {".tsv", ".tab"} else ","
        df = pd.read_csv(p, sep=sep, index_col=0)
        try:
            idx = pd.to_datetime(df.index)
            df.index = idx
        except (ValueError, TypeError):
            pass
    df.columns = [str(c) for c in df.columns]
    df = df.apply(pd.to_numeric, errors="coerce").astype(float)
    if zero_missing:
        df = df.mask(df == 0)
    df = df.sort_index()
    return df, hints


def gaps_from_index(index) -> np.ndarray:
    """gap_before[t] = True when row t does not follow row t-1 at the usual step."""
    T = len(index)
    gap = np.zeros(T, dtype=bool)
    if isinstance(index, pd.DatetimeIndex) and T > 2:
        d = np.diff(index.asi8).astype(float)
        step = np.median(d)
        gap[1:] = np.abs(d - step) > 0.01 * step
    return gap


# ----------------------------------------------------------------------------- graph
def haversine(a, b):
    r = math.pi / 180
    dlat, dlon = (b[0] - a[0]) * r, (b[1] - a[1]) * r
    h = math.sin(dlat / 2) ** 2 + math.cos(a[0] * r) * math.cos(b[0] * r) * math.sin(dlon / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def build_graph(names, k, dist_file=None, coords_file=None, grid=None):
    """Symmetrised k-nearest-neighbour graph, the same rules as the website."""
    N = len(names)
    pos = {str(nm): i for i, nm in enumerate(names)}
    adj = [dict() for _ in range(N)]

    def link(a, b, w):
        if a == b:
            return
        if b not in adj[a] or w < adj[a][b]:
            adj[a][b] = w
            adj[b][a] = w

    if dist_file:
        e = pd.read_csv(dist_file, header=None, dtype=str)
        if not e.iloc[0, 2].replace(".", "", 1).isdigit():
            e = e.iloc[1:]
        out = [[] for _ in range(N)]
        for a, b, w in e.itertuples(index=False):
            a, b = pos.get(str(a).strip()), pos.get(str(b).strip())
            if a is None or b is None or a == b:
                continue
            out[a].append((b, max(float(w), 1e-9)))
        for a, lst in enumerate(out):
            for b, w in sorted(lst, key=lambda x: x[1])[:k]:
                link(a, b, w)
        desc = f"{k} nearest by {Path(dist_file).name}"
    elif coords_file:
        c = pd.read_csv(coords_file, header=None, dtype=str)
        if not c.iloc[0, -1].replace(".", "", 1).replace("-", "", 1).isdigit():
            c = c.iloc[1:]
        best = max(range(c.shape[1] - 2), key=lambda j: c.iloc[:, j].str.strip().isin(pos).sum())
        xy = {}
        for row in c.itertuples(index=False):
            i = pos.get(str(row[best]).strip())
            if i is not None:
                xy[i] = (float(row[-2]), float(row[-1]))
        latlon = all(abs(v[0]) <= 90 for v in xy.values())
        for a in xy:
            ds = sorted(((b, haversine(xy[a], xy[b]) if latlon else math.dist(xy[a], xy[b])) for b in xy if b != a), key=lambda x: x[1])
            for b, w in ds[:k]:
                link(a, b, max(w, 1e-9))
        desc = f"{k} nearest by coordinates"
    elif grid:
        H, W = grid
        for i in range(N):
            r, cc = divmod(i, W)
            if cc + 1 < W:
                link(i, i + 1, 1.0)
            if r + 1 < H:
                link(i, i + W, 1.0)
        desc = "grid, 4 neighbours"
    else:
        for i in range(N - 1):
            link(i, i + 1, 1.0)
        desc = "chain in column order (no physical geometry)"
    return [sorted(d.items()) for d in adj], desc


def components(adj):
    comp = [-1] * len(adj)
    sizes = []
    for s in range(len(adj)):
        if comp[s] >= 0:
            continue
        q, comp[s] = [s], len(sizes)
        for u in q:
            for v, _ in adj[u]:
                if comp[v] < 0:
                    comp[v] = len(sizes)
                    q.append(v)
        sizes.append(len(q))
    return comp, sizes


def bfs_subnetwork(adj, n, start=None):
    comp, sizes = components(adj)
    big = int(np.argmax(sizes))
    if start is None or comp[start] != big:
        start = next(i for i in range(len(adj)) if comp[i] == big)
    seen, q, out = {start}, [start], []
    h = 0
    while h < len(q) and len(out) < n:
        u = q[h]
        h += 1
        out.append(u)
        for v, _ in sorted(adj[u], key=lambda x: (x[1], x[0])):
            if v not in seen:
                seen.add(v)
                q.append(v)
    return out, sizes[big]


def all_pairs(adj_sub, n, weighted):
    D = np.full((n, n), np.inf)
    np.fill_diagonal(D, 0)
    for a, lst in enumerate(adj_sub):
        for b, w in lst:
            D[a, b] = w if weighted else 1.0
    for k in range(n):  # Floyd–Warshall; n is small
        D = np.minimum(D, D[:, [k]] + D[[k], :])
    return D


# ----------------------------------------------------------------------------- linear algebra
def run_lengths(X, gap):
    ok = np.isfinite(X).all(axis=1)
    rl = np.zeros(len(X), dtype=int)
    for t in range(len(X)):
        rl[t] = (rl[t - 1] + 1 if t > 0 and not gap[t] else 1) if ok[t] else 0
    return rl


def top_basis(G, K):
    """leading K eigenvectors of symmetric Gram matrices, batched (..., n, n) -> (..., n, K)."""
    w, V = np.linalg.eigh(G)
    return V[..., ::-1][..., :K], w[..., ::-1]


def window_bases(X, ts, q, K, center=False, xhat=None, chunk=2048):
    """bases V_t (len(ts), n, K) for windows ending at ts; xhat replaces the last row if given."""
    n = X.shape[1]
    out = np.empty((len(ts), n, K))
    gap = np.empty(len(ts))
    for s in range(0, len(ts), chunk):
        tt = np.asarray(ts[s:s + chunk])
        W = np.stack([X[t - q + 1:t + 1] for t in tt]).copy()
        if xhat is not None:
            W[:, -1, :] = xhat[s:s + chunk]
        if center:
            W -= W.mean(axis=1, keepdims=True)
        G = np.einsum("bqi,bqj->bij", W, W)
        V, w = top_basis(G, K)
        out[s:s + chunk] = V
        sv = np.sqrt(np.clip(w, 0, None))
        gap[s:s + chunk] = sv[:, K - 1] / np.maximum(sv[:, K], 1e-300)
    return out, gap


def proj_dist(Va, Vb):
    """||P_a - P_b||_2 for equal-rank projectors = ||(I - Va Va^T) Vb||_2, batched."""
    R = Vb - Va @ (np.swapaxes(Va, -1, -2) @ Vb)
    return np.minimum(1.0, np.linalg.svd(R, compute_uv=False)[..., 0])


# ----------------------------------------------------------------------------- certificate
class Landscape:
    """Combinatorial objects shared by every transition."""

    def __init__(self, n, m, D):
        self.n, self.m, self.D = n, m, D
        self.C = np.array(list(itertools.combinations(range(n), m)))
        perms = list(itertools.permutations(range(m)))
        nc = len(self.C)
        DM = np.full((nc, nc), np.inf)
        for p in perms:  # bottleneck matching distance between every pair of configurations
            dd = np.max(D[self.C[:, None, :], self.C[None, :, list(p)]], axis=2)
            DM = np.minimum(DM, dd)
        self.DM = DM

    def objective(self, V, chunk=2048):
        """F_t(S) = log det Q_SS for all S, batched over V (B, n, K), in chunks to bound memory."""
        out = np.empty((len(V), len(self.C)))
        for s in range(0, len(V), chunk):
            Q = V[s:s + chunk] @ np.swapaxes(V[s:s + chunk], -1, -2)
            det = np.linalg.det(Q[:, self.C[:, :, None], self.C[:, None, :]])
            with np.errstate(divide="ignore"):
                out[s:s + chunk] = np.where(det > 1e-13, np.log(np.maximum(det, 1e-300)), -np.inf)
        return out

    def at(self, F_row, V_row):
        ref = int(np.argmax(F_row))
        c = self.C[ref]
        Q_ss = V_row[c] @ V_row[c].T
        ev = np.linalg.eigvalsh(Q_ss)
        lam, det = float(ev[0]), float(np.prod(ev))
        dm = self.DM[ref]
        radii = np.unique(dm)
        order = np.argsort(dm)
        Fs, ds = F_row[order], dm[order]
        # best objective strictly beyond each radius (suffix maximum over the sorted distances)
        suf = np.maximum.accumulate(Fs[::-1])[::-1]
        pos = np.searchsorted(ds, radii, side="right")
        beyond = np.array([suf[k] if k < len(ds) else -np.inf for k in pos])
        margin = F_row[ref] - beyond
        margin[np.abs(margin) < 1e-10] = 0.0
        return dict(ref=ref, lam=lam, det=det, dm=dm, radii=radii, margin=margin, Pmax=float(radii[-1]), F=F_row)


def certificate(L, r, m):
    if not np.isfinite(r):
        return dict(eligible=False, B=np.inf, E=np.inf, Pcert=np.nan, nontrivial=False, c1=False, c2=False)
    eta1 = 2 * m * r / L["lam"]
    eta2 = 2 * m * r * math.exp(min(eta1, 700)) / L["det"]
    B = eta1 + eta2
    c1 = r <= L["lam"] / 2 + 1e-12
    c2 = r <= L["det"] * math.exp(-eta1) / 2 + 1e-12
    E = max(2 * r / L["lam"], 2 * r * math.exp(min(eta1, 700)) / L["det"])
    P = np.nan
    if c1 and c2:
        ok = np.nonzero(L["margin"] > B)[0]
        P = float(L["radii"][ok[0]]) if len(ok) else L["Pmax"]
    return dict(eligible=bool(c1 and c2), B=B, E=E, Pcert=P, nontrivial=bool(c1 and c2 and P < L["Pmax"]), c1=c1, c2=c2)


def maximizers(F):
    fmax = F.max()
    tol = 1e-9 + 1e-9 * max(1.0, abs(fmax))
    return np.nonzero(F >= fmax - tol)[0], fmax


def conformal_quantile(errs, alpha):
    a = np.sort(np.asarray([e for e in errs if np.isfinite(e)]))
    n = len(a)
    k = math.ceil((n + 1) * (1 - alpha))
    return np.inf if n == 0 or k > n else float(a[k - 1])


# ----------------------------------------------------------------------------- forecasters
def ridge_ar(X, train_t, lags, lam, mu):
    """per-node ridge AR(L) on centred values; returns predict(t) -> x^(t+1)."""
    n = X.shape[1]
    Xc = X - mu
    W = []
    for v in range(n):
        Phi = np.stack([np.r_[Xc[t - lags + 1:t + 1, v][::-1], 1.0] for t in train_t])
        y = Xc[np.asarray(train_t) + 1, v]
        A = Phi.T @ Phi
        A += lam * np.trace(A) / A.shape[0] * np.eye(A.shape[0])
        W.append(np.linalg.solve(A, Phi.T @ y))
    W = np.array(W)

    def predict(ts):
        ts = np.asarray(ts)
        lagged = np.stack([Xc[ts - l] for l in range(lags)], axis=-1)  # (B, n, L)
        return np.einsum("bnl,nl->bn", lagged, W[:, :lags]) + W[:, lags] + mu
    return predict


if torch is not None:
    class STTransformer(nn.Module):
        """Factorised spatiotemporal transformer.

        Tokens are (time, location) pairs: value embedding + location embedding +
        position-in-history embedding + time-of-day embedding. Each layer applies
        temporal self-attention (per location, across the H past steps) and then
        spatial self-attention (per time step, across locations), the spatial one
        masked to the movement graph's 2-hop neighbourhood. The head predicts the
        standardised change x(t+1) - x(t) at every location.
        """

        def __init__(self, n, H, d=64, heads=4, layers=2, tod_bins=288, spatial_mask=None, dropout=0.1):
            super().__init__()
            self.n, self.H, self.tod_bins = n, H, tod_bins
            self.val = nn.Linear(1, d)
            self.loc = nn.Parameter(torch.randn(n, d) * 0.02)
            self.pos = nn.Parameter(torch.randn(H, d) * 0.02)
            self.tod = nn.Embedding(tod_bins, d)
            self.temporal = nn.ModuleList(nn.TransformerEncoderLayer(d, heads, 2 * d, dropout, batch_first=True, norm_first=True) for _ in range(layers))
            self.spatial = nn.ModuleList(nn.TransformerEncoderLayer(d, heads, 2 * d, dropout, batch_first=True, norm_first=True) for _ in range(layers))
            self.head = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, d), nn.GELU(), nn.Linear(d, 1))
            self.register_buffer("mask", None if spatial_mask is None else ~torch.as_tensor(spatial_mask, dtype=torch.bool))

        def forward(self, x, tod):
            # x: (B, H, n) standardised; tod: (B, H) integer bins
            B, H, n = x.shape
            z = self.val(x.unsqueeze(-1)) + self.loc[None, None] + self.pos[None, :, None] + self.tod(tod)[:, :, None]
            for tl, sl in zip(self.temporal, self.spatial):
                zt = tl(z.permute(0, 2, 1, 3).reshape(B * n, H, -1)).reshape(B, n, H, -1).permute(0, 2, 1, 3)
                z = sl(zt.reshape(B * H, n, -1), src_mask=self.mask).reshape(B, H, n, -1)
            return self.head(z[:, -1]).squeeze(-1)  # (B, n)


def tod_bins_of(index, T, bins):
    if isinstance(index, pd.DatetimeIndex):
        sec = (index.hour * 3600 + index.minute * 60 + index.second).to_numpy()
        return (sec * bins // 86400).astype(int)
    return np.zeros(T, dtype=int)


def train_transformer(X, index, train_t, tune_t, V_next, args, adj_sub, D):
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    dev = torch.device("cuda" if args.device == "auto" and torch.cuda.is_available() else ("cpu" if args.device == "auto" else args.device))
    T, n = X.shape
    tr_rows = np.unique(np.concatenate([np.arange(t - args.history + 1, t + 2) for t in train_t]))
    mu, sd = np.nanmean(X[tr_rows], axis=0), np.nanstd(X[tr_rows], axis=0) + 1e-6
    Z = np.nan_to_num((X - mu) / sd)
    tod = tod_bins_of(index, T, 288)
    mask = (D <= 2) if args.graph_mask else None
    model = STTransformer(n, args.history, d=args.d_model, heads=args.heads, layers=args.layers, spatial_mask=mask).to(dev)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    Zt, tod_t = torch.tensor(Z, dtype=torch.float32), torch.tensor(tod)
    mu_t, sd_t = torch.tensor(mu, dtype=torch.float32, device=dev), torch.tensor(sd, dtype=torch.float32, device=dev)

    def batch(ts):
        ts = torch.as_tensor(ts)
        idx = ts[:, None] - torch.arange(args.history - 1, -1, -1)[None]
        return Zt[idx].to(dev), tod_t[idx].to(dev), Zt[ts + 1].to(dev), Zt[ts].to(dev)

    def loss_on(ts, Vn=None):
        xb, tb, yb, last = batch(ts)
        delta = model(xb, tb)
        pred = last + delta
        loss = ((pred - yb) ** 2).mean()
        sub = torch.zeros((), device=dev)
        if Vn is not None and args.subspace_weight > 0:
            # subspace-consistency: the raw forecast should lie in the true next rank-K subspace
            raw = pred * sd_t + mu_t
            V = torch.as_tensor(Vn, dtype=torch.float32, device=dev)
            resid = raw - (V @ (V.transpose(1, 2) @ raw.unsqueeze(-1))).squeeze(-1)
            sub = ((resid / sd_t) ** 2).mean()  # in standardised units, comparable to the MSE term
            loss = loss + args.subspace_weight * sub
        return loss, sub

    best, best_state, bad = np.inf, None, 0
    train_t = np.asarray(train_t)
    for ep in range(args.epochs):
        model.train()
        perm = np.random.permutation(len(train_t))
        tot, tots = 0.0, 0.0
        for s in range(0, len(perm), args.batch):
            ii = perm[s:s + args.batch]
            loss, sub = loss_on(train_t[ii], V_next[ii] if V_next is not None else None)
            opt.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            tot += loss.item() * len(ii)
            tots += sub.item() * len(ii)
        model.eval()
        with torch.no_grad():
            val = np.mean([loss_on(tune_t[s:s + 512])[0].item() for s in range(0, len(tune_t), 512)]) if len(tune_t) else tot / len(train_t)
        print(f"  epoch {ep + 1:3d}  train {tot / len(train_t):.4f} (subspace {tots / len(train_t):.4f})  tune MSE {val:.4f}")
        if val < best - 1e-5:
            best, bad = val, 0
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
        else:
            bad += 1
            if bad >= args.patience:
                break
    if best_state is not None:
        model.load_state_dict(best_state)
    model.eval()

    def predict(ts):
        out = []
        with torch.no_grad():
            for s in range(0, len(ts), 512):
                xb, tb, _, last = batch(np.asarray(ts[s:s + 512]))
                out.append(((last + model(xb, tb)) * sd_t + mu_t).cpu().numpy())
        return np.concatenate(out) if out else np.empty((0, n))
    return predict, model, dict(mu=mu.tolist(), sd=sd.tolist(), best_tune_mse=float(best))


# ----------------------------------------------------------------------------- movement head
def margin_features(L, cert_nom, rho_hat, rho_prev, free_dm, gap, hour, n_rad):
    R = np.full(n_rad, 4.0)
    B = cert_nom["B"]
    ratio = np.where(L["margin"] > 0, L["margin"] / max(B, 1e-12), 1e-6)
    ratio = np.log10(np.clip(ratio, 1e-6, 1e4))
    R[:min(n_rad, len(ratio))] = ratio[:n_rad]
    return np.r_[R, math.log10(max(rho_hat, 1e-8)), math.log10(max(rho_prev, 1e-8)), math.log10(L["lam"]), math.log10(max(L["det"], 1e-12)),
                 math.log10(min(max(cert_nom["E"], 1e-6), 1e6)), free_dm, math.log10(min(max(gap, 1e-3), 1e3)),
                 math.sin(2 * math.pi * hour / 24), math.cos(2 * math.pi * hour / 24)]


def train_movement_head(Xf, y, classes, seed):
    torch.manual_seed(seed)
    mu, sd = Xf.mean(0), Xf.std(0) + 1e-6
    net = nn.Sequential(nn.Linear(Xf.shape[1], 64), nn.ReLU(), nn.Linear(64, 64), nn.ReLU(), nn.Linear(64, len(classes)))
    opt = torch.optim.Adam(net.parameters(), lr=3e-3, weight_decay=1e-4)
    Xt = torch.tensor((Xf - mu) / sd, dtype=torch.float32)
    yt = torch.tensor([classes.index(v) for v in y])
    for _ in range(400):
        opt.zero_grad()
        loss = nn.functional.cross_entropy(net(Xt), yt)
        loss.backward()
        opt.step()
    net.eval()

    def predict(F):
        with torch.no_grad():
            return np.array(classes)[net(torch.tensor((F - mu) / sd, dtype=torch.float32)).argmax(1).numpy()]
    return predict


# ----------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", required=True, help=".h5 (pandas), .csv (time x locations) or .npy")
    ap.add_argument("--dist", help="distance edge list from,to,cost (e.g. distances_la_2012.csv)")
    ap.add_argument("--coords", help="locations file with an id column and lat/lon (or x/y)")
    ap.add_argument("--config", help="certificate_config.json exported by the website; overrides location ids, q, K, m, split, alpha")
    ap.add_argument("--zero-missing", action="store_true", help="treat 0 as missing (loop detectors)")
    ap.add_argument("--max-missing", type=float, default=0.10)
    ap.add_argument("--knn", type=int, default=3)
    ap.add_argument("--n", type=int, default=25)
    ap.add_argument("--weighted", action="store_true", help="distance = edge length instead of hops")
    ap.add_argument("--q", type=int, default=48)
    ap.add_argument("--K", type=int, default=5)
    ap.add_argument("--m", type=int, default=2)
    ap.add_argument("--center", action="store_true")
    ap.add_argument("--split", default="0.5,0.1,0.2", help="train,tune,calibrate fractions; test is the rest")
    ap.add_argument("--alpha", type=float, default=0.1)
    ap.add_argument("--buffer", choices=["triangle", "direct"], default="triangle")
    ap.add_argument("--models", default="persistence,ridge,transformer,subspace")
    ap.add_argument("--lags", type=int, default=3)
    ap.add_argument("--history", type=int, default=12, help="transformer input length H")
    ap.add_argument("--d-model", type=int, default=64)
    ap.add_argument("--heads", type=int, default=4)
    ap.add_argument("--layers", type=int, default=2)
    ap.add_argument("--epochs", type=int, default=20)
    ap.add_argument("--patience", type=int, default=4)
    ap.add_argument("--batch", type=int, default=128)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--subspace-weight", type=float, default=1.0)
    ap.add_argument("--graph-mask", action="store_true", help="restrict spatial attention to 2 hops on the movement graph")
    ap.add_argument("--max-transitions", type=int, default=0, help="evaluate every s-th transition so at most this many remain (0 = all)")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--out", default="runs/latest")
    args = ap.parse_args()
    t_start = time.time()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    cfg_in = json.loads(Path(args.config).read_text()) if args.config else None
    if cfg_in:
        args.q, args.K, args.m = cfg_in["model"]["q"], cfg_in["model"]["K"], cfg_in["model"]["m"]
        fr = cfg_in["split"]["fractions"]
        args.split = f"{fr['train']},{fr['tune']},{fr['cal']}"
        if cfg_in.get("prospective"):
            args.alpha = cfg_in["prospective"]["alpha"]
            args.buffer = cfg_in["prospective"]["buffer"]

    # ---- data and geometry
    df, hints = load_table(args.data, args.zero_missing)
    miss = df.isna().mean()
    df = df.loc[:, miss <= args.max_missing]
    names = list(df.columns)
    adj, gdesc = build_graph(names, args.knn, args.dist, args.coords, hints.get("grid"))
    if cfg_in:
        ids = [str(x) for x in cfg_in["movement_graph"]["location_ids"]]
        pos = {nm: i for i, nm in enumerate(names)}
        missing = [x for x in ids if x not in pos]
        if missing:
            raise SystemExit(f"config location ids not in the data: {missing[:5]}")
        chosen, comp_size = [pos[x] for x in ids], len(ids)
    else:
        chosen, comp_size = bfs_subnetwork(adj, args.n)
    n = len(chosen)
    loc = {g: i for i, g in enumerate(chosen)}
    adj_sub = [[(loc[v], w) for v, w in adj[g] if v in loc] for g in chosen]
    D = all_pairs(adj_sub, n, args.weighted)
    if not np.isfinite(D).all():
        raise SystemExit("the selected subnetwork is not connected on the movement graph")
    X = df.iloc[:, chosen].to_numpy(float)
    index = df.index
    T = len(X)
    gap = gaps_from_index(index)
    rl = run_lengths(X, gap)
    q, K, m = args.q, args.K, args.m
    if not (m <= K < n and q >= K):
        raise SystemExit("need m <= K < n and q >= K")
    print(f"data: {T} rows x {df.shape[1]} kept locations; graph: {gdesc}; largest component {comp_size}; subnetwork n={n}, diameter {D.max():g}")

    # ---- blocks and transitions
    f = [float(x) for x in args.split.split(",")]
    b1 = int(T * f[0]); b2 = b1 + int(T * f[1]); b3 = b2 + int(T * f[2])
    block_of = lambda t1: 0 if t1 < b1 else 1 if t1 < b2 else 2 if t1 < b3 else 3
    need = max(q, args.history, args.lags) + 1
    trans = np.array([t for t in range(need - 1, T - 1) if rl[t + 1] >= need + 1])
    if args.max_transitions and len(trans) > args.max_transitions:
        stride = math.ceil(len(trans) / args.max_transitions)
        trans = trans[::stride]
    blk = np.array([block_of(t + 1) for t in trans])
    print("transitions per block:", {BLOCKS[b]: int((blk == b).sum()) for b in range(4)})

    # ---- projectors
    V0, gapr = window_bases(X, trans, q, K, args.center)
    V1, _ = window_bases(X, trans + 1, q, K, args.center)
    Vm1, _ = window_bases(X, trans - 1, q, K, args.center)
    rho = proj_dist(V0, V1)
    rho_prev = proj_dist(Vm1, V0)
    LS = Landscape(n, m, D)
    F0 = LS.objective(V0)
    F1 = LS.objective(V1)
    Ls = [LS.at(F0[i], V0[i]) for i in range(len(trans))]

    recs = []
    for i, t in enumerate(trans):
        L = Ls[i]
        c = certificate(L, rho[i], m)
        mx, _ = maximizers(F1[i])
        Pact = float(L["dm"][mx].max())
        recs.append(dict(t=int(t), time=str(index[t + 1]) if isinstance(index, pd.DatetimeIndex) else int(t + 1), block=BLOCKS[blk[i]],
                         rho=float(rho[i]), lam=L["lam"], det=L["det"], B=c["B"], E=c["E"], eligible=c["eligible"], Pcert=c["Pcert"],
                         Pact=Pact, Pmax=L["Pmax"], nontrivial=c["nontrivial"], violation=bool(c["eligible"] and Pact > c["Pcert"] + 1e-9),
                         S_t="|".join(names[chosen[j]] for j in LS.C[L["ref"]]), S_next="|".join(names[chosen[j]] for j in LS.C[mx[0]])))

    # ---- forecasters
    train_t = trans[blk == 0]
    tune_t = trans[blk == 1]
    mu = np.nanmean(X[:b1], axis=0)
    eval_t = trans[blk >= 1]
    forecasts, meta = {}, {}
    wanted = [s.strip() for s in args.models.split(",") if s.strip()]
    if "persistence" in wanted:
        forecasts["persistence"] = lambda ts: X[np.asarray(ts)]
    if "ridge" in wanted:
        best = None
        for lam in [1e-4, 1e-3, 1e-2, 1e-1, 1.0]:
            pr = ridge_ar(X, train_t[-20000:], args.lags, lam, mu)
            err = np.mean((pr(tune_t) - X[tune_t + 1]) ** 2) if len(tune_t) else 0
            if best is None or err < best[0]:
                best = (err, lam, pr)
        forecasts["ridge"] = best[2]
        meta["ridge"] = {"lambda": best[1]}
    if "transformer" in wanted:
        if torch is None:
            print("torch not installed: skipping the transformer")
        else:
            print("training the spatiotemporal transformer ...")
            Vn = V1[blk == 0] if args.subspace_weight > 0 else None
            pr, model, info = train_transformer(X, index, train_t, tune_t, Vn, args, adj_sub, D)
            forecasts["transformer"] = pr
            meta["transformer"] = info
            torch.save({"state_dict": model.state_dict(), "args": vars(args), "locations": [names[g] for g in chosen], **info}, out / "transformer.pt")

    results = {}
    eval_idx = np.nonzero(blk >= 1)[0]
    for key in wanted:
        if key == "subspace":
            Vh = V0[eval_idx]
            xh = None
        elif key in forecasts:
            xh = forecasts[key](trans[eval_idx])
            # predicted window: rows t-q+2 .. t followed by x^(t+1)
            Vh, _ = window_bases(X, trans[eval_idx] + 1, q, K, args.center, xhat=xh)
        else:
            continue
        rho_hat = proj_dist(V0[eval_idx], Vh)
        eQ = proj_dist(Vh, V1[eval_idx])
        Fh = LS.objective(Vh)
        rows = []
        for j, i in enumerate(eval_idx):
            L = Ls[i]
            mx, f1max = maximizers(F1[i])
            nom = certificate(L, rho_hat[j], m)
            free = int(np.argmax(Fh[j]))
            sig = float(np.sqrt(np.mean((xh[j] - X[trans[i] + 1]) ** 2))) if xh is not None else np.nan
            rows.append(dict(i=int(i), rho_hat=float(rho_hat[j]), eQ=float(eQ[j]), sig=sig, nom=nom, free=free, Fh=Fh[j]))
        # calibrate on the calibration block
        score = (lambda r: recs[r["i"]]["rho"] - r["rho_hat"]) if args.buffer == "direct" else (lambda r: r["eQ"])
        zeta = conformal_quantile([score(r) for r in rows if blk[r["i"]] == 2], args.alpha)
        for r in rows:
            rec, L = recs[r["i"]], Ls[r["i"]]
            r["zeta"] = zeta
            r["r_pred"] = max(0.0, r["rho_hat"] + zeta)
            r["covered"] = bool(rec["rho"] <= r["r_pred"] + 1e-15) if args.buffer == "direct" else bool(r["eQ"] <= zeta)
            c = certificate(L, r["r_pred"], m)
            r.update(issued=c["eligible"], Ppcert=c["Pcert"], E_pred=c["E"], fail=bool(c["eligible"] and rec["Pact"] > c["Pcert"] + 1e-9))
            # predicted next set: free, and inside the certified (or nominal) ball
            rad = c["Pcert"] if c["eligible"] else (r["nom"]["Pcert"] if r["nom"]["eligible"] else L["Pmax"])
            inside = np.nonzero(L["dm"] <= rad + 1e-12)[0]
            con = int(inside[np.argmax(r["Fh"][inside])])
            mx, f1max = maximizers(F1[r["i"]])
            r.update(free_dm=float(L["dm"][r["free"]]), con=con, con_dm=float(L["dm"][con]), radius=float(rad),
                     free_hit=bool(r["free"] in mx), con_hit=bool(con in mx),
                     free_regret=float(f1max - F1[r["i"]][r["free"]]), con_regret=float(f1max - F1[r["i"]][con]))
        results[key] = dict(rows=rows, zeta=zeta)
        if xh is not None:  # forecast CSV the website accepts (row r holds x^ for row r)
            full = np.full((T, n), np.nan)
            full[trans[eval_idx] + 1] = xh
            fdf = pd.DataFrame(full, columns=[names[g] for g in chosen])
            fdf.insert(0, "time", [str(x) for x in index] if isinstance(index, pd.DatetimeIndex) else range(T))
            fdf.to_csv(out / f"forecast_{key}.csv", index=False)

    # ---- movement head on margin features (fit on tune + calibration, report on test)
    head_report = {}
    base_key = "transformer" if "transformer" in results else next(iter(results), None)
    if torch is not None and base_key:
        rows = results[base_key]["rows"]
        n_rad = int(min(16, max(len(Ls[r["i"]]["radii"]) for r in rows)))
        hour = lambda i: index[trans[i] + 1].hour if isinstance(index, pd.DatetimeIndex) else 0
        feats = np.stack([margin_features(Ls[r["i"]], r["nom"], r["rho_hat"], rho_prev[r["i"]], r["free_dm"], gapr[r["i"]], hour(r["i"]), n_rad) for r in rows])
        y = np.array([recs[r["i"]]["Pact"] for r in rows])
        fit = np.array([blk[r["i"]] in (1, 2) for r in rows])
        test = np.array([blk[r["i"]] == 3 for r in rows])
        classes = sorted(set(y[fit].tolist()) | {0.0})
        if fit.sum() > 20 and test.sum() > 0:
            pred = train_movement_head(feats[fit], y[fit], classes, args.seed)(feats[test])
            ppc = np.array([r["Ppcert"] if r["issued"] else np.inf for r in rows])[test]
            clipped = np.minimum(pred, ppc)
            yt = y[test]
            def rep(p):
                return dict(mae=float(np.mean(np.abs(p - yt))), exact=float(np.mean(p == yt)),
                            move_recall=float(np.mean(p[yt > 0] > 0)) if (yt > 0).any() else None,
                            move_precision=float(np.mean(yt[p > 0] > 0)) if (p > 0).any() else None)
            head_report = {"forecaster": base_key, "classes": classes, "test_n": int(test.sum()), "moves_in_test": int((yt > 0).sum()),
                           "head": rep(pred), "head_clipped_to_Ppcert": rep(clipped), "always_zero": rep(np.zeros_like(yt)),
                           "free_set_distance": rep(np.array([r["free_dm"] for r in rows])[test])}
            for r, p in zip([r for r, k in zip(rows, test) if k], clipped):
                r["head_pred"] = float(p)

    # ---- summaries and files
    def retro(sel):
        rs = [r for r in recs if sel(r)]
        el = [r for r in rs if r["eligible"]]
        return dict(transitions=len(rs), eligible=len(el), nontrivial=sum(r["nontrivial"] for r in el),
                    moved=sum(r["Pact"] > 0 for r in rs), violations=sum(r["violation"] for r in el))
    summary = {"data": args.data, "rows": T, "n": n, "q": q, "K": K, "m": m, "graph": gdesc,
               "locations": [names[g] for g in chosen], "alpha": args.alpha, "buffer": args.buffer,
               "blocks": {"tune_start": str(index[b1]), "calibration_start": str(index[b2]), "test_start": str(index[b3]) if b3 < T else None},
               "retrospective": {"all": retro(lambda r: True), "test": retro(lambda r: r["block"] == "test")},
               "prospective": {}, "movement_head": head_report, "forecaster_meta": meta, "seconds": round(time.time() - t_start, 1)}
    for key, R in results.items():
        rs = [r for r in R["rows"] if blk[r["i"]] == 3]
        iss = [r for r in rs if r["issued"]]
        summary["prospective"][key] = dict(
            test=len(rs), zeta=R["zeta"], signal_rmse=float(np.sqrt(np.nanmean([r["sig"] ** 2 for r in rs]))) if rs and np.isfinite(rs[0]["sig"]) else None,
            median_eQ=float(np.median([r["eQ"] for r in rs])) if rs else None, covered=sum(r["covered"] for r in rs),
            issued=len(iss), nontrivial=sum(r["Ppcert"] < Ls[r["i"]]["Pmax"] for r in iss), failures=sum(r["fail"] for r in iss),
            next_set_right_free=sum(r["free_hit"] for r in rs), next_set_right_in_radius=sum(r["con_hit"] for r in rs),
            nominal_issued=sum(r["nom"]["eligible"] for r in rs),
            nominal_covers=sum(r["nom"]["eligible"] and recs[r["i"]]["Pact"] <= r["nom"]["Pcert"] + 1e-9 for r in rs))
        for r in R["rows"]:
            rec = recs[r["i"]]
            rec.update({f"{key}_{k}": v for k, v in dict(rho_hat=r["rho_hat"], eQ=r["eQ"], signal_rmse=r["sig"], zeta=r["zeta"], r_pred=r["r_pred"],
                                                      issued=r["issued"], P_pcert=r["Ppcert"], covered=r["covered"], failure=r["fail"],
                                                      nominal_radius=r["nom"]["Pcert"], free_set_dist=r["free_dm"], free_set_right=r["free_hit"],
                                                      radius_set_dist=r["con_dm"], radius_set_right=r["con_hit"], head_pred=r.get("head_pred")).items()})
    pd.DataFrame(recs).to_csv(out / "transitions.csv", index=False)
    (out / "summary.json").write_text(json.dumps(summary, indent=2, default=float))
    (out / "config.json").write_text(json.dumps(vars(args), indent=2))

    # ---- report
    ra = summary["retrospective"]["all"]
    print(f"\nretrospective (all sampled): eligible {ra['eligible']}/{ra['transitions']}, nontrivial {ra['nontrivial']}/{ra['eligible']}, "
          f"moved {ra['moved']}, violations {ra['violations']}")
    print(f"{'forecaster':<13}{'RMSE':>8}{'med eQ':>9}{'zeta':>9}{'covered':>10}{'issued':>9}{'fail':>6}{'set right':>11}{'in radius':>11}")
    for key, s in summary["prospective"].items():
        rm = f"{s['signal_rmse']:.3f}" if s["signal_rmse"] is not None else "–"
        print(f"{key:<13}{rm:>8}{s['median_eQ']:>9.4f}{s['zeta']:>9.4f}{s['covered']:>6}/{s['test']:<3}{s['issued']:>9}{s['failures']:>6}"
              f"{s['next_set_right_free']:>7}/{s['test']:<3}{s['next_set_right_in_radius']:>7}/{s['test']:<3}")
    if head_report:
        h = head_report
        print(f"movement head ({h['forecaster']}), test n={h['test_n']}, moves={h['moves_in_test']}: "
              f"MAE {h['head']['mae']:.3f} (clipped {h['head_clipped_to_Ppcert']['mae']:.3f}; always-0 {h['always_zero']['mae']:.3f}; "
              f"free-set distance {h['free_set_distance']['mae']:.3f})")
    print(f"\nwrote {out}/transitions.csv, summary.json, forecast_*.csv  ({summary['seconds']} s)")
    print("upload forecast_transformer.csv on the website under 'Bring your own forecaster' to compare it there.")


if __name__ == "__main__":
    main()
