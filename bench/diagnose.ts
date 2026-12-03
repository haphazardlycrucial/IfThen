import { World, type DungeonStyle } from '../src/core/world';
import { planExploreAs } from '../src/core/autoexplore';
import { dirFromDelta } from '../src/core/types';

function diagnose(seed: number, style: DungeonStyle): void {
  const w = new World(seed, style);
  const g = w.grid;

  for (let guard = 0; guard < 3000; guard++) {
    const plan = planExploreAs(w, 'nearest');
    if (!plan || plan.path.length === 0) break;
    let moved = false;
    for (const step of plan.path) {
      const dir = dirFromDelta(step.x - w.player.x, step.y - w.player.y);
      if (!dir || !w.move(w.player, dir)) break;
      w.turn++;
      w.advance();
      moved = true;
    }
    if (!moved) break;
  }

  const seen = new Uint8Array(g.w * g.h);
  const stack = [g.idx(w.player.x, w.player.y)];
  seen[stack[0]] = 1;
  while (stack.length > 0) {
    const i = stack.pop() as number;
    const ix = i % g.w;
    const iy = (i / g.w) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) {
      const nx = ix + dx;
      const ny = iy + dy;
      if (!g.inBounds(nx, ny) || g.isWall(nx, ny)) continue;
      const j = g.idx(nx, ny);
      if (seen[j]) continue;
      seen[j] = 1;
      stack.push(j);
    }
  }

  let floor = 0;
  let explored = 0;
  let unexploredReachable = 0;
  let unexploredUnreachable = 0;
  let unexploredNextToKnown = 0;
  const sample: Array<{ x: number; y: number; reachable: boolean; nextToKnown: boolean }> = [];

  for (let y = 0; y < g.h; y++) {
    for (let x = 0; x < g.w; x++) {
      if (g.isWall(x, y)) continue;
      floor++;
      if (g.isExplored(x, y)) {
        explored++;
        continue;
      }
      const reachable = seen[g.idx(x, y)] === 1;
      if (reachable) unexploredReachable++;
      else unexploredUnreachable++;
      const nextToKnown = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>).some(([dx, dy]) =>
        g.isExplored(x + dx, y + dy),
      );
      if (nextToKnown) unexploredNextToKnown++;
      if (sample.length < 8) sample.push({ x, y, reachable, nextToKnown });
    }
  }

  const props = w.entities.filter((e) => e.kind === 'prop').length;
  console.log(
    `${style} seed ${seed}: floor ${floor} · explored ${explored} (${((explored / floor) * 100).toFixed(0)}%) · ` +
      `unexplored reachable ${unexploredReachable} · unreachable ${unexploredUnreachable} · ` +
      `touching known ${unexploredNextToKnown} · props ${props}`,
  );
  if (sample.length > 0) console.log('  sample:', JSON.stringify(sample));
}

diagnose(7, 'maze');
diagnose(21, 'maze');
diagnose(7, 'hub');
