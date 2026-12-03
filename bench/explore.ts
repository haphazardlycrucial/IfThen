import { World, DUNGEON_STYLES, type DungeonStyle } from '../src/core/world';
import { planExploreAs, type ExplorePolicy } from '../src/core/autoexplore';
import { dirFromDelta } from '../src/core/types';

const POLICIES: ExplorePolicy[] = (process.env.POLICIES ?? 'nearest,momentum,value,sight,biggest,deep').split(',') as ExplorePolicy[];
const SEEDS: number[] = (process.env.SEEDS ?? '7,21,44,123,500')
  .split(',')
  .map((s) => Number(s))
  .filter((n) => Number.isFinite(n));
const STEP_CAP = 20000;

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
  coverage: number;
  capped: boolean;
}

function run(seed: number, style: DungeonStyle, policy: ExplorePolicy): Result {
  const w = new World(seed, style);
  const floor = countFloor(w);
  let steps = 0;
  let capped = false;

  for (let guard = 0; guard < 2000; guard++) {
    const plan = planExploreAs(w, policy);
    if (!plan || plan.path.length === 0) break;

    let progressed = false;
    for (const step of plan.path) {
      if (steps >= STEP_CAP) {
        capped = true;
        break;
      }
      const dir = dirFromDelta(step.x - w.player.x, step.y - w.player.y);
      if (!dir || !w.move(w.player, dir)) break;
      w.turn++;
      w.advance();
      steps++;
      progressed = true;
    }
    if (capped || !progressed) break;
  }

  return { steps, coverage: countSeenFloor(w) / floor, capped };
}

const stepsByStyle: Record<string, Record<string, number>> = {};
const coverageByStyle: Record<string, Record<string, number>> = {};
const cappedByStyle: Record<string, Record<string, boolean>> = {};

for (const style of DUNGEON_STYLES) {
  stepsByStyle[style] = {};
  coverageByStyle[style] = {};
  cappedByStyle[style] = {};
  for (const policy of POLICIES) {
    const runs = SEEDS.map((seed) => run(seed, style, policy));
    const mean = runs.reduce((a, b) => a + b.steps, 0) / runs.length;
    const cover = runs.reduce((a, b) => a + b.coverage, 0) / runs.length;
    stepsByStyle[style][policy] = Math.round(mean);
    coverageByStyle[style][policy] = cover;
    cappedByStyle[style][policy] = runs.some((r) => r.capped);
  }
}

// A policy that cannot finish a dungeon is not comparable on steps, so it is excluded.
const eligible = POLICIES.filter((p) => DUNGEON_STYLES.every((s) => !cappedByStyle[s][p] && coverageByStyle[s][p] > 0.995));

const bestPerStyle: Record<string, number> = {};
for (const style of DUNGEON_STYLES) {
  bestPerStyle[style] = Math.min(...eligible.map((p) => stepsByStyle[style][p]));
}

const ranked = eligible.map((policy) => {
  const ratios = DUNGEON_STYLES.map((s) => stepsByStyle[s][policy] / bestPerStyle[s]);
  return {
    policy,
    meanRatio: ratios.reduce((a, b) => a + b, 0) / ratios.length,
    meanSteps: DUNGEON_STYLES.reduce((a, s) => a + stepsByStyle[s][policy], 0) / DUNGEON_STYLES.length,
  };
}).sort((a, b) => a.meanRatio - b.meanRatio);

const pad = (s: string | number, n: number): string => String(s).padStart(n);

console.log(`steps to fully explore · ${SEEDS.length} seeds per cell · 128x80\n`);

console.log('mean steps per dungeon type');
console.log(['policy'.padEnd(10), ...DUNGEON_STYLES.map((s) => s.padStart(9)), 'mean'.padStart(9)].join(' '));
for (const policy of POLICIES) {
  console.log(
    [
      policy.padEnd(10),
      ...DUNGEON_STYLES.map((s) => pad(stepsByStyle[s][policy], 9)),
      pad(Math.round(DUNGEON_STYLES.reduce((a, s) => a + stepsByStyle[s][policy], 0) / DUNGEON_STYLES.length), 9),
    ].join(' '),
  );
}

console.log('\ncoverage (a policy that cannot finish is marked *)');
console.log(['policy'.padEnd(10), ...DUNGEON_STYLES.map((s) => s.padStart(9))].join(' '));
for (const policy of POLICIES) {
  console.log(
    [
      policy.padEnd(10),
      ...DUNGEON_STYLES.map((s) => pad(`${(coverageByStyle[s][policy] * 100).toFixed(0)}%${cappedByStyle[s][policy] ? '*' : ' '}`, 9)),
    ].join(' '),
  );
}

console.log('\nrelative to the best policy for each type (1.00 = wins that dungeon)');
console.log(['policy'.padEnd(10), ...DUNGEON_STYLES.map((s) => s.padStart(9)), 'avg'.padStart(7)].join(' '));
for (const r of ranked) {
  console.log(
    [
      r.policy.padEnd(10),
      ...DUNGEON_STYLES.map((s) => pad((stepsByStyle[s][r.policy] / bestPerStyle[s]).toFixed(2), 9)),
      pad(r.meanRatio.toFixed(2), 7),
    ].join(' '),
  );
}

const wins = (policy: ExplorePolicy): number =>
  DUNGEON_STYLES.filter((s) => stepsByStyle[s][policy] === bestPerStyle[s]).length;

console.log(`\neligible (finished every dungeon): ${eligible.join(', ')}`);
for (const r of ranked) console.log(`${r.policy.padEnd(10)} wins ${wins(r.policy)}/5 types · ${Math.round(r.meanSteps)} mean steps`);
console.log(`\nuniversal winner: ${ranked[0].policy}`);
