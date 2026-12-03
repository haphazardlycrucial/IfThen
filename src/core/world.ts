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

/** Five deliberately different pathway problems. */
export type DungeonStyle = 'classic' | 'maze' | 'cavern' | 'hub' | 'lattice';
export const DUNGEON_STYLES: DungeonStyle[] = ['classic', 'maze', 'cavern', 'hub', 'lattice'];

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
  style: DungeonStyle;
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

  constructor(seed: number, style: DungeonStyle = 'classic') {
    this.seed = seed;
    this.style = style;
    this.grid = new Grid(GRID_W, GRID_H);
    this.scheduler = new Scheduler();
    this.bus = new Bus();
    this.rng = new Rng(seed);
    this.registerRules();
    this.build();
  }

  // ---------------------------------------------------------------- setup

  reset(seed: number, style: DungeonStyle = this.style): void {
    this.seed = seed;
    this.style = style;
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
    const layout = this.generateLayout();

    this.player = this.spawn({
      name: 'delver',
      x: layout.spawn.x,
      y: layout.spawn.y,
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

    this.placeBraziers();

    this.refresh();
    this.advance();
  }

  private generateLayout(): { rooms: Room[]; spawn: { x: number; y: number } } {
    switch (this.style) {
      case 'maze':
        return this.generateMaze();
      case 'cavern':
        return this.generateCavern();
      case 'hub':
        return this.generateHub();
      case 'lattice':
        return this.generateLattice();
      default: {
        const rooms = this.generateDungeon();
        const start = rooms[0] ?? { x: 2, y: 2, w: 4, h: 4 };
        return {
          rooms,
          spawn: { x: start.x + Math.floor(start.w / 2), y: start.y + Math.floor(start.h / 2) },
        };
      }
    }
  }

  /** A one-cell-wide labyrinth: one forced route, a dead end at every wrong turn. */
  private generateMaze(): { rooms: Room[]; spawn: { x: number; y: number } } {
    const g = this.grid;
    g.fill(true);

    const stack: Array<[number, number]> = [[1, 1]];
    g.setWall(1, 1, false);

    while (stack.length > 0) {
      const [x, y] = stack[stack.length - 1];
      const dirs: Array<[number, number]> = [[2, 0], [-2, 0], [0, 2], [0, -2]];
      for (let i = dirs.length - 1; i > 0; i--) {
        const j = this.rng.int(i + 1);
        const tmp = dirs[i];
        dirs[i] = dirs[j];
        dirs[j] = tmp;
      }

      let advanced = false;
      for (const [dx, dy] of dirs) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 1 || ny < 1 || nx >= g.w - 1 || ny >= g.h - 1) continue;
        if (!g.isWall(nx, ny)) continue;
        g.setWall(x + dx / 2, y + dy / 2, false);
        g.setWall(nx, ny, false);
        stack.push([nx, ny]);
        advanced = true;
        break;
      }
      if (!advanced) stack.pop();
    }

    // Knock a few walls through so it is not a perfect tree.
    for (let i = 0; i < 240; i++) {
      const x = 1 + this.rng.int(g.w - 2);
      const y = 1 + this.rng.int(g.h - 2);
      if (!g.isWall(x, y)) continue;
      const through =
        (!g.isWall(x - 1, y) && !g.isWall(x + 1, y)) || (!g.isWall(x, y - 1) && !g.isWall(x, y + 1));
      if (through) g.setWall(x, y, false);
    }

    return { rooms: [], spawn: { x: 1, y: 1 } };
  }

  /** Cellular-automaton cave: wide open blobs with long, indirect sight lines. */
  private generateCavern(): { rooms: Room[]; spawn: { x: number; y: number } } {
    const g = this.grid;
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        const edge = x < 2 || y < 2 || x >= g.w - 2 || y >= g.h - 2;
        g.setWall(x, y, edge || this.rng.chance(0.45));
      }
    }

    const next = new Uint8Array(g.w * g.h);
    for (let pass = 0; pass < 4; pass++) {
      for (let y = 0; y < g.h; y++) {
        for (let x = 0; x < g.w; x++) {
          let walls = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              const ny = y + dy;
              if (!g.inBounds(nx, ny) || g.isWall(nx, ny)) walls++;
            }
          }
          next[g.idx(x, y)] = walls > 4 ? 1 : 0;
        }
      }
      for (let y = 0; y < g.h; y++) {
        for (let x = 0; x < g.w; x++) {
          const edge = x < 2 || y < 2 || x >= g.w - 2 || y >= g.h - 2;
          g.setWall(x, y, edge || next[g.idx(x, y)] === 1);
        }
      }
    }

    return { rooms: [], spawn: this.keepLargestRegion() };
  }

  /** A central hall with long dead-end spokes: every wrong branch is a walk back. */
  private generateHub(): { rooms: Room[]; spawn: { x: number; y: number } } {
    const g = this.grid;
    g.fill(true);
    const rooms: Room[] = [];

    const hall: Room = { x: (g.w >> 1) - 7, y: (g.h >> 1) - 5, w: 14, h: 10 };
    this.carveRect(hall);
    rooms.push(hall);

    const cx = hall.x + Math.floor(hall.w / 2);
    const cy = hall.y + Math.floor(hall.h / 2);
    const spokes = 9 + this.rng.int(6);

    for (let i = 0; i < spokes; i++) {
      const angle = (i / spokes) * Math.PI * 2 + this.rng.next01() * 0.4;
      const dx = Math.cos(angle);
      const dy = Math.sin(angle);
      const len = 14 + this.rng.int(22);

      let ex = cx;
      let ey = cy;
      for (let t = 1; t <= len; t++) {
        const x = Math.round(cx + dx * t);
        const y = Math.round(cy + dy * t);
        if (x < 3 || y < 3 || x >= g.w - 3 || y >= g.h - 3) break;
        g.setWall(x, y, false);
        g.setWall(x + 1, y, false);
        ex = x;
        ey = y;
      }

      const room: Room = { x: Math.max(2, ex - 2), y: Math.max(2, ey - 1), w: 6, h: 4 };
      if (room.x + room.w >= g.w - 1 || room.y + room.h >= g.h - 1) continue;
      this.carveRect(room);
      rooms.push(room);
    }

    return { rooms, spawn: { x: cx, y: cy } };
  }

  /** A grid of small rooms with doors: dozens of loops, so almost no route is forced. */
  private generateLattice(): { rooms: Room[]; spawn: { x: number; y: number } } {
    const g = this.grid;
    g.fill(true);
    const rooms: Room[] = [];

    const cw = 10;
    const ch = 8;
    for (let y0 = 2; y0 + 6 <= g.h - 2; y0 += ch) {
      for (let x0 = 2; x0 + 8 <= g.w - 2; x0 += cw) {
        const room: Room = { x: x0, y: y0, w: 8, h: 6 };
        this.carveRect(room);
        rooms.push(room);

        if (x0 + cw + 8 <= g.w - 2 && this.rng.chance(0.85)) {
          const dy = y0 + 2 + this.rng.int(2);
          g.setWall(x0 + 8, dy, false);
          g.setWall(x0 + 9, dy, false);
        }
        if (y0 + ch + 6 <= g.h - 2 && this.rng.chance(0.85)) {
          const dx = x0 + 2 + this.rng.int(4);
          g.setWall(dx, y0 + 6, false);
          g.setWall(dx, y0 + 7, false);
        }
      }
    }

    this.repairConnectivity(rooms);
    const first = rooms[0] ?? { x: 2, y: 2, w: 8, h: 6 };
    return { rooms, spawn: { x: first.x + 4, y: first.y + 3 } };
  }

  /** Flood the open floor and wall off everything that is not the largest region. */
  private keepLargestRegion(): { x: number; y: number } {
    const g = this.grid;
    const seen = new Uint8Array(g.w * g.h);
    let best: number[] = [];

    for (let i = 0; i < g.w * g.h; i++) {
      if (seen[i]) continue;
      const sx = i % g.w;
      const sy = (i / g.w) | 0;
      if (g.isWall(sx, sy)) continue;

      const region: number[] = [];
      const stack = [i];
      seen[i] = 1;
      while (stack.length > 0) {
        const j = stack.pop() as number;
        region.push(j);
        const jx = j % g.w;
        const jy = (j / g.w) | 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) {
          const nx = jx + dx;
          const ny = jy + dy;
          if (!g.inBounds(nx, ny) || g.isWall(nx, ny)) continue;
          const k = g.idx(nx, ny);
          if (seen[k]) continue;
          seen[k] = 1;
          stack.push(k);
        }
      }
      if (region.length > best.length) best = region;
    }

    const keep = new Uint8Array(g.w * g.h);
    for (const i of best) keep[i] = 1;
    for (let i = 0; i < g.w * g.h; i++) {
      if (!keep[i]) g.setWall(i % g.w, (i / g.w) | 0, true);
    }

    const mid = best[Math.floor(best.length / 2)] ?? g.idx(2, 2);
    return { x: mid % g.w, y: (mid / g.w) | 0 };
  }

  private reachableFrom(x: number, y: number): Uint8Array {
    const g = this.grid;
    const seen = new Uint8Array(g.w * g.h);
    if (g.isWall(x, y)) return seen;
    const stack = [g.idx(x, y)];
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
    return seen;
  }

  /** Cut a corridor to any room the doors left stranded. */
  private repairConnectivity(rooms: Room[]): void {
    if (rooms.length === 0) return;
    const ax = rooms[0].x + (rooms[0].w >> 1);
    const ay = rooms[0].y + (rooms[0].h >> 1);

    for (let i = 1; i < rooms.length; i++) {
      const cx = rooms[i].x + (rooms[i].w >> 1);
      const cy = rooms[i].y + (rooms[i].h >> 1);
      const seen = this.reachableFrom(ax, ay);
      if (seen[this.grid.idx(cx, cy)] === 1) continue;
      this.carveH(ax, cx, ay);
      this.carveV(ay, cy, cx);
    }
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

  /**
   * Braziers stand on open junctions only (three or more open sides), so a prop can never
   * seal a one-tile passage — which matters in mazes and caves as much as in rooms.
   */
  private placeBraziers(): void {
    const g = this.grid;
    const open = (x: number, y: number): boolean => g.inBounds(x, y) && !g.isWall(x, y);
    const spots: Array<{ x: number; y: number }> = [];

    for (let y = 2; y < g.h - 2; y++) {
      for (let x = 2; x < g.w - 2; x++) {
        if (!open(x, y)) continue;
        const sides =
          (open(x - 1, y) ? 1 : 0) + (open(x + 1, y) ? 1 : 0) + (open(x, y - 1) ? 1 : 0) + (open(x, y + 1) ? 1 : 0);
        if (sides < 3) continue;
        spots.push({ x, y });
      }
    }

    for (let i = spots.length - 1; i > 0; i--) {
      const j = this.rng.int(i + 1);
      const tmp = spots[i];
      spots[i] = spots[j];
      spots[j] = tmp;
    }

    const chosen: Array<{ x: number; y: number }> = [];
    for (const s of spots) {
      if (chosen.length >= 12) break;
      if (s.x === this.player.x && s.y === this.player.y) continue;
      if (chosen.some((c) => Math.abs(c.x - s.x) + Math.abs(c.y - s.y) < 9)) continue;
      chosen.push(s);
      this.spawn({
        kind: 'prop',
        name: 'brazier',
        x: s.x,
        y: s.y,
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
