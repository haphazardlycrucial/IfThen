import type { Entity, GameEvent } from './types';

/**
 * Reactions are queued, never recursed. Order is deterministic: breadth-first by
 * depth, then insertion order; within one event, rules run by priority.
 * Every chain is capped so a bad rule can't hang the game or spam the log.
 */
export interface Rule {
  id: string;
  type: string;
  priority: number;
  describe: string;
  run: (e: GameEvent) => void;
}

export class Bus {
  rules: Rule[] = [];
  queue: GameEvent[] = [];
  /** Human-readable trace of the last resolved chain ("why did that happen?"). */
  trace: string[] = [];
  private seq = 0;
  budget = 96;
  depthCap = 8;

  on(rule: Rule): void {
    this.rules.push(rule);
  }

  emit(
    type: string,
    source?: Entity,
    target?: Entity,
    data: Record<string, number | string | boolean | undefined> = {},
    depth = 0,
  ): void {
    this.queue.push({ type, source, target, data, seq: this.seq++, depth });
  }

  clearTrace(): void {
    this.trace = [];
  }

  drain(): void {
    let processed = 0;
    while (this.queue.length > 0) {
      if (processed >= this.budget) {
        this.trace.push(`! reaction budget (${this.budget}) reached — chain truncated`);
        this.queue.length = 0;
        break;
      }
      this.queue.sort((a, b) => a.depth - b.depth || a.seq - b.seq);
      const ev = this.queue.shift() as GameEvent;
      processed++;
      if (ev.depth > this.depthCap) {
        this.trace.push(`! depth cap on ${ev.type}`);
        continue;
      }
      const matching = this.rules
        .filter((r) => r.type === ev.type)
        .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
      for (const rule of matching) {
        this.trace.push(`${rule.id} ← ${ev.type}${ev.target ? ` (${ev.target.name})` : ''}`);
        rule.run(ev);
      }
    }
  }
}
