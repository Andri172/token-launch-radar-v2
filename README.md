# token-launch-radar-v2

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Andri172/token-launch-radar-v2/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Andri172/token-launch-radar-v2/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Pre-token protocols ranked by risk-adjusted implied value, with the
held-out error of every model printed next to the numbers it produces.

## What it does

Of the 758 protocols in the frozen snapshot (as of 2026-11-14):

- **416** already record a token — shown in an "already live" strip, never ranked;
- **133** are wrapped / staked / bridge / CEX products and **11** are
  versioned relistings — set aside as copies of tokens that already trade;
- **198** record no token and form the board, including all 40 watchlist
  protocols, with no $50M floor.

For each ranked protocol:

```
implied = value_if_launched × peer_token_odds
```

- **Value if launched** — Huber-robust regression
  `log(mcap) = 8.6155 + 0.4241 × log(TVL) + category offset`,
  trained on the 92 peer protocols that record a token with positive
  market cap. Category offsets are shrunk by `n/(n+8)` and need ≥3
  training rows. A variant adding age, an age-missing flag and chain
  count was tested against this base model on two held-out tests and
  **rejected** under a strict selection rule (see the 2×2 table
  below): added terms are kept only if they improve **both** tests.
  The 10–90% residual band is shown per row.
- **Peer token odds** — L2 logistic regression (damped Newton/IRLS, fit
  to convergence) on all 442 peer protocols (244 with a token) from
  size, age, clipped 7d growth, chain count, the smoothed category
  token rate `(tokens+2)/(protocols+4)`, and missing-value flags for
  age and growth. The L2 strength λ = 0.005 was chosen by held-out
  5-fold CV Brier over the grid 0.002 / 0.005 / 0.02 / 0.08 (Brier
  0.1869 / 0.1868 / 0.1955 / 0.2161); the full grid is printed in the
  dashboard methodology. It is a peer-record proxy, not a promise that
  a token or airdrop exists.
- **Rank range** — 200 seeded bootstrap refits of the value model with
  odds jittered at the cross-validation Brier scale.
- **Farm plan + verdict** — 6 concrete steps per protocol, costed
  (capital tier by TVL, cheapest listed chain's gas, 2.5 h at $12/h)
  against a pro-rata share of implied value: FARM / MARGINAL / WAIT.

## Held-out evidence (computed at runtime, shown on the dashboard)

Value-variant selection — median multiplicative error (lower is
better), both variants on both held-out tests. **Rule: the added
age / age-missing / chain terms are kept only if they improve both
tests; winning one and losing the other is not enough.** The selection
is computed programmatically at runtime from these four numbers, not
hardcoded.

| Value variant | 5-fold CV | Walk-forward (older → newer) | 80% band coverage (CV) |
| --- | ---: | ---: | ---: |
| **Base: TVL + category offsets — used** | **×3.611** | **×2.439** | **77%** |
| + age / age-missing / chain terms | ×3.171 | ×3.409 | 74% |

**Verdict:** The added age/age-missing/chain terms improved CV
(×3.171 vs ×3.611) but worsened walk-forward (×3.409 vs ×2.439), so
under the both-tests rule they are rejected and the base model stands.

| Check | Result |
| --- | --- |
| Value model used (base), 5-fold CV median multiplicative error | **×3.611** |
| Naive median mcap/TVL baseline, same folds | ×4.677 |
| Value model used (base), walk-forward | **×2.439** |
| 80% band coverage on held-out folds (base) | 77% (target 80%) |
| Token-odds AUC, 5-fold CV (λ = 0.005 by CV Brier) | 0.787 |
| Token-odds Brier vs base-rate Brier | 0.1868 vs 0.2473 |

In cross-validation the category token rate is recomputed from the
training fold only, so the odds figures carry no leakage; the reported
Brier is the same CV used to pick λ (not a nested CV), so read it as a
hair optimistic. The stricter both-tests rule costs some CV accuracy
(×3.611 instead of ×3.171) in exchange for the model that also held up
when trained on the past and judged on the newer half — all four
numbers and the verdict stay on the dashboard. Folds come
from a slug hash and the bootstrap from a fixed seed: same snapshot in,
byte-identical board out.

## Run

Node 22+, standard library only, no network.

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
# then open out/dashboard/index.html
```

In the grader container it reads `/input/snapshot.json` and writes
`/output/{board.json,data.js,dashboard/,screenshots/,dossier.json}`,
with the dossier written last via `vendor/makefun-board.ts`.

Dashboard views are linkable by hash: `#cat=RWA&verdict=FARM` for a
filtered board, `#slug=veda` for a protocol detail. Filters cover
search, category, chain, verdict, minimum TVL and watchlist-only;
columns sort; up to 3 rows compare side by side; CSV/JSON export is
client-side.

## Limits

One frozen snapshot; TVL can be mercenary or double-counted across
curators; launched peers' market caps are survivors, not a random
sample; odds measure peer records, not intent. "Records no token"
describes the snapshot record, not proof about the protocol. Implied
value is scenario arithmetic for ranking, not financial advice.

## License

MIT — see `LICENSE`. `vendor/makefun-board.ts` is the make.fun kit's
vendored dossier library, copied byte-for-byte as the gate requires.

---

<sub>Entered on [make.fun](https://make.fun/?ref=tv86zvxh&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
