import type { Entity } from './types';

/** Cheapest action in the game; also the floor for an actor's readiness threshold. */
export const MIN_COST = 40;
/** Tempo can be banked up to this much, but no further. */
export const MAX_ENERGY = 200;
/** Tempo granted per sub-tick to a speed-100 actor. 10 sub-ticks = one standard turn. */
const GRANT_DIVISOR = 10;
const MAX_SUBTICKS = 4000;

export class Scheduler {
  actors: Entity[] = [];
  subticks = 0;

  add(e: Entity): void {
    if (!this.actors.includes(e)) this.actors.push(e);
  }

  remove(e: Entity): void {
    this.actors = this.actors.filter((a) => a !== e);
  }

  /** Give every living actor energy for one sub-tick. */
  grant(): void {
    this.subticks++;
    for (const a of this.actors) {
      if (!a.alive) continue;
      a.energy = Math.min(MAX_ENERGY, a.energy + Math.max(1, Math.floor(a.speed / GRANT_DIVISOR)));
    }
  }

  /** Next actor to act, granting time until somebody can. */
  next(): Entity | null {
    for (let i = 0; i < MAX_SUBTICKS; i++) {
      const ready = this.actors.filter((a) => a.alive && a.energy >= Math.max(MIN_COST, a.readyAt));
      if (ready.length > 0) {
        ready.sort((a, b) => b.energy - a.energy || a.id - b.id);
        return ready[0];
      }
      if (!this.actors.some((a) => a.alive)) return null;
      this.grant();
    }
    return null;
  }

  /** Rough "who acts next" projection for the HUD. Assumes a 100-cost action each. */
  peek(count: number): Entity[] {
    const sim = this.actors.filter((a) => a.alive).map((e) => ({ e, energy: e.energy }));
    const out: Entity[] = [];
    for (let k = 0; k < count; k++) {
      let guard = 0;
      while (guard++ < MAX_SUBTICKS) {
        const ready = sim
          .filter((s) => s.energy >= Math.max(MIN_COST, s.e.readyAt))
          .sort((a, b) => b.energy - a.energy || a.e.id - b.e.id);
        if (ready.length > 0) {
          const r = ready[0];
          out.push(r.e);
          r.energy -= 100;
          break;
        }
        for (const s of sim) s.energy = Math.min(MAX_ENERGY, s.energy + Math.max(1, Math.floor(s.e.speed / GRANT_DIVISOR)));
      }
    }
    return out;
  }
}
