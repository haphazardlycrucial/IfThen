import { World } from '../src/core/world';
import { planExploreAs, type ExplorePolicy } from '../src/core/autoexplore';
import { dirFromDelta } from '../src/core/types';

const POLICIES: ExplorePolicy[] = ['nearest', 'momentum', 'value', 'sight'];
const SEEDS = [7, 21, 44, 99, 123, 500, 777, 2024];

function countFloor(w: World): number {
  const g = w.grid;
  let n = 0;
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) if (!g.isWall(x, y)) n++;
  return n;
}

function countSeenFloor(w: World): number {
  const g = w.grid;
  let n = 0;
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) if (!g.isWall(x, y) && g.isExplored(x, y)) n++;
  return n;
}

interface Result {
  steps: number;
  plans: number;
  floor: number;
  seen: number;
}

function run(seed: number, policy: ExplorePolicy): Result {
  const w = new World(seed);
  const floor = countFloor(w);
  let steps = 0;
  let plans = 0;

  for (let guard = 0; guard < 600; guard++) {
    const plan = planExploreAs(w, policy);
    if (!plan || plan.path.length === 0) break;
    plans++;
    let progressed = false;
    for (const step of plan.path) {
      const dir = dirFromDelta(step.x - w.player.x, step.y - w.player.y);
      if (!dir || !w.move(w.player, dir)) break;
      w.turn++;
      w.advance();
      steps++;
      progressed = true;
    }
    if (!progressed) break;
  }

  return { steps, plans, floor, seen: countSeenFloor(w) };
}

const rows: Array<{ policy: ExplorePolicy; perSeed: number[]; mean: number; coverage: number; plans: number }> = [];

for (const policy of POLICIES) {
  const perSeed: number[] = [];
  let coverage = 0;
  let plans = 0;
  for (const seed of SEEDS) {
    const r = run(seed, policy);
    perSeed.push(r.steps);
    coverage += r.seen / r.floor;
    plans += r.plans;
  }
  rows.push({
    policy,
    perSeed,
    mean: Math.round(perSeed.reduce((a, b) => a + b, 0) / perSeed.length),
    coverage: coverage / SEEDS.length,
    plans: Math.round(plans / SEEDS.length),
  });
}

const best = rows.reduce((a, b) => (b.mean < a.mean ? b : a));

console.log(`dungeon ${128}x${80} · ${SEEDS.length} seeds · steps to fully explore\n`);
const header = ['policy'.padEnd(10), ...SEEDS.map((s) => `seed ${s}`.padStart(9)), 'mean'.padStart(9), 'plans'.padStart(7), 'cover'.padStart(7)];
console.log(header.join(' '));
for (const r of rows) {
  console.log(
    [
      r.policy.padEnd(10),
      ...r.perSeed.map((s) => String(s).padStart(9)),
      String(r.mean).padStart(9),
      String(r.plans).padStart(7),
      `${(r.coverage * 100).toFixed(1)}%`.padStart(7),
    ].join(' '),
  );
}
console.log(`\nbest: ${best.policy} (${best.mean} steps mean)`);
