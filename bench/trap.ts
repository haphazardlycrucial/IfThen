import { World, DUNGEON_STYLES, type DungeonStyle } from '../src/core/world';
import { type Dir, type Entity } from '../src/core/types';
import { clearHostiles } from './harness';

/**
 * Does a weight class ever cage you?
 *
 * A cage is a *state-locked turn*: the player has to burn tempo and neither their own tile nor
 * any other body's tile or vitality changes. That is the exact shape of the failure that made
 * blocking unplayable before — not "the fight is hard", but "no legal action makes progress".
 *
 * The same dungeon, the same bodies, the same walk, counted twice:
 *   strict — a body in the way is a wall and there is no bump attack. The model that caged you.
 *   mass   — the shipped rule: out-massed you strike it, equal or lighter it is shoved through,
 *            and a body with nowhere to go cannot be shifted, so that bump strikes instead.
 *
 * The staged bodies carry one hit point and deal no damage, because the question is the geometry
 * of a body in a corridor, not whether the fight behind it is winnable.
 */

function check(label: string, pass: boolean, detail = ''): void {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
}

// ------------------------------------------------------------------ the rules

/**
 * A cleared patch of a real dungeon, one body of a chosen weight, you fresh and facing it. The
 * scheduler, the grid and the bump rules are the game's own; only the ground is flattened.
 */
function arena(seed: number, mass: number): { w: World; b: Entity } {
  const w = new World(seed, 'classic');
  clearHostiles(w);
  const p = w.player;
  const R = 4;
  for (let y = p.y - R; y <= p.y + R; y++) {
    for (let x = p.x - R; x <= p.x + R; x++) {
      if (!w.grid.inBounds(x, y)) continue;
      w.grid.setWall(x, y, false);
      w.grid.clearDoor(x, y);
    }
  }

  const b = w.spawnBruiser(p.x + 1, p.y);
  b.mass = mass;
  b.hp = 10;
  b.maxHp = 10;
  b.facing = 'w';
  b.energy = 0;
  b.readyAt = 100;
  b.windup = null;
  b.perception = 'unaware';

  p.energy = 100;
  p.readyAt = 100;
  p.facing = 'e';
  w.current = p;
  w.gameOver = false;
  w.refresh();

  return { w, b };
}

{
  // Heavier, with room behind it: cannot be shifted, so the bump is a strike.
  const { w, b } = arena(3, 3);
  const p = w.player;
  const hp0 = b.hp;
  const px = p.x;
  const py = p.y;
  const acted = w.move(p, 'e');
  check(
    'bumping a heavier body strikes instead of moving you',
    acted && b.hp === hp0 - 9 && p.x === px && p.y === py,
    `body ${hp0} → ${b.hp} hp, you stayed on ${px},${py}`,
  );
  check('a strike pays the attack price, not a step', p.energy === 0, `${p.energy} tempo left`);
}

{
  // Equal weight: it steps back one and you take its tile, unhurt.
  const { w, b } = arena(4, 2);
  const p = w.player;
  const bx = b.x;
  const by = b.y;
  const hp0 = b.hp;
  const acted = w.move(p, 'e');
  check(
    'bumping an equal body shoves it and takes its tile',
    acted && p.x === bx && p.y === by && b.x === bx + 1 && b.y === by,
    `body ${bx},${by} → ${b.x},${b.y}, you are on ${p.x},${p.y}`,
  );
  check('a shove does no damage', b.hp === hp0, `${b.hp} of ${hp0} hp`);
  check('a shove costs a step, not a strike', p.energy === 0, `${p.energy} tempo left`);
}

{
  // Lighter still: same answer, and it is the answer the player wants when something small is in
  // the only doorway out.
  const { w, b } = arena(5, 1);
  const p = w.player;
  const bx = b.x;
  const acted = w.move(p, 'e');
  check('a lighter body is shoved through too', acted && p.x === bx && b.x === bx + 1);
}

{
  // Nowhere to go: you cannot push a body into stone, and hitting it beats standing still.
  const { w, b } = arena(6, 2);
  const p = w.player;
  const px = p.x;
  const bx = b.x;
  const hp0 = b.hp;
  w.grid.setWall(b.x + 1, b.y, true);
  const acted = w.move(p, 'e');
  check(
    'a body with nowhere to go is struck, not pushed into stone',
    acted && b.hp === hp0 - 9 && p.x === px && b.x === bx,
    `body ${hp0} → ${b.hp} hp, still on ${b.x},${b.y}`,
  );
}

{
  // Stone: refused, and refusing costs nothing.
  const { w, b } = arena(7, 2);
  const p = w.player;
  b.alive = false;
  w.scheduler.remove(b);
  w.grid.setWall(p.x + 1, p.y, true);
  p.energy = 100;
  const acted = w.move(p, 'e');
  check('walking into stone spends nothing', !acted && p.energy === 100, `${p.energy} tempo left`);
}

{
  // A shove you cannot afford changes nothing and costs nothing.
  const { w, b } = arena(8, 2);
  const p = w.player;
  const bx = b.x;
  p.energy = 50;
  const acted = w.move(p, 'e');
  check(
    'an unaffordable shove moves nobody and spends nothing',
    !acted && p.energy === 50 && b.x === bx,
    `${p.energy} tempo left, body still on ${b.x},${b.y}`,
  );
}

// ------------------------------------------------------------------ the cage hunt

const DIRS8: Array<{ dx: number; dy: number; dir: Dir }> = [
  { dx: 1, dy: 0, dir: 'e' },
  { dx: -1, dy: 0, dir: 'w' },
  { dx: 0, dy: 1, dir: 's' },
  { dx: 0, dy: -1, dir: 'n' },
  { dx: 1, dy: -1, dir: 'ne' },
  { dx: 1, dy: 1, dir: 'se' },
  { dx: -1, dy: 1, dir: 'sw' },
  { dx: -1, dy: -1, dir: 'nw' },
];

/** Floor you can walk on, or a door you can work. A barred door is a wall from this side. */
function passable(w: World, x: number, y: number): boolean {
  const g = w.grid;
  return g.inBounds(x, y) && !g.isWall(x, y) && !g.isBarredDoor(x, y);
}

/** Distance over the whole map from one tile, in the eight directions movement actually allows. */
function field(w: World, from: { x: number; y: number }): Int32Array {
  const g = w.grid;
  const dist = new Int32Array(g.w * g.h).fill(-1);
  const start = g.idx(from.x, from.y);
  dist[start] = 0;
  const q: number[] = [start];
  for (let head = 0; head < q.length; head++) {
    const i = q[head];
    const x = i % g.w;
    const y = (i / g.w) | 0;
    for (const { dx, dy } of DIRS8) {
      const nx = x + dx;
      const ny = y + dy;
      if (!passable(w, nx, ny)) continue;
      const j = g.idx(nx, ny);
      if (dist[j] !== -1) continue;
      dist[j] = dist[i] + 1;
      q.push(j);
    }
  }
  return dist;
}

/** Everything a turn could change, so "no progress" is measured and not assumed. */
function fingerprint(w: World, doors: Array<{ x: number; y: number }>): string {
  let s = `${w.player.x},${w.player.y}`;
  for (const e of w.entities) {
    if (e.kind !== 'actor' || !e.alive || e.faction === 'player') continue;
    s += `|${e.x},${e.y},${e.hp}`;
  }
  for (const d of doors) s += w.grid.isOpenDoor(d.x, d.y) ? 'o' : 'c';
  return s;
}

const BODY_MASSES = [3, 2, 1, 3, 2];
const BODY_GAP = 6;
const LOCK_CAP = 30;

interface Stage {
  w: World;
  goal: { x: number; y: number };
  /** Steps from the spawn to the goal, so a long walk is not mistaken for a stall. */
  far: number;
  /** Every door on the level, so a turn spent working one counts as a changed board. */
  doors: Array<{ x: number; y: number }>;
}

/** Walk a body's weight into the path to the far corner of the level, the worst way round. */
function stage(seed: number, style: DungeonStyle): Stage | null {
  const w = new World(seed, style);
  // The level's own fighter would be a second, unrelated variable in a bench about geometry.
  clearHostiles(w);
  const g = w.grid;
  const p = w.player;

  const fromPlayer = field(w, p);
  let goal = { x: p.x, y: p.y };
  let far = 0;
  for (let y = 0; y < g.h; y++) {
    for (let x = 0; x < g.w; x++) {
      const d = fromPlayer[g.idx(x, y)];
      if (d > far) {
        far = d;
        goal = { x, y };
      }
    }
  }
  if (far < 20) return null;

  // The route a player would take: downhill from here to the goal.
  const toGoal = field(w, goal);
  const path: Array<{ x: number; y: number }> = [];
  let cur = { x: p.x, y: p.y };
  for (let guard = 0; guard < 4000; guard++) {
    const here = toGoal[g.idx(cur.x, cur.y)];
    if (here === 0) break;
    let next: { x: number; y: number } | null = null;
    for (const { dx, dy } of DIRS8) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      if (!passable(w, nx, ny)) continue;
      if (toGoal[g.idx(nx, ny)] !== here - 1) continue;
      next = { x: nx, y: ny };
      break;
    }
    if (!next) break;
    path.push(next);
    cur = next;
  }

  let placed = 0;
  for (let i = BODY_GAP - 2; i < path.length && placed < BODY_MASSES.length; i += BODY_GAP) {
    const t = path[i];
    if (g.isDoor(t.x, t.y)) continue;
    if (t.x === goal.x && t.y === goal.y) continue;
    if (w.actorAt(t.x, t.y)) continue;
    const b = w.spawnBruiser(t.x, t.y);
    b.mass = BODY_MASSES[placed];
    b.hp = 1;
    b.maxHp = 1;
    b.damage = 0;
    b.energy = 0;
    b.readyAt = 100;
    b.windup = null;
    b.perception = 'unaware';
    placed++;
  }
  if (placed === 0) return null;

  p.hp = p.maxHp;
  p.energy = 100;
  p.readyAt = 100;
  w.current = p;
  w.gameOver = false;
  w.refresh();

  const doors: Array<{ x: number; y: number }> = [];
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) if (g.isDoor(x, y)) doors.push({ x, y });

  return { w, goal, far, doors };
}

interface Hunt {
  locked: number;
  worst: number;
  caged: boolean;
  stalled: boolean;
  finished: boolean;
  turns: number;
  shoves: number;
  strikes: number;
  /** What was in the way on the turns that could not be made to count. */
  lockBy: { body: number; door: number; empty: number };
  /** Where the walk stopped, for when a number needs a story. */
  detail: string;
}

/**
 * One walk to the far side. `strict` refuses to bump at all, which is the old model; `mass` hands
 * the bump to the world and lets the weight rule answer it. Everything else is identical.
 */
function hunt({ w, goal, far, doors }: Stage, massMode: boolean): Hunt {
  const g = w.grid;
  const p = w.player;
  const dist = field(w, goal);
  const cap = Math.max(400, far * 4);
  let locked = 0;
  let streak = 0;
  let worst = 0;
  let shoves = 0;
  let strikes = 0;
  let turns = 0;
  let caged = false;
  let finished = false;
  let detail = '';
  const lockBy = { body: 0, door: 0, empty: 0 };

  for (let guard = 0; guard < cap; guard++) {
    if (p.x === goal.x && p.y === goal.y) {
      finished = true;
      break;
    }
    if (!p.alive || w.gameOver) break;
    if (!w.canPlayerAct()) {
      w.advance();
      continue;
    }

    const here = dist[g.idx(p.x, p.y)];
    let step: { x: number; y: number; dir: Dir } | null = null;
    for (const { dx, dy, dir } of DIRS8) {
      const nx = p.x + dx;
      const ny = p.y + dy;
      if (!passable(w, nx, ny)) continue;
      if (dist[g.idx(nx, ny)] === here - 1) {
        step = { x: nx, y: ny, dir };
        break;
      }
    }
    if (!step) {
      caged = true;
      detail = `nowhere downhill from ${p.x},${p.y}`;
      break;
    }

    const body = w.actorAt(step.x, step.y);
    const bodyHp = body ? body.hp : 0;
    const bodyX = body ? body.x : 0;
    const bodyY = body ? body.y : 0;
    const before = fingerprint(w, doors);

    let acted: boolean;
    if (body && !massMode) {
      acted = false; // a body is a wall, and there is nothing to hit
    } else if (g.isDoor(step.x, step.y) && !g.isOpenDoor(step.x, step.y)) {
      // F works the door you are looking at, so look at it before asking.
      p.facing = step.dir;
      acted = w.workDoor();
    } else {
      acted = w.move(p, step.dir);
    }

    if (body) {
      if (body.hp < bodyHp) strikes++;
      else if (body.x !== bodyX || body.y !== bodyY) shoves++;
    }

    const cause: 'body' | 'door' | 'empty' = body ? 'body' : g.isDoor(step.x, step.y) ? 'door' : 'empty';

    if (acted && fingerprint(w, doors) !== before) {
      streak = 0;
    } else {
      locked++;
      lockBy[cause]++;
      streak++;
      if (streak > worst) worst = streak;
      detail =
        `${p.x},${p.y} facing ${p.facing} toward ${step.x},${step.y} ` +
        `(${body ? `${body.name} mass ${body.mass}` : g.isDoor(step.x, step.y) ? 'shut door' : 'empty'})`;
    }
    if (streak >= LOCK_CAP) {
      caged = true;
      detail =
        `${streak} locked turns at ${p.x},${p.y} facing ${p.facing} ` +
        `toward ${step.x},${step.y} ` +
        `(${body ? `${body.name} mass ${body.mass}` : g.isDoor(step.x, step.y) ? 'shut door' : 'empty'})`;
      break;
    }

    turns++;
    w.turn++;
    w.advance();
  }

  if (!finished && !caged) {
    const here = dist[g.idx(p.x, p.y)];
    let stuck = 'no downhill tile';
    for (const { dx, dy } of DIRS8) {
      const nx = p.x + dx;
      const ny = p.y + dy;
      if (!passable(w, nx, ny)) continue;
      if (dist[g.idx(nx, ny)] !== here - 1) continue;
      stuck =
        `${nx},${ny} door=${g.isDoor(nx, ny)} open=${g.isOpenDoor(nx, ny)} ` +
        `barred=${g.isBarredDoor(nx, ny)} body=${Boolean(w.actorAt(nx, ny))}`;
      break;
    }
    detail =
      `turn cap ${cap} with ${here} tiles still to go at ${p.x},${p.y} — ` +
      `energy ${p.energy}/${p.readyAt} current ${w.current?.name ?? 'none'} turns ${turns} ` +
      `actors ${w.scheduler.actors.map((a) => `${a.name}:${a.energy}/${a.readyAt}${a.alive ? '' : '*'}`).join(',')} — ` +
      stuck +
      ' — ' +
      w.log
        .slice(-3)
        .map((l) => l.text)
        .join(' / ');
  }
  return { locked, lockBy, worst, caged, stalled: !finished && !caged, finished, turns, shoves, strikes, detail };
}

// ------------------------------------------------------------------ the tally

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 3);
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

const strict: Hunt[] = [];
const mass: Hunt[] = [];
const labels: string[] = [];
let skipped = 0;

for (const seed of SEEDS) {
  for (const style of DUNGEON_STYLES) {
    const a = stage(seed, style);
    const b = stage(seed, style);
    if (!a || !b) {
      skipped++;
      continue;
    }
    labels.push(`${seed}/${style}`);
    strict.push(hunt(a, false));
    mass.push(hunt(b, true));
  }
}

const n = strict.length;

interface Mode {
  caged: number;
  finished: number;
  locks: number;
  meanLocked: number;
  worst: number;
  body: number;
  door: number;
  empty: number;
}

const summarise = (rs: Hunt[]): Mode => ({
  caged: rs.filter((r) => r.caged).length,
  finished: rs.filter((r) => r.finished).length,
  locks: rs.reduce((a, r) => a + r.locked, 0),
  meanLocked: mean(rs.map((r) => r.locked)),
  worst: Math.max(...rs.map((r) => r.worst)),
  body: rs.reduce((a, r) => a + r.lockBy.body, 0),
  door: rs.reduce((a, r) => a + r.lockBy.door, 0),
  empty: rs.reduce((a, r) => a + r.lockBy.empty, 0),
});

const s = summarise(strict);
const m = summarise(mass);

const row = (name: string, x: Mode): string =>
  `${name.padEnd(26)} caged ${String(x.caged).padStart(3)}/${n}  ` +
  `locked ${x.meanLocked.toFixed(1).padStart(6)} turns  ` +
  `worst streak ${String(x.worst).padStart(3)}  ` +
  `finished ${String(x.finished).padStart(3)}/${n}`;

console.log(`\nthe cage hunt — ${SEEDS.length} seeds × ${DUNGEON_STYLES.length} dungeon types, ${BODY_MASSES.length} bodies on the route`);
if (skipped > 0) console.log(`(${skipped} seeds had no route long enough to stage)`);
console.log(row('strict — a body is a wall', s));
console.log(row('mass — strike or shove', m));
console.log(`\nbumps resolved in the mass runs: ${mass.reduce((a, r) => a + r.strikes, 0)} strikes, ${mass.reduce((a, r) => a + r.shoves, 0)} shoves`);
console.log(`locked turns by cause — mass: body ${m.body}, shut door ${m.door}, nothing ${m.empty}`);

if (process.env.DEBUG === '1') {
  for (const [i, r] of mass.entries()) {
    if (!r.caged && r.locked === 0 && r.finished) continue;
    console.log(`  mass ${labels[i]}: locked ${r.locked}, worst ${r.worst}, finished ${r.finished} — ${r.detail}`);
  }
}

check('no body ever state-locks the player', m.body === 0 && m.caged === 0, `${m.body} body locks, ${m.caged} caged`);
check('the walk always completes under the weight rule', m.finished === n, `${m.finished}/${n}`);
check('strict blocking does cage the player', s.caged > 0, `${s.caged}/${n} walks caged`);
check('the shove rule is actually exercised', mass.some((r) => r.shoves > 0), `${mass.reduce((a, r) => a + r.shoves, 0)} shoves`);
check('heavier bodies are still struck', mass.some((r) => r.strikes > 0), `${mass.reduce((a, r) => a + r.strikes, 0)} strikes`);
