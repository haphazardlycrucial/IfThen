import { Grid } from './grid';
import { Scheduler, MIN_COST } from './scheduler';
import { Bus } from './bus';
import { Rng } from './rng';
import { DIR_VECTORS, dirFromDelta, inFrontArc, type Dir, type Entity, type Intent } from './types';

export type Tone = 'info' | 'good' | 'bad' | 'warn' | 'debug' | 'muted';

export interface LogLine {
  id: number;
  text: string;
  tone: Tone;
}

const GRID_W = 128;
const GRID_H = 80;
/** Hostiles are off while movement and light are being dialled in. */
const SPAWN_ENEMIES = false;

interface Room {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One attack for now. Postures come back when they differ in kind, not in size. */
export const ATTACK = { cost: 100, damage: 9, label: 'Strike', verb: 'strike', verb3: 'strikes' } as const;

export interface AttackPreview {
  base: number;
  bonus: number;
  total: number;
  flanked: boolean;
  cost: number;
  affordable: boolean;
  targetHpAfter: number;
  kill: boolean;
}

const cheb = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

export class World {
  seed: number;
  grid: Grid;
  scheduler: Scheduler;
  bus: Bus;
  rng: Rng;
  entities: Entity[] = [];
  player!: Entity;
  log: LogLine[] = [];
  turn = 0;
  shake = 0;
  gameOver = false;
  /** Bumped whenever anything visible changes, so the renderer can cache its light field. */
  version = 0;
  current: Entity | null = null;
  debug = { god: false, reveal: false };

  private nextId = 1;
  private logSeq = 1;

  constructor(seed: number) {
    this.seed = seed;
    this.grid = new Grid(GRID_W, GRID_H);
    this.scheduler = new Scheduler();
    this.bus = new Bus();
    this.rng = new Rng(seed);
    this.registerRules();
    this.build();
  }

  // ---------------------------------------------------------------- setup

  reset(seed: number): void {
    this.seed = seed;
    this.grid = new Grid(GRID_W, GRID_H);
    this.scheduler = new Scheduler();
    this.bus = new Bus();
    this.rng = new Rng(seed);
    this.entities = [];
    this.log = [];
    this.nextId = 1;
    this.logSeq = 1;
    this.turn = 0;
    this.shake = 0;
    this.gameOver = false;
    this.current = null;
    this.debug = { god: false, reveal: false };
    this.registerRules();
    this.build();
  }

  private build(): void {
    const rooms = this.generateDungeon();
    const start = rooms[0] ?? { x: 2, y: 2, w: 4, h: 4 };

    this.player = this.spawn({
      name: 'delver',
      x: start.x + Math.floor(start.w / 2),
      y: start.y + Math.floor(start.h / 2),
      glyph: '@',
      color: '#6ee7b7',
      hp: 30,
      speed: 100,
      energy: 100,
      tags: ['flesh', 'sentient', 'can_own'],
      faction: 'player',
      facing: 'e',
    });

    if (SPAWN_ENEMIES) this.spawnGoblin(this.player.x + 4, this.player.y);

    this.placeBraziers(rooms);

    this.refresh();
    this.advance();
  }

  /** Rooms joined by corridors, with a few loops so it is not a tree. Solid rock everywhere else. */
  private generateDungeon(): Room[] {
    const g = this.grid;
    g.fill(true);

    const rooms: Room[] = [];
    const margin = 1;
    const fits = (r: Room): boolean =>
      r.x >= 1 &&
      r.y >= 1 &&
      r.x + r.w <= g.w - 1 &&
      r.y + r.h <= g.h - 1 &&
      rooms.every(
        (o) =>
          r.x - margin >= o.x + o.w ||
          r.x + r.w + margin <= o.x ||
          r.y - margin >= o.y + o.h ||
          r.y + r.h + margin <= o.y,
      );

    for (let attempt = 0; attempt < 900 && rooms.length < 40; attempt++) {
      const big = rooms.length > 2 && this.rng.chance(0.2);
      const w = big ? 12 + this.rng.int(5) : 5 + this.rng.int(6);
      const h = big ? 7 + this.rng.int(4) : 4 + this.rng.int(4);
      const room: Room = { x: 1 + this.rng.int(g.w - w - 2), y: 1 + this.rng.int(g.h - h - 2), w, h };
      if (!fits(room)) continue;
      rooms.push(room);
      this.carveRect(room);
    }

    for (let i = 1; i < rooms.length; i++) this.connect(rooms[i - 1], rooms[i]);
    for (let i = 0; i < 3 && rooms.length > 3; i++) {
      const a = this.rng.pick(rooms);
      const b = this.rng.pick(rooms);
      if (a !== b) this.connect(a, b);
    }

    return rooms;
  }

  private carveRect(r: Room): void {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) this.grid.setWall(x, y, false);
    }
  }

  private connect(a: Room, b: Room): void {
    const ax = a.x + Math.floor(a.w / 2);
    const ay = a.y + Math.floor(a.h / 2);
    const bx = b.x + Math.floor(b.w / 2);
    const by = b.y + Math.floor(b.h / 2);
    if (this.rng.chance(0.5)) {
      this.carveH(ax, bx, ay);
      this.carveV(ay, by, bx);
    } else {
      this.carveV(ay, by, ax);
      this.carveH(ax, bx, by);
    }
  }

  private carveH(x0: number, x1: number, y: number): void {
    for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) this.grid.setWall(x, y, false);
  }

  private carveV(y0: number, y1: number, x: number): void {
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) this.grid.setWall(x, y, false);
  }

  /** Braziers only ever stand in rooms, so they can never seal a corridor. */
  private placeBraziers(rooms: Room[]): void {
    for (const r of rooms) {
      if (r.w < 4 || r.h < 4) continue;
      if (!this.rng.chance(0.55)) continue;
      const corner = this.rng.int(4);
      const x = corner % 2 === 0 ? r.x + 1 : r.x + r.w - 2;
      const y = corner < 2 ? r.y + 1 : r.y + r.h - 2;
      if (this.grid.isWall(x, y)) continue;
      if (x === this.player.x && y === this.player.y) continue;
      this.spawn({
        kind: 'prop',
        name: 'brazier',
        x,
        y,
        glyph: '◍',
        color: '#f2b03c',
        hp: 1,
        speed: 0,
        tags: ['metal', 'bright', 'flammable'],
        faction: 'neutral',
      });
    }
  }

  private spawn(spec: {
    kind?: 'actor' | 'prop';
    name: string;
    x: number;
    y: number;
    glyph: string;
    color: string;
    hp: number;
    speed: number;
    energy?: number;
    tags: string[];
    faction: Entity['faction'];
    facing?: Dir;
  }): Entity {
    const e: Entity = {
      id: this.nextId++,
      kind: spec.kind ?? 'actor',
      name: spec.name,
      tags: new Set(spec.tags),
      x: spec.x,
      y: spec.y,
      hp: spec.hp,
      maxHp: spec.hp,
      energy: spec.energy ?? 0,
      speed: spec.speed,
      readyAt: 100,
      facing: spec.facing ?? 's',
      faction: spec.faction,
      alive: true,
      glyph: spec.glyph,
      color: spec.color,
      perception: 'unaware',
      lastKnown: null,
      intent: null,
      flash: 0,
    };
    this.entities.push(e);
    if (e.kind === 'actor') this.scheduler.add(e);
    return e;
  }

  spawnGoblin(x = this.player.x + 3, y = this.player.y): Entity {
    return this.spawn({
      name: 'goblin',
      x: Math.max(1, Math.min(this.grid.w - 2, x)),
      y: Math.max(1, Math.min(this.grid.h - 2, y)),
      glyph: 'g',
      color: '#f2803c',
      hp: 22,
      speed: 90,
      energy: 60,
      tags: ['flesh', 'sentient', 'greedy', 'can_own'],
      faction: 'goblin',
      facing: 'w',
    });
  }

  spawnGoblinNear(): Entity | null {
    for (let i = 0; i < 200; i++) {
      const x = this.player.x + this.rng.int(11) - 5;
      const y = this.player.y + this.rng.int(11) - 5;
      if (this.grid.isWall(x, y) || this.actorAt(x, y)) continue;
      if (cheb({ x, y }, this.player) < 2) continue;
      const g = this.spawnGoblin(x, y);
      this.refresh();
      return g;
    }
    return null;
  }

  // ---------------------------------------------------------------- rules

  private registerRules(): void {
    this.bus.on({
      id: 'flank-bonus',
      type: 'attack',
      priority: 30,
      describe: 'attacker outside the target front arc → +40% damage',
      run: (e) => {
        const a = e.source;
        const t = e.target;
        if (!a || !t) return;
        const from = dirFromDelta(a.x - t.x, a.y - t.y);
        if (!from) return;
        if (!inFrontArc(t.facing, from)) {
          const base = Number(e.data.base ?? 0);
          e.data.bonus = Math.max(1, Math.ceil(base * 0.4));
          e.data.flanked = true;
          this.bus.emit('flanked', a, t, {}, e.depth + 1);
        }
      },
    });

    this.bus.on({
      id: 'apply-damage',
      type: 'attack',
      priority: 20,
      describe: 'subtract base + bonuses, flash, shake, emit damaged',
      run: (e) => {
        const t = e.target;
        if (!t || !t.alive) return;
        let total = Number(e.data.base ?? 0) + Number(e.data.bonus ?? 0);
        if (t === this.player && this.debug.god) total = 0;
        t.hp = Math.max(0, t.hp - total);
        t.flash = 1;
        this.shake = Math.min(1.2, this.shake + total / 16 + 0.2);
        this.bus.emit('damaged', e.source, t, { amount: total, flanked: Boolean(e.data.flanked) }, e.depth + 1);
      },
    });

    this.bus.on({
      id: 'narrate-damage',
      type: 'damaged',
      priority: 40,
      describe: 'one readable log line, with the cause, not the arithmetic',
      run: (e) => {
        const t = e.target;
        const a = e.source;
        if (!t) return;
        const amount = Number(e.data.amount ?? 0);
        const flanked = Boolean(e.data.flanked);
        const hp = ` (${t.hp}/${t.maxHp})`;
        if (t === this.player) {
          this.logLine(`${a ? this.The(a) : 'Something'} ${ATTACK.verb3} you for ${amount}.${flanked ? ' Flanked.' : ''}${hp}`, 'bad');
        } else if (a === this.player) {
          this.logLine(`You ${ATTACK.verb} the ${t.name} for ${amount}.${flanked ? ' Outside its guard.' : ''}${hp}`, 'good');
        } else {
          this.logLine(`${a ? this.The(a) : 'Something'} ${ATTACK.verb3} the ${t.name} for ${amount}.${hp}`, 'info');
        }
        if (t.hp === 0) this.shake = 1.2;
      },
    });

    this.bus.on({
      id: 'wound',
      type: 'damaged',
      priority: 30,
      describe: 'damage ≥ 8 to anything with [flesh] → gains status [wounded]',
      run: (e) => {
        const t = e.target;
        if (!t) return;
        if (Number(e.data.amount ?? 0) < 8) return;
        if (!t.tags.has('flesh') || t.tags.has('wounded')) return;
        t.tags.add('wounded');
        this.bus.emit('status', t, t, { tag: 'wounded' }, e.depth + 1);
        this.logLine(t === this.player ? 'You are wounded. [flesh]' : `${this.The(t)} is wounded. [flesh]`, 'warn');
      },
    });

    this.bus.on({
      id: 'death',
      type: 'damaged',
      priority: 20,
      describe: 'hp reaches 0 → leaves the scheduler, emits died',
      run: (e) => {
        const t = e.target;
        if (!t || !t.alive || t.hp > 0) return;
        t.alive = false;
        t.intent = null;
        this.scheduler.remove(t);
        this.bus.emit('died', e.source, t, {}, e.depth + 1);
      },
    });

    this.bus.on({
      id: 'corpse',
      type: 'died',
      priority: 10,
      describe: 'a death leaves a body that keeps its tags (rung 3 will loot it)',
      run: (e) => {
        const t = e.target;
        if (!t || t.kind !== 'actor') return;
        const tags = ['corpse'];
        if (t.tags.has('flesh')) tags.push('flesh', 'edible');
        this.spawn({
          kind: 'prop',
          name: 'corpse',
          x: t.x,
          y: t.y,
          glyph: '%',
          color: '#6b7280',
          hp: 1,
          speed: 0,
          tags,
          faction: 'neutral',
        });
        this.logLine(t === this.player ? 'You die.' : `${this.The(t)} dies.`, t === this.player ? 'bad' : 'good');
      },
    });

    this.bus.on({
      id: 'player-death',
      type: 'died',
      priority: 20,
      describe: 'the run ends — the ghost is rung 3, not now',
      run: (e) => {
        if (e.target !== this.player) return;
        this.gameOver = true;
        this.logLine('Your body gives out. (The ghost and the wreck are rung 3.)', 'bad');
      },
    });
  }

  // ---------------------------------------------------------------- queries

  actorAt(x: number, y: number): Entity | null {
    for (const e of this.entities) {
      if (e.kind === 'actor' && e.alive && e.x === x && e.y === y) return e;
    }
    return null;
  }

  hostiles(): Entity[] {
    return this.entities.filter((e) => e.kind === 'actor' && e.alive && e.faction !== 'player');
  }

  canPlayerAct(): boolean {
    return !this.gameOver && this.player.alive && this.current === this.player && this.player.energy >= this.player.readyAt;
  }

  canAttack(): boolean {
    return this.player.energy >= ATTACK.cost;
  }

  canSeePlayer(e: Entity): boolean {
    return cheb(e, this.player) <= 11 && this.grid.lineOfSight(e.x, e.y, this.player.x, this.player.y);
  }

  // ---------------------------------------------------------------- actions

  private spend(e: Entity, cost: number): void {
    e.energy = Math.max(0, e.energy - cost);
  }

  move(e: Entity, dir: Dir): boolean {
    e.facing = dir;
    const v = DIR_VECTORS[dir];
    return this.moveTo(e, e.x + v.dx, e.y + v.dy, dir);
  }

  moveTo(e: Entity, x: number, y: number, dir: Dir): boolean {
    if (!e.alive) return false;
    if (this.grid.isWall(x, y)) {
      this.logLine(e === this.player ? 'The way is blocked.' : `${this.The(e)} bumps the wall.`, 'muted');
      return false;
    }
    if (this.actorAt(x, y)) return false;
    if (e.energy < 100) {
      if (e === this.player) this.logLine('Not enough tempo to move (100).', 'muted');
      return false;
    }
    e.x = x;
    e.y = y;
    e.facing = dir;
    this.spend(e, 100);
    this.bus.emit('moved', e, undefined, { x, y });
    this.settle();
    return true;
  }

  attack(attacker: Entity, target: Entity): boolean {
    if (!attacker.alive || !target.alive) return false;
    if (attacker.energy < ATTACK.cost) return false;
    if (cheb(attacker, target) > 1) return false;
    const d = dirFromDelta(target.x - attacker.x, target.y - attacker.y);
    if (d) attacker.facing = d;
    this.spend(attacker, ATTACK.cost);
    this.bus.emit('attack', attacker, target, { base: ATTACK.damage });
    this.settle();
    return true;
  }

  wait(e: Entity): void {
    const cost = Math.min(100, Math.max(MIN_COST, e.energy));
    this.spend(e, cost);
    this.bus.emit('waited', e);
    this.settle();
  }

  /**
   * Hold: bank tempo instead of spending it, and let the world take the beat.
   * This is how a 150-cost commitment becomes reachable without wasting a turn.
   */
  hold(): void {
    if (this.gameOver || !this.player.alive) return;
    this.player.readyAt = Math.min(200, Math.max(100, this.player.energy + 50));
    this.bus.emit('waited', this.player);
    this.settle();
  }

  /** Route a debug kill through the same rules so the chain is exercised. */
  debugKill(target: Entity): void {
    this.bus.emit('attack', this.player, target, { base: target.hp + 40 });
    this.settle();
  }

  // ---------------------------------------------------------------- turn flow

  settle(): void {
    this.bus.drain();
    this.refresh();
  }

  refresh(): void {
    this.grid.computeFov(this.player.x, this.player.y, 11);
    this.updatePerception();
    this.updateIntents();
    this.version++;
  }

  updatePerception(): void {
    for (const e of this.entities) {
      if (e.kind !== 'actor' || !e.alive || e.faction === 'player') continue;
      if (this.canSeePlayer(e)) {
        e.perception = 'engaged';
        e.lastKnown = { x: this.player.x, y: this.player.y };
      } else if (e.perception === 'engaged') {
        e.perception = 'tracking';
      }
    }
  }

  updateIntents(): void {
    for (const e of this.entities) {
      if (e.kind !== 'actor' || !e.alive || e.faction === 'player') continue;
      e.intent = this.intentFor(e);
    }
  }

  intentFor(e: Entity): Intent | null {
    if (e.perception === 'engaged') {
      if (cheb(e, this.player) <= 1) {
        return { type: 'attack', x: this.player.x, y: this.player.y, damage: ATTACK.damage };
      }
      const step = this.stepToward(e, this.player.x, this.player.y);
      return step ? { type: 'move', x: step.x, y: step.y } : { type: 'wait', x: e.x, y: e.y };
    }
    if (e.perception === 'tracking' && e.lastKnown) {
      const step = this.stepToward(e, e.lastKnown.x, e.lastKnown.y);
      return step ? { type: 'move', x: step.x, y: step.y } : { type: 'wait', x: e.x, y: e.y };
    }
    return null;
  }

  stepToward(from: { x: number; y: number }, tx: number, ty: number): { x: number; y: number; dir: Dir } | null {
    const dx = Math.sign(tx - from.x);
    const dy = Math.sign(ty - from.y);
    if (dx === 0 && dy === 0) return null;

    const candidates: Array<{ x: number; y: number }> = [];
    if (dx !== 0 && dy !== 0) candidates.push({ x: from.x + dx, y: from.y + dy });
    if (Math.abs(tx - from.x) >= Math.abs(ty - from.y)) {
      if (dx !== 0) candidates.push({ x: from.x + dx, y: from.y });
      if (dy !== 0) candidates.push({ x: from.x, y: from.y + dy });
    } else {
      if (dy !== 0) candidates.push({ x: from.x, y: from.y + dy });
      if (dx !== 0) candidates.push({ x: from.x + dx, y: from.y });
    }

    for (const c of candidates) {
      if (this.grid.isWall(c.x, c.y) || this.actorAt(c.x, c.y)) continue;
      return { x: c.x, y: c.y, dir: dirFromDelta(c.x - from.x, c.y - from.y) ?? 's' };
    }
    return null;
  }

  /** Run every non-player actor until the player is up again. */
  advance(): void {
    if (this.gameOver) return;
    for (let guard = 0; guard < 800; guard++) {
      const a = this.scheduler.next();
      if (!a) return;
      this.current = a;
      if (a === this.player) {
        a.readyAt = 100;
        return;
      }
      if (!a.alive) continue;
      this.actAI(a);
      if (this.gameOver) return;
    }
  }

  private actAI(a: Entity): void {
    if (a.perception === 'engaged') {
      if (cheb(a, this.player) <= 1) {
        if (a.energy >= ATTACK.cost) return void this.attack(a, this.player);
        return void this.wait(a);
      }
      const step = this.stepToward(a, this.player.x, this.player.y);
      if (step) return void this.moveTo(a, step.x, step.y, step.dir);
      return void this.wait(a);
    }

    if (a.perception === 'tracking' && a.lastKnown) {
      const reached = cheb(a, a.lastKnown) === 0;
      if (reached) {
        a.lastKnown = null;
        a.perception = 'suspicious';
        this.logLine(`${this.The(a)} loses the trail.`, 'muted');
        return void this.wait(a);
      }
      const step = this.stepToward(a, a.lastKnown.x, a.lastKnown.y);
      if (step) return void this.moveTo(a, step.x, step.y, step.dir);
      a.lastKnown = null;
      a.perception = 'suspicious';
      return void this.wait(a);
    }

    if (a.perception === 'suspicious') {
      a.perception = 'unaware';
      this.logLine(`${this.The(a)} gives up and turns away.`, 'muted');
      return void this.wait(a);
    }

    if (a.energy >= 100 && this.rng.chance(0.4)) {
      const d = this.rng.pick(['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as Dir[]);
      const v = DIR_VECTORS[d];
      const nx = a.x + v.dx;
      const ny = a.y + v.dy;
      if (!this.grid.isWall(nx, ny) && !this.actorAt(nx, ny)) {
        this.moveTo(a, nx, ny, d);
        return;
      }
      a.facing = d;
    }
    this.wait(a);
  }

  // ---------------------------------------------------------------- preview

  previewAttack(attacker: Entity, target: Entity): AttackPreview {
    const from = dirFromDelta(attacker.x - target.x, attacker.y - target.y);
    const flanked = from !== null && !inFrontArc(target.facing, from);
    const bonus = flanked ? Math.max(1, Math.ceil(ATTACK.damage * 0.4)) : 0;
    const total = ATTACK.damage + bonus;
    const hpAfter = Math.max(0, target.hp - total);
    return {
      base: ATTACK.damage,
      bonus,
      total,
      flanked,
      cost: ATTACK.cost,
      affordable: attacker.energy >= ATTACK.cost,
      targetHpAfter: hpAfter,
      kill: hpAfter === 0,
    };
  }

  counterOf(target: Entity): { damage: number } | null {
    if (!target.alive || target.faction === 'player') return null;
    if (cheb(target, this.player) > 1) return null;
    return { damage: ATTACK.damage };
  }

  // ---------------------------------------------------------------- log

  logLine(text: string, tone: Tone = 'info'): void {
    this.log.push({ id: this.logSeq++, text, tone });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
  }

  The(e: Entity): string {
    return e === this.player ? 'You' : `The ${e.name}`;
  }
}
