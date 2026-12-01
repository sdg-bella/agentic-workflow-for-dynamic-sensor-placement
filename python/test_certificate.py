"""Reference checks for certify_forecast.py (run: python test_certificate.py).

1. Projector distance equals the brute-force spectral norm ||Q_a - Q_b||_2.
2. The distance margin equals its definition, computed naively.
3. The certificate never fails on random perturbations: whenever the
   theorem's hypotheses hold, every maximizer of F_{t+1} lies within P_cert.
4. Edge cases: r = 0, empty sets in the margin (M = +inf), singular
   compressions (F = -inf), exact ties between maximizers.
"""
import itertools
import math

import numpy as np

import certify_forecast as cf


def rand_basis(rng, n, K):
    return np.linalg.qr(rng.normal(size=(n, K)))[0]


def perturb(rng, V, eps):
    n, K = V.shape
    return np.linalg.qr(V + eps * rng.normal(size=(n, K)))[0]


def path_graph(n):
    adj = [[(j, 1.0) for j in (i - 1, i + 1) if 0 <= j < n] for i in range(n)]
    return cf.all_pairs(adj, n, False)


def main():
    rng = np.random.default_rng(2026)
    # 1. projector distance
    worst = 0.0
    for _ in range(500):
        n, K = rng.integers(4, 15), None
        K = int(rng.integers(1, n))
        A, B = rand_basis(rng, n, K), rand_basis(rng, n, K)
        brute = np.abs(np.linalg.eigvalsh(A @ A.T - B @ B.T)).max()
        worst = max(worst, abs(cf.proj_dist(A[None], B[None])[0] - brute))
    print(f"1. projector distance vs brute force, 500 cases: max |diff| = {worst:.2e}")
    assert worst < 1e-10

    # 2. margin vs definition
    worst = 0.0
    for _ in range(200):
        n, m = int(rng.integers(5, 11)), int(rng.integers(1, 4))
        K = int(rng.integers(m, n))
        D = path_graph(n)
        LS = cf.Landscape(n, m, D)
        V = rand_basis(rng, n, K)
        F = LS.objective(V[None])[0]
        L = LS.at(F, V)
        for j, P in enumerate(L["radii"]):
            far = [F[s] for s in range(len(F)) if L["dm"][s] > P]
            naive = F[L["ref"]] - max(far) if far else math.inf
            got = L["margin"][j]
            if math.isinf(naive):
                assert math.isinf(got)
            else:
                worst = max(worst, abs(naive - got))
    print(f"2. distance margin vs definition, 200 landscapes: max |diff| = {worst:.2e}")
    assert worst < 1e-12

    # 3. theorem on random perturbations
    tried = eligible = nontrivial = moved = violations = 0
    for _ in range(3000):
        n, m = int(rng.integers(6, 13)), int(rng.integers(1, 4))
        K = int(rng.integers(m, min(n, m + 4)))
        D = path_graph(n)
        LS = cf.Landscape(n, m, D)
        V0 = rand_basis(rng, n, K)
        V1 = perturb(rng, V0, 10 ** rng.uniform(-4, -1))
        F0, F1 = LS.objective(np.stack([V0, V1]))
        L = LS.at(F0, V0)
        r = cf.proj_dist(V0[None], V1[None])[0]
        c = cf.certificate(L, r, m)
        tried += 1
        if not c["eligible"]:
            continue
        eligible += 1
        nontrivial += c["nontrivial"]
        mx, _ = cf.maximizers(F1)
        Pact = L["dm"][mx].max()
        moved += Pact > 0
        violations += Pact > c["Pcert"] + 1e-9
    print(f"3. theorem on random perturbations: {tried} cases, {eligible} eligible, {nontrivial} nontrivial, {moved} moved, {violations} violations")
    assert violations == 0

    # 4. edge cases
    n, m, K = 8, 2, 3
    D = path_graph(n)
    LS = cf.Landscape(n, m, D)
    V = rand_basis(rng, n, K)
    F = LS.objective(V[None])[0]
    L = LS.at(F, V)
    c0 = cf.certificate(L, 0.0, m)
    assert c0["eligible"] and c0["B"] == 0.0, "r = 0 must be eligible with B = 0"
    assert math.isinf(L["margin"][-1]), "margin beyond the largest radius is +inf (empty set)"
    Vs = np.zeros((n, K)); Vs[0, 0] = Vs[1, 1] = Vs[2, 2] = 1.0  # supports on 3 nodes: most compressions singular
    Fs = LS.objective(Vs[None])[0]
    assert np.isneginf(Fs).sum() > 0 and np.isfinite(Fs).sum() == 3, "singular compressions give -inf"
    Vt = np.zeros((n, 2)); Vt[0, 0] = Vt[n - 1, 0] = Vt[1, 1] = Vt[n - 2, 1] = 2 ** -0.5  # mirror symmetry -> tied maximizers
    LS2 = cf.Landscape(n, 2, D)
    Ft = LS2.objective(Vt[None])[0]
    mx, _ = cf.maximizers(Ft)
    assert len(mx) >= 2, "mirror-symmetric subspace has tied maximizers"
    print(f"4. edge cases: r = 0 eligible with B = 0; empty-set margin = +inf; {int(np.isneginf(Fs).sum())} singular compressions -> -inf; {len(mx)} tied maximizers kept")
    print("all checks passed")


if __name__ == "__main__":
    main()
