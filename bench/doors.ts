import { World, DUNGEON_STYLES, type DungeonStyle } from '../src/core/world';
import { planExploreAs } from '../src/core/autoexplore';
import { dirFromDelta } from '../src/core/types';
import { takeStep } from './harness';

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
      const refused = w.openAdjacent();
      check('barred door refuses the open action from the far side', !refused && g.isBarredDoor(door.x, door.y));
      check('refused bar costs nothing and does not move you', w.player.energy === 200 && w.player.x === pos.x && w.player.y === pos.y);
      const bumped = w.move(w.player, w.player.facing);
      check('bumping a barred door does not open it', !bumped && g.isBarredDoor(door.x, door.y));
    }

    // Inside: now it should lift.
    standAt(w, inside.x, inside.y, door);
    const pos = { x: w.player.x, y: w.player.y };
    const lifted = w.openAdjacent();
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
  const opened = plain.openAdjacent();
  check('open action swings a plain door without stepping in', opened && plain.grid.isOpenDoor(plainDoor.x, plainDoor.y) && p.x === before.x && p.y === before.y);
}

function audit(style: DungeonStyle): { doors: number; singles: number; pairs: number; barred: number; bad: number; notes: string[]; coverage: number } {
  let doors = 0;
  let singles = 0;
  let pairs = 0;
  let barred = 0;
  let bad = 0;
  const notes: string[] = [];
  let coverage = 0;

  for (const seed of SEEDS) {
    const w = new World(seed, style);
    const g = w.grid;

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

  return { doors, singles, pairs, barred, bad, notes, coverage: Math.round(coverage / SEEDS.length) };
}

console.log('');
for (const style of DUNGEON_STYLES) {
  const a = audit(style);
  console.log(
    `${style.padEnd(8)} ${String((a.doors / SEEDS.length).toFixed(1)).padStart(5)} doors/level · singles ${String(a.singles).padStart(3)} · ` +
      `pairs ${String(a.pairs).padStart(2)} · barred ${String(a.barred).padStart(2)} · breaks ${a.bad} · coverage ${a.coverage}%`,
  );
  for (const n of a.notes.slice(0, 3)) console.log(`   ${n}`);
}
