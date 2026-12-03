# makefun-nonogram

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/zarhd123/makefun-nonogram/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/zarhd123/makefun-nonogram/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver in TypeScript, standard library only, for the make.fun bounty "Build the best nonogram solver, 2 December 2026" (nonogram-solver-01-run-20261202).

`main.ts` (Node 22, run as `node main.ts`) reads every instance of a set from `/input/<id>/puzzle.txt` and writes `/output/<id>/solution.txt` — one line per row, `#` filled / `.` empty — inside one 60-second wall budget for the whole set of 10 puzzles. It is deterministic: the search is bounded by a fixed amount of work, never by the wall clock, so two runs write identical bytes.

## How it solves

1. **Exact line solving** — each row and column solved by dynamic programming over its block placements; every cell all placements agree on is fixed. Propagated to a fixed point over the whole grid.
2. **Probing** — each unknown cell is tried both ways with propagation; a value that contradicts is ruled out, and cells both trials agree on are fixed. Repeated to a fixed point.
3. **Backtracking search** — depth-first search over the most constrained line, with propagation at every node, under a fixed work budget split across the set by puzzle size.
4. **Fallback** — if the work budget runs out, the best-effort grid (propagated cells plus a deterministic greedy completion) is still written in the stated format, so every instance is always answered.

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
