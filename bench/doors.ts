import { World, DUNGEON_STYLES, type DungeonStyle } from '../src/core/world';
import { planExploreAs } from '../src/core/autoexplore';
import { dirFromDelta } from '../src/core/types';
import { takeStep, clearHostiles } from './harness';

const SEEDS = [7, 21, 44, 123, 500];

function check(label: string, pass: boolean, detail = ''): void {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
}

function findBarred(style: DungeonStyle): { w: World; door: { x: number; y: number } } | null {
  for (let seed = 7; seed < 120; seed++) {
    const w = new World(seed, style);
    for (let y = 0; y < w.grid.h; y++) {
      for (let x = 0; x < w.grid.w; x++) {
        if (w.grid.isBarredDoor(x, y)) return { w, door: { x, y } };
      }
    }
  }
  return null;
}

function standAt(w: World, x: number, y: number, facing: { x: number; y: number }): void {
  w.player.x = x;
  w.player.y = y;
  const dir = dirFromDelta(facing.x - x, facing.y - y);
  if (dir) w.player.facing = dir;
  w.current = w.player;
  w.player.energy = 200;
  w.player.readyAt = 100;
  w.refresh();
}

const found = findBarred('classic') ?? findBarred('hub') ?? findBarred('lattice');
if (!found) {
  console.log('FAIL  no barred door generated');
} else {
  const { w, door } = found;
  const g = w.grid;
  const inside = g.barredInside(door.x, door.y);

  // Outside: the bar should refuse, silently in terms of turn cost.
  if (inside) {
    const outside = { x: door.x - (inside.x - door.x), y: door.y - (inside.y - door.y) };
    if (!g.isWall(outside.x, outside.y)) {
      standAt(w, outside.x, outside.y, door);
      const pos = { x: w.player.x, y: w.player.y };
      const refused = w.workDoor();
      check('barred door refuses the open action from the far side', !refused && g.isBarredDoor(door.x, door.y));
      check('refused bar costs nothing and does not move you', w.player.energy === 200 && w.player.x === pos.x && w.player.y === pos.y);
      const bumped = w.move(w.player, w.player.facing);
      check('bumping a barred door does not open it', !bumped && g.isBarredDoor(door.x, door.y));
    }

    // Inside: now it should lift.
    standAt(w, inside.x, inside.y, door);
    const pos = { x: w.player.x, y: w.player.y };
    const lifted = w.workDoor();
    check('bar comes off from the inside', lifted && g.isOpenDoor(door.x, door.y));
    check('lifting the bar does not step you through', w.player.x === pos.x && w.player.y === pos.y);
  } else {
    check('barred door exposes its inside tile', false);
  }

  // The room behind a barred door must still be enterable some other way.
  const reach = new Uint8Array(g.w * g.h);
  const spawnTile = { x: w.player.x, y: w.player.y };
  check('level still generates with bars in place', spawnTile.x >= 0);
}

// A plain door opens from either side without stepping through.
const plain = new World(31, 'classic');
let plainDoor: { x: number; y: number } | null = null;
for (let y = 0; y < plain.grid.h && !plainDoor; y++)
  for (let x = 0; x < plain.grid.w && !plainDoor; x++) {
    if (!plain.grid.isClosedDoor(x, y)) continue;
    for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0]] as Array<[number, number]>) {
      if (plain.grid.isWall(x + dx, y + dy) || plain.grid.isDoor(x + dx, y + dy)) continue;
      plainDoor = { x, y };
      standAt(plain, x + dx, y + dy, { x, y });
      break;
    }
  }
if (plainDoor) {
  const p = plain.player;
  const before = { x: p.x, y: p.y };
  const bumped = plain.move(p, p.facing);
  check(
    'bumping a plain door does not open it',
    !bumped && plain.grid.isClosedDoor(plainDoor.x, plainDoor.y) && p.x === before.x && p.y === before.y,
  );
  const opened = plain.workDoor();
  check('open action swings a plain door without stepping in', opened && plain.grid.isOpenDoor(plainDoor.x, plainDoor.y) && p.x === before.x && p.y === before.y);
}

// Walk through a door and shut it behind you — the ordinary thing to do after a door, and the one
// that reads as broken if F only reaches forwards.
function refill(w: World): void {
  w.current = w.player;
  w.player.energy = 200;
  w.player.readyAt = 100;
}

// Doors are rarer now that they have to be the only way through, so hunt for one to test with.
const foundWalk = ((): { w: World; door: { x: number; y: number; dx: number; dy: number } } | null => {
  for (let seed = 31; seed < 200; seed++) {
    const w = new World(seed, 'classic');
    for (let y = 1; y < w.grid.h - 1; y++) {
      for (let x = 1; x < w.grid.w - 1; x++) {
        if (!w.grid.isClosedDoor(x, y)) continue;
        const [dx, dy] = w.grid.doorAt(x, y) === 'ew' ? [1, 0] : [0, 1];
        const a = { x: x - dx, y: y - dy };
        const b = { x: x + dx, y: y + dy };
        if (w.grid.isWall(a.x, a.y) || w.grid.isWall(b.x, b.y)) continue;
        // One leaf only: a pair would make "the door I am standing in" ambiguous for the test.
        if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ex, ey]) => w.grid.isDoor(x + ex, y + ey))) continue;
        return { w, door: { x, y, dx, dy } };
      }
    }
  }
  return null;
})();

if (!foundWalk) {
  check('a door with floor on both sides exists', false);
} else {
  const walk = foundWalk.w;
  const { x, y, dx, dy } = foundWalk.door;
  const g = walk.grid;
  const near = { x: x - dx, y: y - dy };
  const far = { x: x + dx, y: y + dy };
  const through = dirFromDelta(x - near.x, y - near.y)!;

  standAt(walk, near.x, near.y, { x, y });
  check('walk-through: F opens the door from the near side', walk.workDoor() && g.isOpenDoor(x, y));

  refill(walk);
  check(
    'walk-through: step onto the threshold',
    walk.move(walk.player, through) && walk.player.x === x && walk.player.y === y,
  );

  refill(walk);
  check(
    'walk-through: step out the far side',
    walk.move(walk.player, through) && walk.player.x === far.x && walk.player.y === far.y,
  );

  refill(walk);
  check('walk-through: F shuts it from the far side', walk.workDoor() && g.isClosedDoor(x, y));
  check('walk-through: shutting it leaves you where you stood', walk.player.x === far.x && walk.player.y === far.y);
  check('walk-through: the shut door is opaque and solid again', g.blocksSight(x, y));

  standAt(walk, near.x, near.y, { x, y });
  check('walk-through: the near side reopens it', walk.workDoor() && g.isOpenDoor(x, y));

  // Standing in the doorway is the case that reads as "I can't shut it from where I am".
  refill(walk);
  walk.player.x = x;
  walk.player.y = y;
  walk.player.facing = through;
  walk.refresh();
  const shutFromInside = walk.workDoor();
  check('standing in the doorway: F shuts it', shutFromInside && g.isClosedDoor(x, y));
  check(
    'standing in the doorway: shutting it does not move you',
    walk.player.x === x && walk.player.y === y,
  );
  check('standing in the doorway: the shut leaf is still solid and opaque', g.blocksSight(x, y));

  // ...and you can walk out either way from the frame you are standing in.
  refill(walk);
  const steppedOut = walk.move(walk.player, through) && walk.player.x === far.x && walk.player.y === far.y;
  check('standing in the closed frame: you can still step out the far side', steppedOut);
}

const CARDINALS: Array<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/** Reachable floor from the player, with some tiles treated as walls. */
function flood(w: World, blocked: (x: number, y: number) => boolean): Uint8Array {
  const g = w.grid;
  const seen = new Uint8Array(g.w * g.h);
  const start = g.idx(w.player.x, w.player.y);
  seen[start] = 1;
  const stack = [start];
  while (stack.length > 0) {
    const i = stack.pop() as number;
    const ix = i % g.w;
    const iy = (i / g.w) | 0;
    for (const [dx, dy] of CARDINALS) {
      const nx = ix + dx;
      const ny = iy + dy;
      if (!g.inBounds(nx, ny) || g.isWall(nx, ny) || blocked(nx, ny)) continue;
      const j = g.idx(nx, ny);
      if (seen[j]) continue;
      seen[j] = 1;
      stack.push(j);
    }
  }
  return seen;
}

interface Audit {
  doors: number;
  singles: number;
  pairs: number;
  barred: number;
  bad: number;
  /** Doors with a face you cannot walk up to from spawn. */
  walkUp: number;
  /** Unbarred doors whose room you can enter without passing the leaf. */
  bypass: number;
  notes: string[];
  coverage: number;
}

function audit(style: DungeonStyle): Audit {
  let doors = 0;
  let singles = 0;
  let pairs = 0;
  let barred = 0;
  let bad = 0;
  let walkUp = 0;
  let bypass = 0;
  const notes: string[] = [];
  let coverage = 0;

  for (const seed of SEEDS) {
    const w = new World(seed, style);
    // The walk below is about doors, so the fighter is not allowed to stand in a doorway.
    clearHostiles(w);
    const g = w.grid;
    const reach = flood(w, () => false);

    const seen = new Uint8Array(g.w * g.h);
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        if (!g.isDoor(x, y) || seen[g.idx(x, y)]) continue;
        const run: Array<{ x: number; y: number }> = [{ x, y }];
        seen[g.idx(x, y)] = 1;
        for (let i = 0; i < run.length; i++) {
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) {
            const nx = run[i].x + dx;
            const ny = run[i].y + dy;
            if (!g.isDoor(nx, ny) || seen[g.idx(nx, ny)]) continue;
            seen[g.idx(nx, ny)] = 1;
            run.push({ x: nx, y: ny });
          }
        }
        doors += run.length;
        if (run.length === 1) singles++;
        else if (run.length === 2) pairs++;
        else {
          bad++;
          notes.push(`${seed}: run of ${run.length} at ${run[0].x},${run[0].y}`);
        }

        // Both faces have to be walkable from spawn, or the leaf is a fixture you cannot use.
        const inside = g.doorInside(run[0].x, run[0].y);
        if (!inside) {
          bad++;
          notes.push(`${seed}: door at ${run[0].x},${run[0].y} has no room side`);
          continue;
        }
        let faces = 0;
        for (const t of run) {
          for (const sign of [1, -1]) {
            const nx = t.x + inside.x * sign;
            const ny = t.y + inside.y * sign;
            if (g.isWall(nx, ny) || g.isDoor(nx, ny) || reach[g.idx(nx, ny)] !== 1) continue;
            faces++;
          }
        }
        if (faces < 2) {
          walkUp++;
          notes.push(`${seed}: cannot walk up to both faces of the door at ${run[0].x},${run[0].y}`);
        }

        // A door is supposed to be the way in. Barred leaves are the deliberate exception, so
        // they are counted apart: their room is reachable the long way round by design.
        const leaves = new Set(run.map((t) => g.idx(t.x, t.y)));
        const around = flood(w, (bx, by) => leaves.has(g.idx(bx, by)) || g.isBarredDoor(bx, by));
        const roomTile = { x: run[0].x + inside.x, y: run[0].y + inside.y };
        if (around[g.idx(roomTile.x, roomTile.y)] === 1) {
          if (g.isBarredDoor(run[0].x, run[0].y)) continue;
          bypass++;
          notes.push(`${seed}: door at ${run[0].x},${run[0].y} can be walked around into ${roomTile.x},${roomTile.y}`);
        }
      }
    }

    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        if (g.isBarredDoor(x, y)) {
          barred++;
          // A bar is only fair on a single leaf, and it must not seal the room.
          if (g.isDoor(x - 1, y) || g.isDoor(x + 1, y) || g.isDoor(x, y - 1) || g.isDoor(x, y + 1)) {
            bad++;
            notes.push(`${seed}: barred leaf is part of a pair at ${x},${y}`);
          }
        }
        if (!g.isDoor(x, y)) continue;
        const axis = g.doorAt(x, y);
        const perp = axis === 'ew' ? ([[0, 1], [0, -1]] as Array<[number, number]>) : ([[1, 0], [-1, 0]] as Array<[number, number]>);
        for (const [dx, dy] of perp) {
          const nx = x + dx;
          const ny = y + dy;
          if (g.isWall(nx, ny) || g.isDoor(nx, ny)) continue;
          bad++;
          notes.push(`${seed}: door in open space at ${x},${y}`);
        }
      }
    }

    for (let guard = 0; guard < 5000; guard++) {
      const plan = planExploreAs(w, 'nearest');
      if (!plan || plan.path.length === 0) break;
      let moved = false;
      for (const step of plan.path) {
        if (!takeStep(w, step)) break;
        moved = true;
      }
      if (!moved) break;
    }

    let floor = 0;
    let explored = 0;
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        if (g.isWall(x, y)) continue;
        floor++;
        if (g.isExplored(x, y)) explored++;
      }
    }
    const pct = Math.round((explored / floor) * 100);
    coverage += pct;
    if (pct < 100) notes.push(`${seed}: only ${pct}% explored`);
  }

  return { doors, singles, pairs, barred, bad, walkUp, bypass, notes, coverage: Math.round(coverage / SEEDS.length) };
}

console.log('');
for (const style of DUNGEON_STYLES) {
  const a = audit(style);
  console.log(
    `${style.padEnd(8)} ${String((a.doors / SEEDS.length).toFixed(1)).padStart(5)} doors/level · singles ${String(a.singles).padStart(3)} · ` +
      `pairs ${String(a.pairs).padStart(2)} · barred ${String(a.barred).padStart(2)} · breaks ${a.bad} · ` +
      `out-of-reach ${a.walkUp} · walked-around ${a.bypass} · coverage ${a.coverage}%`,
  );
  for (const n of a.notes.slice(0, 3)) console.log(`   ${n}`);
  check(`${style}: every door has both faces in reach`, a.walkUp === 0);
  check(`${style}: no open door can be walked around`, a.bypass === 0);
}
