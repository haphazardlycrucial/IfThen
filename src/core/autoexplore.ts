import type { World } from './world';

const DIRS4: Array<[number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const DIR_NAMES = ['e', 'w', 's', 'n'] as const;

/**
 * How a target is chosen among everything reachable.
 *  nearest  — fewest steps (classic auto-explore)
 *  biggest  — most unseen ground around it, distance as tie-break
 *  value    — unseen ground per step of travel
 *  momentum — fewest steps, but pay to reverse direction
 *  deep     — furthest first (depth-first sweep)
 *  sight    — most ground actually *seen* per step (simulates FOV from each candidate)
 *  sightFar — most ground actually seen, distance only as a tie-break
 */
export type ExplorePolicy = 'nearest' | 'biggest' | 'value' | 'momentum' | 'deep' | 'sight' | 'sightFar';

/** Only the nearest few candidates get the expensive sight simulation. */
const SIGHT_CANDIDATES = 30;

export interface ExplorePlan {
  /** Steps from the player's tile, in order. Never includes the tile you are standing on. */
  path: Array<{ x: number; y: number }>;
  target: { x: number; y: number };
  gain: number;
}

/** Standing here would show you something you have not seen. */
function reveals(world: World, x: number, y: number): boolean {
  const g = world.grid;
  for (const [dx, dy] of DIRS4) {
    const nx = x + dx;
    const ny = y + dy;
    if (!g.inBounds(nx, ny)) continue;
    if (!g.isExplored(nx, ny)) return true;
  }
  return false;
}

/** Unseen tiles within two of this spot — a cheap stand-in for "how much would this open up". */
function potential(world: World, x: number, y: number): number {
  const g = world.grid;
  let n = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (!g.inBounds(nx, ny)) continue;
      if (!g.isExplored(nx, ny)) n++;
    }
  }
  return n;
}

/** How many tiles this spot would actually reveal, using the same sight rules the game uses. */
function sightGain(world: World, x: number, y: number, radius = 10): number {
  const g = world.grid;
  const r2 = radius * radius;
  let gain = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy > r2) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (!g.inBounds(nx, ny)) continue;
      if (g.isExplored(nx, ny)) continue;
      if (!g.lineOfSight(x, y, nx, ny)) continue;
      gain++;
    }
  }
  return gain;
}

function compareScore(a: number[], b: number[]): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Plan the next walk. Pathing is 4-directional and only over floor you have already seen,
 * so a plan can never enter the dark or take a diagonal gap movement cannot.
 */
export function planExploreAs(world: World, policy: ExplorePolicy = 'nearest'): ExplorePlan | null {
  const g = world.grid;
  const start = world.player;
  const n = g.w * g.h;

  // Ground near an enemy you know about: routed around when a safe way exists. Only one you can
  // see, or one you have seen before, counts — the planner is not allowed to peek into the dark.
  const danger = new Uint8Array(n);
  for (const h of world.hostiles()) {
    const spot = g.isVisible(h.x, h.y) ? { x: h.x, y: h.y } : (h.seenAt ?? null);
    if (!spot) continue;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = spot.x + dx;
        const y = spot.y + dy;
        if (g.inBounds(x, y)) danger[g.idx(x, y)] = 1;
      }
    }
  }

  // Only actors block movement (moveTo checks walls and actorAt, not props), so a brazier
  // on a junction must not be treated as a wall — that stranded whole branches.
  const occupied = new Uint8Array(n);
  for (const e of world.entities) {
    if (e.kind !== 'actor' || !e.alive || e === start) continue;
    if (g.inBounds(e.x, e.y)) occupied[g.idx(e.x, e.y)] = 1;
  }

  // A barred door cannot be worked from this side, so to a route-finder it is a wall.
  const passable = (x: number, y: number): boolean =>
    !g.isWall(x, y) && g.isExplored(x, y) && occupied[g.idx(x, y)] === 0 && !g.isBarredDoor(x, y);

  const search = (avoidDanger: boolean): ExplorePlan | null => {
    const prev = new Int32Array(n).fill(-1);
    const dist = new Int32Array(n).fill(-1);
    const firstDir = new Uint8Array(n);
    const startIdx = g.idx(start.x, start.y);
    dist[startIdx] = 0;

    const queue: number[] = [startIdx];
    const candidates: Array<{ i: number; d: number; near: number }> = [];

    for (let head = 0; head < queue.length; head++) {
      const i = queue[head];
      const x = i % g.w;
      const y = (i / g.w) | 0;

      if (i !== startIdx && reveals(world, x, y)) {
        candidates.push({ i, d: dist[i], near: potential(world, x, y) });
      }

      for (let k = 0; k < DIRS4.length; k++) {
        const [dx, dy] = DIRS4[k];
        const nx = x + dx;
        const ny = y + dy;
        if (!g.inBounds(nx, ny)) continue;
        const j = g.idx(nx, ny);
        if (dist[j] !== -1) continue;
        if (!passable(nx, ny)) continue;
        if (avoidDanger && danger[j]) continue;
        dist[j] = dist[i] + 1;
        prev[j] = i;
        firstDir[j] = i === startIdx ? k : firstDir[i];
        queue.push(j);
      }
    }

    if (candidates.length === 0) return null;

    // The sight policies cannot afford to simulate every candidate, so they score the
    // nearest handful by real reveal instead of guessing from proximity.
    let pool = candidates;
    if (policy === 'sight' || policy === 'sightFar') {
      pool = [...candidates].sort((a, b) => a.d - b.d).slice(0, SIGHT_CANDIDATES);
    }

    let best: { i: number; score: number[]; gain: number } | null = null;
    for (const c of pool) {
      const x = c.i % g.w;
      const y = (c.i / g.w) | 0;
      let score: number[];
      let gain = c.near;
      switch (policy) {
        case 'biggest':
          score = [-c.near, c.d];
          break;
        case 'value':
          score = [-c.near / (c.d + 2), c.d];
          break;
        case 'momentum':
          score = [c.d + (DIR_NAMES[firstDir[c.i]] === start.facing ? 0 : 6), c.d];
          break;
        case 'deep':
          score = [-c.d, -c.near];
          break;
        case 'sight':
          gain = sightGain(world, x, y);
          score = [-gain / (c.d + 2), c.d];
          break;
        case 'sightFar':
          gain = sightGain(world, x, y);
          score = [-gain, c.d];
          break;
        default:
          score = [c.d, -c.near];
      }
      if (!best || compareScore(score, best.score) < 0) best = { i: c.i, score, gain };
    }

    if (!best) return null;
    const path: Array<{ x: number; y: number }> = [];
    for (let step = best.i; step !== startIdx && step !== -1; step = prev[step]) {
      path.push({ x: step % g.w, y: (step / g.w) | 0 });
    }
    path.reverse();
    return { path, target: { x: best.i % g.w, y: (best.i / g.w) | 0 }, gain: best.gain };
  };

  return search(true) ?? search(false);
}

/**
 * Cross-tested against five dungeon archetypes (bench/explore.ts, 10 seeds each): classic
 * rooms, a one-cell maze, cellular caverns, a dead-end hub, and a looped lattice.
 * Plain nearest wins the normalised comparison — 1.00 average ratio, best on 3 of 5 types,
 * never more than 1% behind on the others. Momentum only wins the maze (where raw step
 * counts are largest, which flatters it on an un-normalised average), and value / sight /
 * biggest / depth-first all lose outright. See the bench for the numbers.
 */
export function planExplore(world: World): ExplorePlan | null {
  return planExploreAs(world, 'nearest');
}
