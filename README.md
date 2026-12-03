# makefun-nonogram

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/zarhd123/makefun-nonogram/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/zarhd123/makefun-nonogram/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver in TypeScript, standard library only, for the make.fun bounty "Build the best nonogram solver, 2 December 2026" (nonogram-solver-01-run-20261202).

`main.ts` (Node 22, run as `node main.ts`) reads every instance of a set from `/input/<id>/puzzle.txt` and writes `/output/<id>/solution.txt` — one line per row, `#` filled / `.` empty — inside one 60-second wall budget for the whole set of 10 puzzles. It is deterministic: every budget is a fixed amount of work, never the wall clock, so two runs write identical bytes.

## How it solves

1. **Divide and concur (Douglas–Rachford)** — two copies of the grid, one projected onto the row clues and one onto the column clues, are pulled together by a relaxed update whose step decays over the run. Each projection is an exact nearest-placement dynamic program per line, and the run starts from the line marginals (the fraction of a line's placements that fill each cell). When the two copies agree, the grid satisfies every clue. When they nearly agree, a finisher fixes the cells they agree on (except in lines either copy leaves invalid) and lets exact search close the few cells left.
2. **Exact line solving** — each row and column solved by dynamic programming over its block placements; every cell all placements agree on is fixed. Propagated to a fixed point over the whole grid.
3. **Probing** — each unknown cell is tried both ways with propagation; a value that contradicts is ruled out, and cells both trials agree on are fixed. Repeated to a fixed point.
4. **Backtracking search** — depth-first search over the most constrained line, with propagation at every node, under a fixed work budget.
5. **Fallback** — if the work budget runs out, the best-effort grid (the divide-and-concur copy closest on the columns, or a deterministic greedy completion) is still written in the stated format, so every instance is always answered.

## Results (practice set, kit scorer)

| instance | size | result |
|---|---|---|
| i001–i006 | 22×17 – 49×40 | solved |
| i007 | 61×66 | solved |
| i008 | 60×67 | solved |
| i009 | 65×69 | not solved |
| i010 | 65×68 | not solved |

Practice score **800,000** (8 of 10), wall **~20 s** of the 60 s budget. The house baseline (line-guess) scores 200,000 on the same set.

## Verify locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=../kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Score with the kit's scorer (`program/scorer/`), or run the kit's local grader:

```sh
node ../kit/cli/makefun.mjs grade-local --kit ../kit --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref={referral_code}&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
