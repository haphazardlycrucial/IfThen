import type { World } from '../src/core/world';
import { dirFromDelta } from '../src/core/types';

/**
 * For benches that measure routes, not fights. The fighter stands in the world now, and in a
 * one-cell maze a fighter is a wall — a real encounter, but combat, not navigation.
 */
export function clearHostiles(w: World): void {
  for (const e of w.entities) {
    if (e.kind !== 'actor' || e.faction === 'player') continue;
    e.alive = false;
    w.scheduler.remove(e);
  }
  w.refresh();
}

/**
 * One beat of exploration for the benches. In the game auto-explore stops at a shut door; the bench
 * presses F instead, so a policy can still be measured against the whole map.
 */
export function takeStep(w: World, step: { x: number; y: number }): boolean {
  if (w.grid.isDoor(step.x, step.y) && !w.grid.isOpenDoor(step.x, step.y)) {
    if (!w.workDoor()) return false;
    w.turn++;
    w.advance();
    return true;
  }
  const dir = dirFromDelta(step.x - w.player.x, step.y - w.player.y);
  if (!dir || !w.move(w.player, dir)) return false;
  w.turn++;
  w.advance();
  return true;
}
