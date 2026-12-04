import { World } from '../src/core/world';
import { DIR_ORDER, DIR_VECTORS, dirFromDelta, frontArc, type Entity } from '../src/core/types';

/**
 * Rung 1's question, measured: is the tell worth reading?
 *
 * Two policies fight the same fighter on the same seed. `trade` stands and swings; `read` steps
 * off the tile the swing is promised to, then hits it from behind while its facing is still
 * locked. If both take the same damage, the tell is decoration and the enemy needs redesigning.
 */

const cheb = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

function check(label: string, pass: boolean, detail = ''): void {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
}

/**
 * A cleared patch of a real dungeon, one fighter, both sides fresh. The rules, the scheduler and
 * the AI are the game's own; only the ground is flattened so a duel is a duel and not a maze.
 */
function arena(seed: number): { w: World; b: Entity } {
  const w = new World(seed, 'classic');
  const p = w.player;
  const R = 4;

  for (let y = p.y - R; y <= p.y + R; y++) {
    for (let x = p.x - R; x <= p.x + R; x++) {
      if (!w.grid.inBounds(x, y)) continue;
      w.grid.setWall(x, y, false);
      w.grid.clearDoor(x, y);
    }
  }

  // Relocate the one fighter the level placed rather than making a second one.
  const b = w.hostiles()[0] ?? w.spawnBruiser(p.x + 2, p.y);
  if (!w.scheduler.actors.includes(b)) w.scheduler.add(b);
  b.alive = true;
  b.hp = b.maxHp;
  b.x = p.x + 1;
  b.y = p.y;
  b.facing = 'w';
  b.energy = 0;
  b.readyAt = 100;
  b.windup = null;
  b.perception = 'engaged';
  b.lastKnown = { x: p.x, y: p.y };

  p.hp = p.maxHp;
  p.energy = 100;
  p.readyAt = 100;
  p.facing = 'e';
  w.current = p;
  w.gameOver = false;
  w.refresh();

  return { w, b };
}

type Policy = 'trade' | 'read';

/** Step to the best free tile that is not the one the swing is promised to. Behind it, for choice. */
function sidestep(w: World, b: Entity): boolean {
  const p = w.player;
  const arc = frontArc(b.facing);
  const options: Array<{ x: number; y: number; score: number }> = [];

  for (const d of DIR_ORDER) {
    const v = DIR_VECTORS[d];
    const x = p.x + v.dx;
    const y = p.y + v.dy;
    if (!w.grid.inBounds(x, y) || w.grid.isWall(x, y) || w.actorAt(x, y)) continue;
    if (b.windup && x === b.windup.x && y === b.windup.y) continue;

    const from = dirFromDelta(x - b.x, y - b.y);
    const behind = from !== null && !arc.includes(from);
    const inReach = cheb({ x, y }, b) <= 1;
    options.push({ x, y, score: (behind ? 0 : 2) + (inReach ? 0 : 1) });
  }

  options.sort((a, c) => a.score - c.score);
  const pick = options[0];
  if (!pick) return false;
  const dir = dirFromDelta(pick.x - p.x, pick.y - p.y);
  return dir ? w.move(p, dir) : false;
}

function act(w: World, b: Entity, policy: Policy): boolean {
  const p = w.player;
  if (!b.alive || w.gameOver) return false;

  const promisedToUs = Boolean(b.windup && b.windup.x === p.x && b.windup.y === p.y);
  if (policy === 'read' && promisedToUs && sidestep(w, b)) return true;

  if (cheb(p, b) <= 1 && w.canAttack()) return w.attack(p, b);

  w.hold();
  return true;
}

interface Run {
  damage: number;
  turns: number;
  killed: boolean;
  whiffs: number;
  hits: number;
  answers: number;
}

function duel(seed: number, policy: Policy): Run {
  const { w, b } = arena(seed);
  let damage = 0;
  let turns = 0;
  let answers = 0;

  for (let guard = 0; guard < 200 && b.alive && w.player.alive; guard++) {
    if (!w.canPlayerAct()) {
      w.advance();
      if (!w.canPlayerAct()) break;
    }
    // A tell was on the board before we chose: that is the turn the swing owed us.
    if (b.windup) answers++;

    const before = w.player.hp;
    if (!act(w, b, policy)) break;
    turns++;
    w.turn++;
    w.advance();
    damage += before - w.player.hp;
  }

  const whiffs = w.log.filter((l) => l.text.includes('swings at the ground')).length;
  const hits = w.log.filter((l) => l.text.includes('hammers you')).length;
  return { damage, turns, killed: !b.alive, whiffs, hits, answers };
}

// ------------------------------------------------------------------ spawn

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 3);

/** The same walk the player makes: open floor, any door openable, no knowledge of walls beyond that. */
function joinedFrom(w: World, from: { x: number; y: number }, to: { x: number; y: number }): boolean {
  const g = w.grid;
  if (g.isWall(to.x, to.y)) return false;
  const seen = new Uint8Array(g.w * g.h);
  const stack = [g.idx(from.x, from.y)];
  seen[stack[0]] = 1;
  while (stack.length > 0) {
    const i = stack.pop() as number;
    const x = i % g.w;
    const y = (i / g.w) | 0;
    if (x === to.x && y === to.y) return true;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) {
      const nx = x + dx;
      const ny = y + dy;
      if (!g.inBounds(nx, ny) || g.isWall(nx, ny)) continue;
      const j = g.idx(nx, ny);
      if (seen[j]) continue;
      seen[j] = 1;
      stack.push(j);
    }
  }
  return false;
}

let oneEach = 0;
let offscreen = 0;
let farEnough = 0;
let reachable = 0;

for (const seed of SEEDS) {
  const w = new World(seed, 'classic');
  const hs = w.hostiles();
  if (hs.length === 1) oneEach++;
  const b = hs[0];
  if (!b) continue;
  if (!w.grid.isVisible(b.x, b.y)) offscreen++;
  if (cheb(b, w.player) >= 7) farEnough++;
  if (joinedFrom(w, w.player, b)) reachable++;
}

const n = SEEDS.length;
check('one fighter per level', oneEach === n, `${oneEach}/${n} seeds`);
check('it never stands in your opening light', offscreen === n, `${offscreen}/${n} seeds`);
check('it is at least 7 tiles away at spawn', farEnough === n, `${farEnough}/${n} seeds`);
check('its tile is reachable from the spawn', reachable === n, `${reachable}/${n} seeds`);

// ------------------------------------------------------------------ the tell

{
  const { w, b } = arena(11);
  // Give it a full bank and give the player none, so the commit is the next thing that happens.
  b.energy = 200;
  w.player.energy = 0;
  w.current = b;
  w.advance();

  const committed = Boolean(b.windup);
  check('an adjacent, funded fighter commits instead of hitting', committed && w.player.hp === w.player.maxHp);

  if (committed) {
    const lockedFacing = b.facing;
    const aim = { x: b.windup!.x, y: b.windup!.y };
    check('the promise is your tile', aim.x === w.player.x && aim.y === w.player.y);
    check(
      'the tell is visible as an attack intent before it lands',
      b.intent?.type === 'attack' && b.intent.x === aim.x && b.intent.y === aim.y,
    );

    // Walk out from under it; the facing must not follow.
    const p = w.player;
    w.current = p;
    p.energy = 200;
    p.readyAt = 100;
    const moved = w.move(p, 'n');
    check('committing locks its facing', moved && b.facing === lockedFacing);
    check('the promise stays on the tile, not on you', b.windup!.x === aim.x && b.windup!.y === aim.y);
    check('moving off the tile costs nothing yet', p.hp === p.maxHp);

    // Let the promised beat come round. Drain the player each pass so only the fighter is picked:
    // the question is whether the swing resolves, not whether you can outrun the clock.
    for (let i = 0; i < 40 && b.windup; i++) {
      w.player.energy = 0;
      w.advance();
    }
    check('the swing lands on the empty tile', p.hp === p.maxHp && b.windup === null);
  }
}

// ------------------------------------------------------------------ the duel

const runs: Record<Policy, Run[]> = {
  trade: SEEDS.map((s) => duel(s, 'trade')),
  read: SEEDS.map((s) => duel(s, 'read')),
};

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

const summary = (rs: Run[]) => ({
  damage: mean(rs.map((r) => r.damage)),
  turns: mean(rs.map((r) => r.turns)),
  deaths: rs.filter((r) => !r.killed && r.damage >= 30).length,
  kills: rs.filter((r) => r.killed).length,
  whiffs: mean(rs.map((r) => r.whiffs)),
  hits: mean(rs.map((r) => r.hits)),
  answers: mean(rs.map((r) => r.answers)),
});

const trade = summary(runs.trade);
const read = summary(runs.read);

const row = (name: string, s: ReturnType<typeof summary>): string =>
  `${name.padEnd(6)} damage ${s.damage.toFixed(1).padStart(5)}  ` +
  `hits ${s.hits.toFixed(1).padStart(4)}  whiffs ${s.whiffs.toFixed(1).padStart(4)}  ` +
  `answers ${s.answers.toFixed(1).padStart(4)}  turns ${s.turns.toFixed(1).padStart(5)}  ` +
  `kills ${s.kills}/${n}  deaths ${s.deaths}/${n}`;

console.log('\nthe duel — 20 seeds, one fighter, both sides fresh');
console.log(row('trade', trade));
console.log(row('read', read));

check('the tell is answerable before it lands', trade.answers > 0 && read.answers > 0, `${trade.answers.toFixed(1)} answers per duel`);
check('trading with it hurts', trade.hits > 0 && trade.damage > 0, `${trade.damage.toFixed(1)} vitality`);
check('reading the tell costs less vitality than trading', read.damage < trade.damage, `${trade.damage.toFixed(1)} → ${read.damage.toFixed(1)}`);
check('stepping off the tile makes the swing miss', read.whiffs > 0 && read.hits === 0, `${read.whiffs.toFixed(1)} whiffs, ${read.hits.toFixed(1)} hits`);
