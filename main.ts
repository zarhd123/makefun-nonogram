// Nonogram solver for make.fun (nonogram-solver-01-run-20261202).
//
// One program answers every instance of a set in a single run: it reads
// /input/<id>/puzzle.txt and writes /output/<id>/solution.txt, one line per
// row of '#' (filled) and '.' (empty), inside one 60-second wall budget for
// the whole set. Deterministic: every budget is a fixed amount of work,
// never the wall clock, so two runs write identical bytes.
//
// Method. The solver attacks each puzzle in two stages:
//   1. Divide and concur (Douglas-Rachford): two copies of the grid, one
//      projected onto the row clues and one onto the column clues, are
//      pulled together by a relaxed update whose step decays over the run.
//      Each projection is an exact nearest-placement dynamic program per
//      line. The run starts from the line marginals (the fraction of a
//      line's placements that fill each cell). When the two copies agree,
//      the grid satisfies every clue. When they nearly agree, a finisher
//      fixes the cells they agree on (except in lines either copy leaves
//      invalid) and lets the exact search below close the few cells left.
//   2. Exact search as a fallback: exact line solving propagated to a
//      fixed point, then probing (every unknown cell tried both ways),
//      then depth-first backtracking over the most constrained line.
//   3. A deterministic greedy completion as a last resort, so every
//      instance is always answered in the stated format.
//
// Node 22, standard library only, no network, no clock, no randomness.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEBUG = process.env.MAKEFUN_DEBUG === '1';

// Budgets, all in work (never the clock). A divide-and-concur iteration
// costs about one line solve per line of the puzzle, so it is charged
// width + height work; exact work is counted in line solves. The whole set
// gets TOTAL_COST, shared out by puzzle size with unused work carried
// forward, so the run's cost is bounded no matter how hard a set draws.
const TOTAL_COST = 6_000_000;
const DR_LAM0 = 1.2;
const DR_DECAY = 0.999;
const DR_MAX_ITER_SMALL = 2000;
const DR_MAX_ITER_BIG = 3000;
const BIG_CELLS = 2500;
const FINISHER_ATTEMPTS = 20;
const FINISHER_WORK = 30_000;
const FINISHER_TOTAL_WORK = 300_000;
const EXACT_WORK_SMALL = 400_000;

type Clue = number[];
interface Puzzle {
  width: number;
  height: number;
  rows: Clue[];
  cols: Clue[];
}
type Status = 'solved' | 'stuck' | 'contradiction' | 'budget';

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.trim().split(/\s+/).map(Number);
  const clue = (l: string): Clue => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows: Clue[] = [];
  const cols: Clue[] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]!));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]!));
  return { width, height, rows, cols };
}

function gridText(puz: Puzzle, grid: Int8Array | Uint8Array): string {
  const out: string[] = [];
  for (let y = 0; y < puz.height; y++) {
    let row = '';
    for (let x = 0; x < puz.width; x++) row += grid[y * puz.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Exact line solving
//
// solveLine(line, clue, out, sc) writes into `out` every cell all placements
// of the clue consistent with `line` agree on, and answers false when no
// placement fits. Two dynamic-programming tables: fwd[j][i] says the first
// j blocks fit inside the prefix [0, i), bwd[j][i] says blocks j..k-1 fit
// inside the suffix [i, L). A cell can be empty when some split of the
// blocks leaves it out, and can be filled when some block covers it in a
// feasible placement; the difference array fillMark sweeps the covered
// ranges of every feasible block start.
// ---------------------------------------------------------------------------

interface LineScratch {
  fwd: Uint8Array;
  bwd: Uint8Array;
  ePref: Int32Array;
  fPref: Int32Array;
  fillMark: Int32Array;
}

function makeLineScratch(maxL: number, maxK: number): LineScratch {
  return {
    fwd: new Uint8Array((maxK + 1) * (maxL + 1)),
    bwd: new Uint8Array((maxK + 1) * (maxL + 1)),
    ePref: new Int32Array(maxL + 1),
    fPref: new Int32Array(maxL + 1),
    fillMark: new Int32Array(maxL + 1),
  };
}

function solveLine(line: Int8Array, clue: Clue, out: Int8Array, sc: LineScratch): boolean {
  const L = line.length;
  const k = clue.length;
  const W = L + 1;
  const { fwd, bwd, ePref, fPref, fillMark } = sc;
  for (let i = 0; i < L; i++) {
    ePref[i + 1] = ePref[i] + (line[i] === EMPTY ? 1 : 0);
    fPref[i + 1] = fPref[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => ePref[b] - ePref[a] === 0;
  const noFill = (a: number, b: number): boolean => fPref[b] - fPref[a] === 0;

  // fwd[j * W + i]: blocks 0..j-1 fit in [0, i).
  for (let i = 0; i <= L; i++) fwd[i] = noFill(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 0; i <= L; i++) {
      let ok = 0;
      if (i > 0 && fwd[base + i - 1] === 1 && line[i - 1] !== FILLED) ok = 1;
      if (ok === 0) {
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) {
            if (fwd[s] === 1) ok = 1;
          } else if (s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1) {
            ok = 1;
          }
        }
      }
      fwd[base + i] = ok;
    }
  }
  if (fwd[k * W + L] !== 1) return false;

  // bwd[j * W + i]: blocks j..k-1 fit in [i, L).
  for (let i = 0; i <= L; i++) bwd[k * W + i] = noFill(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W;
    const next = (j + 1) * W;
    for (let i = L; i >= 0; i--) {
      let ok = 0;
      if (i < L && line[i] !== FILLED && bwd[base + i + 1] === 1) ok = 1;
      if (ok === 0) {
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          if (j === k - 1) {
            if (bwd[k * W + e] === 1) ok = 1;
          } else if (e < L && line[e] !== FILLED && bwd[next + e + 1] === 1) {
            ok = 1;
          }
        }
      }
      bwd[base + i] = ok;
    }
  }

  // A cell can be empty when some split of the blocks leaves it out.
  // A cell can be filled when some block covers it in a feasible placement.
  fillMark.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1 ? bwd[k * W + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const canFill = run > 0;
    let canEmpty = false;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] === 1 && bwd[j * W + c + 1] === 1) {
        canEmpty = true;
        break;
      }
    }
    const cur = line[c]!;
    if (cur === FILLED) {
      if (!canFill) return false;
      out[c] = FILLED;
    } else if (cur === EMPTY) {
      if (!canEmpty) return false;
      out[c] = EMPTY;
    } else {
      if (!canFill && !canEmpty) return false;
      out[c] = canFill && !canEmpty ? FILLED : !canFill && canEmpty ? EMPTY : UNKNOWN;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Propagation to a fixed point
// ---------------------------------------------------------------------------

function lineClueOf(cells: Int8Array): Clue {
  const out: Clue = [];
  let n = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) n++;
    else if (n > 0) {
      out.push(n);
      n = 0;
    }
  }
  if (n > 0) out.push(n);
  return out;
}

function verifyGrid(puz: Puzzle, grid: Int8Array | Uint8Array): boolean {
  const same = (a: Clue, b: Clue): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  const line = new Int8Array(Math.max(puz.width, puz.height));
  for (let y = 0; y < puz.height; y++) {
    for (let x = 0; x < puz.width; x++) line[x] = grid[y * puz.width + x]!;
    if (!same(lineClueOf(line.subarray(0, puz.width)), puz.rows[y]!)) return false;
  }
  for (let x = 0; x < puz.width; x++) {
    for (let y = 0; y < puz.height; y++) line[y] = grid[y * puz.width + x]!;
    if (!same(lineClueOf(line.subarray(0, puz.height)), puz.cols[x]!)) return false;
  }
  return true;
}

/** The lines of a binary grid that break their clue: row indices (isRow) or column indices. */
function invalidLines(puz: Puzzle, grid: Uint8Array | Int8Array, isRow: boolean): number[] {
  const { width: W, height: H } = puz;
  const bad: number[] = [];
  const lines = isRow ? puz.rows : puz.cols;
  const n = isRow ? H : W;
  const L = isRow ? W : H;
  for (let li = 0; li < n; li++) {
    const clue = lines[li]!;
    let bi = 0;
    let run = 0;
    let good = true;
    for (let c = 0; c < L; c++) {
      const v = isRow ? grid[li * W + c]! : grid[c * W + li]!;
      if (v === FILLED) run++;
      else if (run > 0) {
        if (bi >= clue.length || clue[bi] !== run) {
          good = false;
          break;
        }
        bi++;
        run = 0;
      }
    }
    if (good && run > 0) {
      if (bi >= clue.length || clue[bi] !== run) good = false;
      else bi++;
    }
    if (good && bi !== clue.length) good = false;
    if (!good) bad.push(li);
  }
  return bad;
}

/**
 * Line-solve every dirty row and column until nothing moves. `rowDirty` /
 * `colDirty` start dirty when omitted; a trial passes only the lines the
 * tried cell touches. Work counts line solves and stops at `budget`.
 */
function propagate(
  puz: Puzzle,
  grid: Int8Array,
  budget: number,
  sc: LineScratch,
  rowDirty?: Uint8Array,
  colDirty?: Uint8Array,
): { status: Status; work: number } {
  const { width: W, height: H } = puz;
  const rd = rowDirty ?? new Uint8Array(H).fill(1);
  const cd = colDirty ?? new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  let work = 0;
  let unknown = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unknown++;

  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rd[y]) continue;
      rd[y] = 0;
      let n = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x]!;
        if (rowBuf[x] === UNKNOWN) n++;
      }
      if (n === 0) continue;
      if (++work > budget) return { status: 'budget', work };
      if (!solveLine(rowBuf, puz.rows[y]!, rowOut, sc)) return { status: 'contradiction', work };
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x]!;
          unknown--;
          cd[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!cd[x]) continue;
      cd[x] = 0;
      let n = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x]!;
        if (colBuf[y] === UNKNOWN) n++;
      }
      if (n === 0) continue;
      if (++work > budget) return { status: 'budget', work };
      if (!solveLine(colBuf, puz.cols[x]!, colOut, sc)) return { status: 'contradiction', work };
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y]!;
          unknown--;
          rd[y] = 1;
          more = true;
        }
      }
    }
  }
  if (unknown === 0) return { status: verifyGrid(puz, grid) ? 'solved' : 'contradiction', work };
  return { status: 'stuck', work };
}

// ---------------------------------------------------------------------------
// Probing: try each unknown cell both ways, keep what both trials agree on.
// ---------------------------------------------------------------------------

function trial(
  puz: Puzzle,
  grid: Int8Array,
  cell: number,
  value: number,
  budget: number,
  sc: LineScratch,
): { grid: Int8Array; status: Status; work: number } {
  const g = grid.slice();
  g[cell] = value;
  const rd = new Uint8Array(puz.height);
  const cd = new Uint8Array(puz.width);
  rd[(cell / puz.width) | 0] = 1;
  cd[cell % puz.width] = 1;
  const r = propagate(puz, g, budget, sc, rd, cd);
  return { grid: g, status: r.status, work: r.work };
}

function probe(puz: Puzzle, grid: Int8Array, budget: number, sc: LineScratch): { status: Status; work: number } {
  let work = 0;
  let r = propagate(puz, grid, budget, sc);
  work += r.work;
  if (r.status !== 'stuck' || work > budget) return { status: r.status, work };
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      const a = trial(puz, grid, cell, FILLED, budget - work, sc);
      work += a.work;
      if (a.status === 'solved') {
        grid.set(a.grid);
        return { status: 'solved', work };
      }
      const b = trial(puz, grid, cell, EMPTY, budget - work, sc);
      work += b.work;
      if (work > budget) return { status: 'stuck', work };
      if (a.status === 'contradiction' && b.status === 'contradiction') {
        return { status: 'contradiction', work };
      }
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return { status: 'solved', work };
      }
      let changed = false;
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i]!;
            changed = true;
          }
        }
        if (changed) {
          r = propagate(puz, grid, budget - work, sc);
          work += r.work;
          if (r.status !== 'stuck') return { status: r.status, work };
          if (work > budget) return { status: 'stuck', work };
        }
      }
      if (changed) moved = true;
    }
  }
  return { status: 'stuck', work };
}

// ---------------------------------------------------------------------------
// Backtracking search over the most constrained line.
// ---------------------------------------------------------------------------

function branchCell(puz: Puzzle, grid: Int8Array): number {
  const { width: W, height: H } = puz;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

interface SearchState {
  work: number;
  budget: number;
  aborted: boolean;
}

function searchNode(
  puz: Puzzle,
  grid: Int8Array,
  st: SearchState,
  sc: LineScratch,
  rowDirty?: Uint8Array,
  colDirty?: Uint8Array,
): Int8Array | null {
  if (st.aborted) return null;
  const r = propagate(puz, grid, st.budget - st.work, sc, rowDirty, colDirty);
  st.work += r.work;
  if (st.work > st.budget) {
    st.aborted = true;
    return null;
  }
  if (r.status === 'contradiction') return null;
  if (r.status === 'solved') return grid;
  const cell = branchCell(puz, grid);
  if (cell < 0) return null;
  for (const v of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[cell] = v;
    // Fresh dirty sets per branch: propagate consumes them.
    const rd = new Uint8Array(puz.height);
    const cd = new Uint8Array(puz.width);
    rd[(cell / puz.width) | 0] = 1;
    cd[cell % puz.width] = 1;
    const found = searchNode(puz, g, st, sc, rd, cd);
    if (found !== null) return found;
    if (st.aborted) return null;
  }
  return null;
}

function search(
  puz: Puzzle,
  grid: Int8Array,
  budget: number,
  sc: LineScratch,
  rootDirtyAll: boolean,
): { grid: Int8Array | null; work: number } {
  const st: SearchState = { work: 0, budget, aborted: false };
  // A grid that arrives at a propagation fixed point (from probing) settles
  // with nothing dirty; a start grid built by the finisher needs every
  // line solved once, so it settles with everything dirty.
  const rd = rootDirtyAll ? new Uint8Array(puz.height).fill(1) : new Uint8Array(puz.height);
  const cd = rootDirtyAll ? new Uint8Array(puz.width).fill(1) : new Uint8Array(puz.width);
  const found = searchNode(puz, grid, st, sc, rd, cd);
  return { grid: found, work: st.work };
}

// ---------------------------------------------------------------------------
// Fallback: complete each row greedily to its clue (leftmost placement that
// fits the known cells), anything left over stays empty. Always valid format.
// ---------------------------------------------------------------------------

function fallbackComplete(puz: Puzzle, grid: Int8Array): Int8Array {
  const g = grid.slice();
  const { width: W, height: H } = puz;
  for (let y = 0; y < H; y++) {
    const clue = puz.rows[y]!;
    let pos = 0;
    let ok = true;
    for (let j = 0; j < clue.length; j++) {
      const len = clue[j]!;
      // Earliest start at or after pos that fits: no known EMPTY inside,
      // and no known FILLED just before the block (except at the edge).
      let s = -1;
      for (let cand = pos; cand + len <= W; cand++) {
        if (cand > 0 && g[y * W + cand - 1] === FILLED) continue;
        let fits = true;
        for (let c = cand; c < cand + len; c++) {
          if (g[y * W + c] === EMPTY) {
            fits = false;
            break;
          }
        }
        if (fits) {
          s = cand;
          break;
        }
      }
      if (s < 0) {
        ok = false;
        break;
      }
      for (let c = s; c < s + len; c++) g[y * W + c] = FILLED;
      pos = s + len + 1;
    }
    if (!ok) {
      // Row cannot be completed to its clue: leave its unknowns empty.
      for (let x = 0; x < W; x++) if (g[y * W + x] === UNKNOWN) g[y * W + x] = EMPTY;
    }
  }
  for (let i = 0; i < g.length; i++) if (g[i] === UNKNOWN) g[i] = EMPTY;
  return g;
}

// ---------------------------------------------------------------------------
// Line marginals: the fraction of a line's feasible placements that fill
// each cell. Counting forward/backward tables, capped so the ratio stays
// meaningful when the count overflows.
// ---------------------------------------------------------------------------

function lineMarginals(clue: Clue, L: number): Float64Array {
  const CAP = 1e12;
  const k = clue.length;
  const W = L + 1;
  const fc = new Float64Array((k + 1) * W);
  const bc = new Float64Array((k + 1) * W);
  for (let i = 0; i <= L; i++) fc[i] = 1;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W;
    const prev = (j - 1) * W;
    fc[base] = 0;
    for (let i = 1; i <= L; i++) {
      let v = fc[base + i - 1]; // cell i-1 empty
      const s = i - len;
      if (s >= 0) {
        if (j === 1) v += fc[s];
        else if (s >= 1) v += fc[prev + s - 1];
      }
      fc[base + i] = Math.min(CAP, v);
    }
  }
  const total = fc[k * W + L]!;
  for (let i = 0; i <= L; i++) bc[k * W + i] = 1;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W;
    const next = (j + 1) * W;
    bc[base + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let v = bc[base + i + 1]; // cell i empty
      const e = i + len;
      if (e <= L) {
        if (j === k - 1) v += bc[k * W + e]!;
        else if (e < L) v += bc[next + e + 1]!;
      }
      bc[base + i] = Math.min(CAP, v);
    }
  }
  const out = new Float64Array(L);
  if (total <= 0) {
    out.fill(0.5);
    return out;
  }
  const fill = new Float64Array(L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let s = 0; s + len <= L; s++) {
      const left = j === 0 ? 1 : s >= 1 ? fc[j * W + s - 1]! : 0;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? 1 : e < L ? bc[(j + 1) * W + e + 1]! : 0;
      if (!right) continue;
      const w = Math.min(CAP, left * right);
      fill[s] += w;
      fill[e] -= w;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fill[c];
    out[c] = Math.min(1, Math.max(0, run / total));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Nearest-placement projection: the valid placement of one line closest to
// the real values x (squared distance, which is linear in the placed cells:
// filling cell c costs 1 - 2*x[c], emptying it costs 0). A dynamic program
// over the blocks with prefix sums for block costs; the choice table walks
// the cheapest placement back out.
// ---------------------------------------------------------------------------

interface ProjScratch {
  dp: Float64Array;
  ch: Int8Array;
  pref: Float64Array;
}

function makeProjScratch(maxL: number, maxK: number): ProjScratch {
  return {
    dp: new Float64Array((maxK + 1) * (maxL + 1)),
    ch: new Int8Array((maxK + 1) * (maxL + 1)),
    pref: new Float64Array(maxL + 1),
  };
}

function projectLine(x: Float64Array, clue: Clue, out: Uint8Array, sc: ProjScratch): void {
  const L = x.length;
  const k = clue.length;
  const W = L + 1;
  const { dp, ch, pref } = sc;
  pref[0] = 0;
  for (let i = 0; i < L; i++) pref[i + 1] = pref[i]! + (1 - 2 * x[i]!);
  for (let i = 0; i <= L; i++) {
    dp[i] = 0;
    ch[i] = 0;
  }
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W;
    const prev = (j - 1) * W;
    dp[base] = Infinity;
    ch[base] = 0;
    for (let i = 1; i <= L; i++) {
      let best = dp[base + i - 1]!; // cell i-1 empty
      let c = 0;
      const s = i - len;
      if (s >= 0) {
        let v: number;
        if (j === 1) v = pref[i]! - pref[s]!;
        else if (s >= 1) v = dp[prev + s - 1]! + (pref[i]! - pref[s]!);
        else v = Infinity;
        if (v < best) {
          best = v;
          c = 1;
        }
      }
      dp[base + i] = best;
      ch[base + i] = c;
    }
  }
  // Walk the cheapest placement back out from (k, L). A clue that cannot
  // fit has no placement; real puzzle clues always fit, but never hang.
  out.fill(0);
  if (!Number.isFinite(dp[k * W + L]!)) return;
  let j = k;
  let i = L;
  while (j > 0) {
    if (ch[j * W + i] === 1) {
      const len = clue[j - 1]!;
      for (let c = i - len; c < i; c++) out[c] = 1;
      i -= len + 1;
      j--;
    } else {
      i--;
    }
  }
}

// ---------------------------------------------------------------------------
// Divide and concur: two copies of the grid, one projected onto the rows
// and one onto the columns, pulled together by a relaxed update with a
// decaying step. When the copies agree the grid satisfies every clue.
// The finisher fixes the cells the copies agree on, except in lines either
// copy leaves invalid, and lets exact search close what is left.
// ---------------------------------------------------------------------------

interface DnCResult {
  grid: Int8Array | null;
  status: Status;
  cost: number;
  iters: number;
}

function solveDnC(puz: Puzzle, budget: number): DnCResult {
  const { width: W, height: H } = puz;
  const cells = W * H;
  const big = cells > BIG_CELLS;
  const maxIter = big ? DR_MAX_ITER_BIG : DR_MAX_ITER_SMALL;
  const sc = makeProjScratch(Math.max(W, H) + 2, 90);
  const lineSc = makeLineScratch(Math.max(W, H) + 2, 80);
  const x = new Float64Array(cells);
  const p = new Uint8Array(cells);
  const q = new Uint8Array(cells);
  const refl = new Float64Array(cells);
  const rowX = new Float64Array(W);
  const colX = new Float64Array(H);
  const rowOut = new Uint8Array(W);
  const colOut = new Uint8Array(H);
  const rowMarg = puz.rows.map((c) => lineMarginals(c, W));
  const colMarg = puz.cols.map((c) => lineMarginals(c, H));
  for (let y = 0; y < H; y++) {
    for (let xx = 0; xx < W; xx++) x[y * W + xx] = (rowMarg[y]![xx]! + colMarg[xx]![y]!) / 2;
  }
  let cost = 0;
  let bestHam = Infinity;
  let finisherTries = 0;
  let finisherWork = 0;
  // The row-valid copy closest to satisfying the columns, kept as the
  // best-effort answer when the run does not solve the puzzle.
  let bestP: Uint8Array | null = null;
  let bestPBad = Infinity;

  const tryFinisher = (pg: Uint8Array, qg: Uint8Array): Int8Array | null => {
    const remaining = budget - cost;
    if (remaining <= 0) return null;
    const badCols = invalidLines(puz, pg, false);
    const badRows = invalidLines(puz, qg, true);
    const inBadCol = new Uint8Array(W);
    const inBadRow = new Uint8Array(H);
    for (const c of badCols) inBadCol[c] = 1;
    for (const y of badRows) inBadRow[y] = 1;
    const start = new Int8Array(cells);
    for (let y = 0; y < H; y++) {
      for (let xx = 0; xx < W; xx++) {
        const i = y * W + xx;
        if (pg[i] === qg[i] && !inBadCol[xx] && !inBadRow[y]) start[i] = pg[i] === 1 ? FILLED : EMPTY;
        else start[i] = UNKNOWN;
      }
    }
    const sr = search(puz, start, Math.min(FINISHER_WORK, remaining), lineSc, true);
    cost += sr.work;
    finisherWork += sr.work;
    if (DEBUG) {
      // eslint-disable-next-line no-console
      console.error(`  finisher: ${sr.grid !== null ? 'SOLVED' : 'fail'} work=${sr.work}`);
    }
    return sr.grid;
  };

  for (let it = 0; it < maxIter; it++) {
    if (cost > budget) return { grid: null, status: 'budget', cost, iters: it };
    for (let y = 0; y < H; y++) {
      for (let xx = 0; xx < W; xx++) rowX[xx] = x[y * W + xx]!;
      projectLine(rowX, puz.rows[y]!, rowOut, sc);
      for (let xx = 0; xx < W; xx++) p[y * W + xx] = rowOut[xx]!;
    }
    cost += W + H;
    const pBad = invalidLines(puz, p, false).length;
    if (pBad < bestPBad) {
      bestPBad = pBad;
      bestP = p.slice();
    }
    if (pBad === 0) {
      return { grid: Int8Array.from(p), status: 'solved', cost, iters: it };
    }
    for (let i = 0; i < cells; i++) refl[i] = 2 * p[i]! - x[i]!;
    for (let xx = 0; xx < W; xx++) {
      for (let y = 0; y < H; y++) colX[y] = refl[y * W + xx]!;
      projectLine(colX, puz.cols[xx]!, colOut, sc);
      for (let y = 0; y < H; y++) q[y * W + xx] = colOut[y]!;
    }
    cost += W + H;
    if (invalidLines(puz, q, true).length === 0) {
      return { grid: Int8Array.from(q), status: 'solved', cost, iters: it };
    }
    let ham = 0;
    for (let i = 0; i < cells; i++) if (p[i] !== q[i]) ham++;
    if (ham === 0) return { grid: Int8Array.from(p), status: 'solved', cost, iters: it };
    // Finisher while the copies are close: every iteration once the copies
    // are close enough, because the window where the finisher works can be
    // a single iteration. Bounded by attempts and total work.
    if (
      ham <= 40 &&
      finisherTries < FINISHER_ATTEMPTS &&
      finisherWork < FINISHER_TOTAL_WORK &&
      cost <= budget
    ) {
      bestHam = ham;
      finisherTries++;
      if (DEBUG) {
        // eslint-disable-next-line no-console
        console.error(`  it=${it} ham=${ham} finisher try ${finisherTries}`);
      }
      const finished = tryFinisher(p, q);
      if (finished !== null) return { grid: finished, status: 'solved', cost, iters: it };
    }
    if (ham < bestHam) bestHam = ham;
    const lam = DR_LAM0 * Math.pow(DR_DECAY, it);
    for (let i = 0; i < cells; i++) x[i] += lam * (q[i]! - p[i]!);
  }
  // One last finisher attempt when the run ended close.
  if (
    bestHam <= 40 &&
    finisherTries < FINISHER_ATTEMPTS &&
    finisherWork < FINISHER_TOTAL_WORK &&
    cost <= budget
  ) {
    const finished = tryFinisher(p, q);
    if (finished !== null) return { grid: finished, status: 'solved', cost, iters: maxIter };
  }
  // Best effort: the row-valid copy that came closest on the columns.
  if (bestP !== null) {
    const g = new Int8Array(cells);
    for (let i = 0; i < cells; i++) g[i] = bestP[i] === 1 ? FILLED : EMPTY;
    return { grid: g, status: 'stuck', cost, iters: maxIter };
  }
  return { grid: null, status: 'stuck', cost, iters: maxIter };
}

// ---------------------------------------------------------------------------
// One puzzle: divide and concur first, exact search as a fallback for the
// smaller puzzles, greedy completion as the last resort.
// ---------------------------------------------------------------------------

function solvePuzzle(puz: Puzzle, cap: number): { grid: Int8Array; status: Status; cost: number } {
  const cells = puz.width * puz.height;
  const lineSc = makeLineScratch(Math.max(puz.width, puz.height) + 2, 80);
  const dr = solveDnC(puz, cap);
  let cost = dr.cost;
  if (dr.status === 'solved' && dr.grid !== null) return { grid: dr.grid, status: 'solved', cost };
  // Exact fallback, only where it has a chance: the smaller puzzles.
  if (cells <= BIG_CELLS && cost < cap) {
    const grid = new Int8Array(cells);
    const pr = probe(puz, grid, Math.min(EXACT_WORK_SMALL, cap - cost), lineSc);
    cost += pr.work;
    if (pr.status === 'solved') return { grid, status: 'solved', cost };
    if (pr.status !== 'contradiction' && cost < cap) {
      const sr = search(puz, grid, cap - cost, lineSc, false);
      cost += sr.work;
      if (sr.grid !== null) return { grid: sr.grid, status: 'solved', cost };
    }
    return { grid: fallbackComplete(puz, grid), status: 'stuck', cost };
  }
  // Best effort: the divide-and-concur copy that came closest, or a fresh
  // greedy completion when there is none.
  if (dr.grid !== null) return { grid: dr.grid, status: 'stuck', cost };
  return { grid: fallbackComplete(puz, new Int8Array(cells)), status: 'stuck', cost };
}

// ---------------------------------------------------------------------------
// The set.
// ---------------------------------------------------------------------------

function main(): void {
  const ids = readdirSync(I).sort();
  const puzzles: { id: string; puz: Puzzle }[] = [];
  let totalCells = 0;
  for (const id of ids) {
    const puz = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    puzzles.push({ id, puz });
    totalCells += puz.width * puz.height;
  }
  let carried = 0;
  for (const { id, puz } of puzzles) {
    const cells = puz.width * puz.height;
    const share = Math.floor((TOTAL_COST * cells) / totalCells);
    const cap = share + carried;
    const { grid, status, cost } = solvePuzzle(puz, cap);
    carried = Math.max(0, cap - cost);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(puz, grid));
    if (DEBUG) {
      // eslint-disable-next-line no-console
      console.error(`${id} ${puz.width}x${puz.height} ${status} cost=${cost} cap=${cap}`);
    }
  }
}

main();
