import { Grid, type DoorAxis } from './grid';
import { Scheduler, MIN_COST } from './scheduler';
import { Bus } from './bus';
import { Rng } from './rng';
import {
  DIR_NAMES,
  DIR_VECTORS,
  dirFromDelta,
  inFrontArc,
  type Dir,
  type Entity,
  type EntityKind,
  type Faction,
  type Intent,
  type Perception,
  type Windup,
} from './types';

export type Tone = 'info' | 'good' | 'bad' | 'warn' | 'debug' | 'muted';

export interface LogLine {
  id: number;
  text: string;
  tone: Tone;
  /**
   * Which turn of yours this line belongs to. Your action and everything the world does about it
   * share a beat, so the log can bracket them; the number only changes when the turn comes back
   * to you.
   */
  beat: number;
}

const GRID_W = 128;
const GRID_H = 80;

/**
 * One weight class of enemy, written down as a row instead of a code path. Three of these differ
 * in nothing but their numbers, and the numbers that matter are mass and the swing.
 */
export interface EnemyDef {
  name: string;
  hp: number;
  speed: number;
  energy: number;
  /** Tempo its swing costs: 200 is a full-round bank, 100 lands on the next beat. */
  cost: number;
  damage: number;
  /** 1 light, 2 your weight, 3 heavy — what a bump into it does, and nothing else. */
  mass: number;
  glyph: string;
  color: string;
  tags: readonly string[];
  /** How far the placed fighter must stand from the player: past the light, before the far side. */
  minDistance: number;
  /** Said in weight terms, because that is the thing the drill is asking you to notice. */
  weight: string;
  /** What it commits to in reach: a swing is a hit, a swap is a trade of tiles. */
  skill?: 'swing' | 'swap';
}

/**
 * Rung 1's enemy: one verb, and it is legible. The swing costs two turns' tempo, so it has to be
 * banked, and banking means standing still with its facing locked while you look at the price of
 * your next move. Damage is half the delver's bar: you cannot trade with it, you can only read it.
 */
export const BRUISER: EnemyDef = {
  name: 'goblin',
  // Four of your strikes, or three from behind. Short enough to be one fight, long enough that its
  // two-turn swing actually lands: at 22 it died to three attacks without ever resolving.
  hp: 32,
  speed: 90,
  energy: 60,
  /** 200 = a full-round commitment, per the tempo table in the design notes. */
  cost: 200,
  damage: 15,
  /** Heavy: you cannot shift it, so bumping it is always a strike and never a shove. */
  mass: 3,
  glyph: 'g',
  color: '#f2803c',
  tags: ['flesh', 'sentient', 'greedy', 'can_own'],
  minDistance: 7,
  weight: 'heavier than you',
};

/**
 * Your own weight. A bump shoves it back a tile and you take its place — which also means it can
 * shove you, so the middle weight is the one that answers in kind rather than in damage.
 */
export const THUG: EnemyDef = {
  name: 'thug',
  hp: 24,
  speed: 100,
  energy: 100,
  cost: 200,
  damage: 12,
  mass: 2,
  glyph: 't',
  color: '#7aa2d6',
  tags: ['flesh', 'sentient', 'greedy', 'can_own'],
  minDistance: 7,
  weight: 'your weight',
};

/** Lighter than you: one shove sends it where you want it, and it comes back faster than it left. */
export const RUNT: EnemyDef = {
  name: 'runt',
  hp: 12,
  speed: 130,
  energy: 100,
  cost: 100,
  damage: 6,
  mass: 1,
  glyph: 'r',
  color: '#8fd14f',
  tags: ['flesh', 'sentient', 'greedy', 'can_own'],
  minDistance: 5,
  weight: 'lighter than you',
};

/**
 * The trade. It cannot get a clean hit from where it stands, so it commits to wearing your shoes
 * instead: it takes the tile you are on and leaves you on the one it came from, facing wherever
 * you were already facing. The promise is a tile like every other tell, but the landing is a swap
 * — which is a flank, and also the reason a corner cannot hold it. Shove it out of reach and the
 * trade grabs at nothing, exactly like stepping off a swing.
 */
export const WEAVER: EnemyDef = {
  name: 'weaver',
  hp: 14,
  // 90, not 120: a creature that out-tempos you commits and lands inside one of your turns, so
  // the beat the tell is supposed to buy you never arrives. Every tell has to be answerable.
  speed: 90,
  energy: 100,
  cost: 200,
  damage: 9,
  mass: 1,
  glyph: 'v',
  color: '#b98cff',
  tags: ['flesh', 'sentient', 'greedy', 'can_own'],
  minDistance: 5,
  weight: 'lighter than you',
  skill: 'swap',
};

/**
 * The landing is a full turn's worth of tempo on top of the wind-up, which is why the whole thing
 * costs 200. Promising the swing emptyies the creature's bank, so it can never land on the turn it
 * was announced — that one-beat gap is the whole fight, and it is a rule, not a timer.
 */
const WINDUP_LANDING = 100;

interface Room {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A gap between a room and the corridor serving it: the one place a door may stand. */
interface Mouth {
  x: number;
  y: number;
  /** Unit vector from the mouth toward the room it serves. */
  ax: number;
  ay: number;
  room: number;
}

interface DoorSpec {
  x: number;
  y: number;
  ax: number;
  ay: number;
  room: number;
}

/**
 * Five deliberately different pathway problems, and the drill: two rooms joined twice, kept small
 * on purpose so one rule can be felt in a handful of turns instead of a level.
 */
export type DungeonStyle = 'classic' | 'maze' | 'cavern' | 'hub' | 'lattice' | 'drill';
export const DUNGEON_STYLES: DungeonStyle[] = ['classic', 'maze', 'cavern', 'hub', 'lattice', 'drill'];

/**
 * The drill is one room, two corridors and a smaller room. A continent-sized grid would leave it
 * shrunk into the corner of the minimap, so it gets a grid that fits it.
 */
const gridSize = (style: DungeonStyle): [number, number] =>
  style === 'drill' ? [44, 24] : [GRID_W, GRID_H];

/** One attack for now. Postures come back when they differ in kind, not in size. */
export const ATTACK = { cost: 100, damage: 9, label: 'Strike', verb: 'strike', verb3: 'strikes' } as const;

/**
 * What the delver weighs. Gear will move this later; until then it is the medium the whole weight
 * table is read against, and the only reason a body can be walked through at all.
 */
export const PLAYER_MASS = 2;

/**
 * Everything about a body that a save has to keep. `tags` travels as a list because a Set does not
 * survive JSON, and `intent` does not travel at all: it is derived from perception on every refresh.
 */
export interface EntityState {
  id: number;
  kind: EntityKind;
  name: string;
  tags: string[];
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  energy: number;
  speed: number;
  damage: number;
  attackCost: number;
  mass: number;
  skill: 'swing' | 'swap';
  readyAt: number;
  facing: Dir;
  faction: Faction;
  alive: boolean;
  glyph: string;
  color: string;
  perception: Perception;
  lastKnown: { x: number; y: number } | null;
  seenAt: { x: number; y: number } | null;
  windup: Windup | null;
  flash: number;
}

/** A door is a position plus a leaf; the map is regenerated from the seed around it. */
export interface DoorState {
  x: number;
  y: number;
  axis: DoorAxis;
  open: boolean;
  barred: boolean;
  /** Unit vector toward the room the leaf serves, which is the side a bar can be worked from. */
  ix: number;
  iy: number;
}

/**
 * The part of a world that is not already implied by its seed. The dungeon itself is regenerated
 * from `seed` and `style`, so only what has happened to it since is written down.
 */
export interface WorldState {
  seed: number;
  style: DungeonStyle;
  turn: number;
  beat: number;
  subticks: number;
  rng: number;
  logSeq: number;
  nextId: number;
  /** Id of the delver, so the save survives an entity list in any order. */
  player: number;
  entities: EntityState[];
  doors: DoorState[];
  /** One byte per tile, hex, in row-major order: what has been seen. */
  explored: string;
  log: LogLine[];
}

const entityState = (e: Entity): EntityState => ({
  id: e.id,
  kind: e.kind,
  name: e.name,
  tags: [...e.tags],
  x: e.x,
  y: e.y,
  hp: e.hp,
  maxHp: e.maxHp,
  energy: e.energy,
  speed: e.speed,
  damage: e.damage,
  attackCost: e.attackCost,
  mass: e.mass,
  skill: e.skill,
  readyAt: e.readyAt,
  facing: e.facing,
  faction: e.faction,
  alive: e.alive,
  glyph: e.glyph,
  color: e.color,
  perception: e.perception,
  lastKnown: e.lastKnown ? { ...e.lastKnown } : null,
  seenAt: e.seenAt ? { ...e.seenAt } : null,
  windup: e.windup ? { ...e.windup } : null,
  flash: 0,
});

const entityFromState = (s: EntityState): Entity => ({ ...s, tags: new Set(s.tags), intent: null });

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
  /** Bumped by the scheduler handing the player its turn; see LogLine.beat. */
  beat = 0;
  shake = 0;
  gameOver = false;
  /** Bumped whenever anything visible changes, so the renderer can cache its light field. */
  version = 0;
  current: Entity | null = null;
  debug = { god: false, reveal: false };
  /**
   * Set while something else is walking the delver and reports the walk itself. Auto-explore would
   * otherwise write a line per tile, which buries the world's answer to the turn.
   */
  quietSteps = false;

  private nextId = 1;
  private logSeq = 1;
  /** Mouths walled up to make a door the only way into its room, per room. */
  private sealedByRoom = new Map<number, Array<{ x: number; y: number }>>();

  constructor(seed: number, style: DungeonStyle = 'classic') {
    this.seed = seed;
    this.style = style;
    this.grid = new Grid(...gridSize(style));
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
    this.grid = new Grid(...gridSize(style));
    this.scheduler = new Scheduler();
    this.bus = new Bus();
    this.rng = new Rng(seed);
    this.entities = [];
    this.log = [];
    this.nextId = 1;
    this.logSeq = 1;
    this.turn = 0;
    this.beat = 0;
    this.shake = 0;
    this.gameOver = false;
    this.current = null;
    this.debug = { god: false, reveal: false };
    this.quietSteps = false;
    this.registerRules();
    this.build();
  }

  private build(): void {
    const layout = this.generateLayout();
    const placed = this.placeDoors(layout.rooms);
    // Sealing has to happen before the player exists: it asks what is still reachable from spawn.
    const doors = this.sealDoorways(placed.doors, placed.mouths, layout.spawn);

    this.player = this.spawn({
      name: 'delver',
      x: layout.spawn.x,
      y: layout.spawn.y,
      glyph: '@',
      color: '#6ee7b7',
      hp: 30,
      speed: 100,
      mass: PLAYER_MASS,
      energy: 100,
      tags: ['flesh', 'sentient', 'can_own'],
      faction: 'player',
      facing: 'e',
    });

    this.barDoors({ x: this.player.x, y: this.player.y }, doors);

    // The drill's three bodies are placed by hand, and before the braziers, so a prop never shares
    // a tile with one and the weights stand where the drill says they stand.
    if (this.style === 'drill') this.placeDrill();
    this.placeBraziers();

    // Sight first: the spawn is not allowed to stand in the light you open your eyes in.
    this.refresh();
    if (this.style !== 'drill') this.placeBruiser();
    this.refresh();
    this.advance();
  }

  private generateLayout(): { rooms: Room[]; spawn: { x: number; y: number } } {
    switch (this.style) {
      case 'drill':
        return this.generateDrill();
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

  /**
   * The drill. One main room, two corridors, one smaller room, and no doors: nothing here is a
   * puzzle, so the only thing left to read is what a body does when you walk into it.
   *
   *   +---------------+   +-----+
   *   |               +---+     |
   *   |      you          |     |
   *   |               +---+     |
   *   +---------------+   +-----+
   *
   * Both lanes leave the same wall and rejoin at the smaller room, so the two rooms are joined
   * twice. Whatever stands in one corridor, the other corridor is still floor.
   */
  private generateDrill(): { rooms: Room[]; spawn: { x: number; y: number } } {
    const g = this.grid;
    g.fill(true);

    const main: Room = { x: 6, y: 6, w: 15, h: 11 };
    const small: Room = { x: 31, y: 7, w: 7, h: 9 };
    this.carveRect(main);
    this.carveRect(small);

    // Two lanes, entering the small room high and low so neither is a dead end.
    this.carveH(main.x + main.w, small.x - 1, 8);
    this.carveH(main.x + main.w, small.x - 1, 14);

    return { rooms: [], spawn: { x: main.x + 2, y: main.y + 5 } };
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

  /** One flood fill for both questions: what is joined up, and what is joined up ignoring bars. */
  private reachableFrom(x: number, y: number, blockBars = false): Uint8Array {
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
        if (!g.inBounds(nx, ny) || g.isWall(nx, ny) || (blockBars && g.isBarredDoor(nx, ny))) continue;
        const j = g.idx(nx, ny);
        if (seen[j]) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    return seen;
  }

  /** True when walling a set of tiles stranded nothing that used to be reachable. */
  private stillJoined(before: Uint8Array, sealed: Set<number>, spawn: { x: number; y: number }): boolean {
    const after = this.reachableFrom(spawn.x, spawn.y);
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== 1 || after[i] === 1 || sealed.has(i)) continue;
      return false;
    }
    return true;
  }

  /** Floor reachable from a tile, with some tiles counted as walls. Used to test what a door holds. */
  private reachableAvoiding(from: { x: number; y: number }, avoid: Set<number>): Uint8Array {
    const g = this.grid;
    const seen = new Uint8Array(g.w * g.h);
    if (g.isWall(from.x, from.y)) return seen;
    const stack = [g.idx(from.x, from.y)];
    seen[stack[0]] = 1;
    while (stack.length > 0) {
      const i = stack.pop() as number;
      const ix = i % g.w;
      const iy = (i / g.w) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) {
        const nx = ix + dx;
        const ny = iy + dy;
        if (!g.inBounds(nx, ny) || g.isWall(nx, ny) || g.isBarredDoor(nx, ny)) continue;
        const j = g.idx(nx, ny);
        if (avoid.has(j) || seen[j]) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    return seen;
  }

  /** A leaf with no other door touching it: the only kind that can carry a bar. */
  private isLoneLeaf(x: number, y: number): boolean {
    const g = this.grid;
    return !g.isDoor(x - 1, y) && !g.isDoor(x + 1, y) && !g.isDoor(x, y - 1) && !g.isDoor(x, y + 1);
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

  /**
   * Doors stand in mouths only: the tile (or the pair of tiles) between a room's floor and the
   * corridor that serves it. The test is geometric, not a guess about the generator — a mouth is
   * a floor tile with room on one side and corridor on the other, and its opening has to end in
   * solid rock on both flanks. That last part is what stops a door appearing where a corridor
   * merely runs past a room, or at an L-bend, or in the middle of a corridor between two rooms.
   *
   * Widths of one become single doors; widths of two are the natural double doors (wide spoke
   * corridors), and a single can widen into a pair by opening the rock beside it.
   */
  private placeDoors(rooms: Room[]): { doors: DoorSpec[]; mouths: Map<number, Mouth> } {
    const placedDoors: DoorSpec[] = [];
    if (rooms.length === 0) return { doors: placedDoors, mouths: new Map() };
    const g = this.grid;
    const W = g.w;
    const H = g.h;

    // 1-based room id per tile, 0 for anything that is not room floor.
    const roomOf = new Int16Array(W * H);
    rooms.forEach((r, i) => {
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
          if (g.inBounds(x, y)) roomOf[g.idx(x, y)] = i + 1;
        }
      }
    });

    const roomAt = (x: number, y: number): number => (g.inBounds(x, y) ? roomOf[g.idx(x, y)] : 0);
    const open = (x: number, y: number): boolean => g.inBounds(x, y) && !g.isWall(x, y);
    const NEIGH4: Array<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

    const mouths = new Map<number, Mouth>();
    for (let y = 2; y < H - 2; y++) {
      for (let x = 2; x < W - 2; x++) {
        if (!open(x, y) || roomAt(x, y) !== 0) continue;
        for (const [ax, ay] of NEIGH4) {
          const room = roomAt(x + ax, y + ay);
          if (room === 0) continue;
          const outX = x - ax;
          const outY = y - ay;
          if (!open(outX, outY) || roomAt(outX, outY) !== 0) continue;
          mouths.set(g.idx(x, y), { x, y, ax, ay, room });
          break;
        }
      }
    }
    if (mouths.size === 0) return { doors: placedDoors, mouths };

    const doorCount = new Map<number, number>();
    /** One door per room at most: each room keeps one mouth plain, so a door is a moment. */
    const MAX_PER_ROOM = 1;
    /** Two doors closer than this read as a doorway sandwich rather than two moments. */
    const MIN_DOOR_GAP = 12;
    const farFromDoors = (tiles: Array<{ x: number; y: number }>): boolean =>
      tiles.every((t) =>
        placedDoors.every((p) => Math.abs(p.x - t.x) + Math.abs(p.y - t.y) >= MIN_DOOR_GAP),
      );

    const put = (m: Mouth): void => {
      // The passage runs along (ax, ay); the leaf lies across it, on the room's side of it.
      g.setDoor(m.x, m.y, m.ay !== 0 ? 'ns' : 'ew', m.ax, m.ay);
      placedDoors.push({ x: m.x, y: m.y, ax: m.ax, ay: m.ay, room: m.room });
      doorCount.set(m.room, (doorCount.get(m.room) ?? 0) + 1);
    };

    /** Open the rock beside a single doorway so it becomes a pair. Returns the second leaf. */
    const widen = (m: Mouth): Mouth | null => {
      const px = m.ay;
      const py = -m.ax;
      for (const side of [1, -1]) {
        const ux = m.x + px * side;
        const uy = m.y + py * side;
        if (!farFromDoors([{ x: m.x, y: m.y }, { x: ux, y: uy }])) continue;
        const rx = ux - m.ax;
        const ry = uy - m.ay;
        if (rx < 2 || ry < 2 || rx >= W - 2 || ry >= H - 2) continue;
        if (!g.isWall(ux, uy) || !g.isWall(rx, ry)) continue;
        if (roomAt(rx, ry) !== 0) continue;
        if (roomAt(ux - m.ax, uy - m.ay) !== m.room) continue;
        // The carved tile must not touch a room, or the pair would open a second one.
        if (NEIGH4.some(([dx, dy]) => roomAt(rx + dx, ry + dy) !== 0)) continue;
        g.setWall(rx, ry, false);
        return { x: ux, y: uy, ax: m.ax, ay: m.ay, room: m.room };
      }
      return null;
    };

    // Group mouths into runs across the passage, so a two-tile opening is read as one doorway.
    const seen = new Uint8Array(W * H);
    for (const m of mouths.values()) {
      if (seen[g.idx(m.x, m.y)]) continue;
      seen[g.idx(m.x, m.y)] = 1;

      const px = m.ay;
      const py = -m.ax;
      const run: Mouth[] = [m];
      for (const step of [1, -1]) {
        let cx = m.x + px * step;
        let cy = m.y + py * step;
        for (;;) {
          const other = g.inBounds(cx, cy) ? mouths.get(g.idx(cx, cy)) : undefined;
          if (!other || other.room !== m.room || other.ax !== m.ax || other.ay !== m.ay) break;
          if (seen[g.idx(cx, cy)]) break;
          seen[g.idx(cx, cy)] = 1;
          if (step > 0) run.push(other);
          else run.unshift(other);
          cx += px * step;
          cy += py * step;
        }
      }

      // A doorway has rock on both flanks; anything else is a wide opening or a passing corridor.
      if (open(run[0].x - px, run[0].y - py)) continue;
      if (open(run[run.length - 1].x + px, run[run.length - 1].y + py)) continue;
      if (run.length > 2) continue;

      // Never a second door facing the first across a thin wall.
      if (run.some((r) => g.isDoor(r.x - r.ax, r.y - r.ay) || g.isDoor(r.x + r.ax, r.y + r.ay))) continue;
      if (run.some((r) => !this.isLoneLeaf(r.x, r.y))) continue;

      if ((doorCount.get(run[0].room) ?? 0) >= MAX_PER_ROOM) continue;

      if (run.length === 2) {
        // Wide mouth: sometimes a pair of leaves, usually left open.
        if (!this.rng.chance(0.45)) continue;
        if (!farFromDoors(run)) continue;
        put(run[0]);
        put(run[1]);
        continue;
      }

      const roll = this.rng.next01();
      if (roll < 0.32) {
        if (!farFromDoors(run)) continue;
        put(run[0]);
        continue;
      }
      if (roll < 0.42) {
        const second = widen(run[0]);
        if (second) {
          put(run[0]);
          put(second);
        }
      }
    }

    return { doors: placedDoors, mouths };
  }

  /**
   * A door has to be the only way into the room it serves, or walking past it is always on the
   * table and the door means nothing. A doorway is a mouth plus rock on both flanks, so the other
   * mouths of that room are the other openings, and they get walled up.
   *
   * Only where the level can afford it. If a corridor runs through the room, sealing its second
   * mouth would cut something else loose; the seal is undone and the door dropped instead, on the
   * grounds that a door separating nothing is worse than no door. A door left with a dead side is
   * dropped the same way, and its room gets its mouths back so nothing is walled up behind a leaf
   * nobody can reach.
   */
  private sealDoorways(doors: DoorSpec[], mouths: Map<number, Mouth>, spawn: { x: number; y: number }): DoorSpec[] {
    const g = this.grid;
    const joined = (): Uint8Array => this.reachableFrom(spawn.x, spawn.y);
    const before = joined();

    const sealedByRoom = new Map<number, Array<{ x: number; y: number }>>();
    for (const room of new Set(doors.map((d) => d.room))) {
      const doorway = new Set(doors.filter((d) => d.room === room).map((d) => g.idx(d.x, d.y)));
      const extras: Array<{ x: number; y: number }> = [];
      for (const m of mouths.values()) {
        if (m.room !== room || doorway.has(g.idx(m.x, m.y))) continue;
        extras.push({ x: m.x, y: m.y });
      }
      if (extras.length === 0) continue;

      for (const e of extras) g.setWall(e.x, e.y, true);
      const sealed = new Set(extras.map((e) => g.idx(e.x, e.y)));
      // Only keep a seal that stranded nothing. A corridor running through the room is a real
      // route, and blocking it to make a door mean something would cost more than the door is worth.
      if (this.stillJoined(before, sealed, spawn)) sealedByRoom.set(room, extras);
      else for (const e of extras) g.setWall(e.x, e.y, false);
    }

    // The seal only works where the level could afford it, and a corridor that runs through a room
    // cannot be sealed at all. So every doorway is also checked directly: wall the leaves, flood
    // from spawn, and ask whether the room behind is still reachable. If it is, the door separates
    // nothing and comes out — an open doorway with no leaf is honest, a door you can stroll past
    // is a lie. Dropping one only puts floor back, so this settles in a pass or two.
    let kept = doors.slice();
    for (let pass = 0; pass < 4; pass++) {
      const openReach = joined();
      const doomed = new Set<number>();
      for (const room of new Set(kept.map((d) => d.room))) {
        const leaves = kept.filter((d) => d.room === room);
        const inside = { x: leaves[0].x + leaves[0].ax, y: leaves[0].y + leaves[0].ay };
        const outside = { x: leaves[0].x - leaves[0].ax, y: leaves[0].y - leaves[0].ay };
        // A face nobody can stand at makes the leaf a fixture that can never open.
        if (openReach[g.idx(inside.x, inside.y)] !== 1 || openReach[g.idx(outside.x, outside.y)] !== 1) {
          doomed.add(room);
          continue;
        }
        const avoid = new Set(leaves.map((d) => g.idx(d.x, d.y)));
        if (this.reachableAvoiding(spawn, avoid)[g.idx(inside.x, inside.y)] === 1) doomed.add(room);
      }
      if (doomed.size === 0) break;
      for (const room of doomed) {
        for (const d of kept) if (d.room === room) g.clearDoor(d.x, d.y);
        for (const m of sealedByRoom.get(room) ?? []) g.setWall(m.x, m.y, false);
        sealedByRoom.delete(room);
      }
      kept = kept.filter((d) => !doomed.has(d.room));
    }

    this.sealedByRoom = sealedByRoom;
    return kept;
  }

  /**
   * A couple of doors are barred on the far side. There is no key to find: the bar is lifted by
   * standing inside the room and taking it off, so a barred door is a shortcut you earn by finding
   * the other way in, not an item that happens to be lying about. If the room behind has no other
   * entrance the bar comes back off, because a bar that seals the only way in is just a wall.
   */
  private barDoors(spawn: { x: number; y: number }, doors: DoorSpec[]): void {
    if (doors.length < 4 || !this.rng.chance(0.6)) return;
    const g = this.grid;

    // Only single leaves: barring one half of a pair would leave the other half open.
    const candidates = doors.filter(
      (d) => Math.abs(d.x - spawn.x) + Math.abs(d.y - spawn.y) >= 14 && this.isLoneLeaf(d.x, d.y),
    );
    if (candidates.length === 0) return;

    for (let i = candidates.length - 1; i > 0; i--) {
      const j = this.rng.int(i + 1);
      const t = candidates[i];
      candidates[i] = candidates[j];
      candidates[j] = t;
    }

    const wanted = this.rng.chance(0.4) ? 2 : 1;
    let barred = 0;
    for (const d of candidates) {
      if (barred >= wanted) break;
      const inside = { x: d.x + d.ax, y: d.y + d.ay };
      g.barDoor(d.x, d.y, d.ax, d.ay);
      let reach = this.reachableFrom(spawn.x, spawn.y, true);

      // A bar needs a second way in or it is a wall, and every doored room now has exactly one
      // way in. So this room gets a second by design: a bar is the one place a door is allowed
      // not to be the only way through, because the shortcut is earned from the inside.
      const spare = this.sealedByRoom.get(d.room) ?? [];
      while (reach[g.idx(inside.x, inside.y)] !== 1 && spare.length > 0) {
        const m = spare.shift() as { x: number; y: number };
        g.setWall(m.x, m.y, false);
        reach = this.reachableFrom(spawn.x, spawn.y, true);
      }

      if (reach[g.idx(inside.x, inside.y)] === 1) barred++;
      else g.unbarDoor(d.x, d.y);
    }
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
    // The drill is two rooms; any more light than this is clutter standing next to the bodies.
    const cap = this.style === 'drill' ? 2 : 12;
    for (const s of spots) {
      if (chosen.length >= cap) break;
      if (s.x === this.player.x && s.y === this.player.y) continue;
      if (this.entities.some((e) => e.alive && e.x === s.x && e.y === s.y)) continue;
      // Keep doorways clear: a prop beside a leaf would read as part of it.
      if (g.isDoor(s.x, s.y)) continue;
      if (g.isDoor(s.x - 1, s.y) || g.isDoor(s.x + 1, s.y) || g.isDoor(s.x, s.y - 1) || g.isDoor(s.x, s.y + 1)) continue;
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
    damage?: number;
    attackCost?: number;
    mass?: number;
    skill?: 'swing' | 'swap';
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
      damage: spec.damage ?? ATTACK.damage,
      attackCost: spec.attackCost ?? ATTACK.cost,
      mass: spec.mass ?? PLAYER_MASS,
      skill: spec.skill ?? 'swing',
      readyAt: 100,
      facing: spec.facing ?? 's',
      faction: spec.faction,
      alive: true,
      glyph: spec.glyph,
      color: spec.color,
      perception: 'unaware',
      lastKnown: null,
      windup: null,
      intent: null,
      flash: 0,
    };
    this.entities.push(e);
    if (e.kind === 'actor') this.scheduler.add(e);
    return e;
  }

  /**
   * One fighter per level, standing somewhere you can reach and cannot see. This replaces the
   * placeholder that sat behind `SPAWN_ENEMIES`: that spawned four tiles east of you without
   * asking about the rock in between, so half the time the "enemy" was inside a wall.
   *
   * Closest unseen, reachable tile at least `minDistance` away, so the fight is met early but is
   * never an ambush on the opening turn.
   */
  private placeBruiser(): Entity | null {
    const g = this.grid;
    const reach = this.reachableFrom(this.player.x, this.player.y);
    let best: { x: number; y: number; d: number } | null = null;

    for (let y = 2; y < g.h - 2; y++) {
      for (let x = 2; x < g.w - 2; x++) {
        if (g.isWall(x, y) || reach[g.idx(x, y)] !== 1) continue;
        if (g.isDoor(x, y)) continue;
        if (g.isVisible(x, y)) continue;
        if (this.entities.some((e) => e.alive && e.x === x && e.y === y)) continue;
        const d = cheb({ x, y }, this.player);
        if (d < BRUISER.minDistance) continue;
        if (!best || d < best.d || (d === best.d && this.rng.chance(0.5))) best = { x, y, d };
      }
    }

    if (!best) return null;
    return this.spawnBruiser(best.x, best.y);
  }

  /** One table entry, one body: a weight class is a row, never a code path. */
  spawnEnemy(def: EnemyDef, x: number, y: number): Entity {
    return this.spawn({
      name: def.name,
      x: Math.max(1, Math.min(this.grid.w - 2, x)),
      y: Math.max(1, Math.min(this.grid.h - 2, y)),
      glyph: def.glyph,
      color: def.color,
      hp: def.hp,
      speed: def.speed,
      energy: def.energy,
      damage: def.damage,
      attackCost: def.cost,
      mass: def.mass,
      skill: def.skill,
      tags: [...def.tags],
      faction: 'goblin',
      facing: 'w',
    });
  }

  spawnBruiser(x = this.player.x + 3, y = this.player.y): Entity {
    return this.spawnEnemy(BRUISER, x, y);
  }

  /**
   * The drill's cast, staged by distance so the weights arrive one at a time: the light body is in
   * the room with you, your own weight is across it at the mouths of the corridors, and the heavy
   * is through the far room. Each one is met where the bump into it can be read.
   */
  private placeDrill(): void {
    // One body to start with: the rung-1 goblin, in the smaller room where it has always stood.
    // Everything else is called in from the console (`spawn runt`, `spawn thug`, `spawn weaver`),
    // so the room stays empty enough to watch one rule do its thing at a time.
    this.spawnEnemy(BRUISER, 35, 11);
  }

  /** Console helper: drop a body of this kind within a few tiles of you. */
  spawnNear(def: EnemyDef): Entity | null {
    for (let i = 0; i < 200; i++) {
      const x = this.player.x + this.rng.int(11) - 5;
      const y = this.player.y + this.rng.int(11) - 5;
      if (this.grid.isWall(x, y) || this.actorAt(x, y)) continue;
      if (cheb({ x, y }, this.player) < 2) continue;
      const e = this.spawnEnemy(def, x, y);
      this.refresh();
      return e;
    }
    return null;
  }

  /** Console helper: a goblin within a few tiles. */
  spawnBruiserNear(): Entity | null {
    return this.spawnNear(BRUISER);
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
        this.bus.emit(
          'damaged',
          e.source,
          t,
          // The verb has to survive the hop or a hammer reads as a strike.
          { amount: total, flanked: Boolean(e.data.flanked), verb: e.data.verb },
          e.depth + 1,
        );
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
        const verb = String(e.data.verb ?? ATTACK.verb3);
        const hp = ` (${t.hp}/${t.maxHp})`;
        if (t === this.player) {
          this.logLine(`${a ? this.The(a) : 'Something'} ${verb} you for ${amount}.${flanked ? ' Flanked.' : ''}${hp}`, 'bad');
        } else if (a === this.player) {
          this.logLine(`You ${ATTACK.verb} the ${t.name} for ${amount}.${flanked ? ' Outside its guard.' : ''}${hp}`, 'good');
        } else {
          this.logLine(`${a ? this.The(a) : 'Something'} ${verb} the ${t.name} for ${amount}.${hp}`, 'info');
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

  /**
   * Repeating the same line back to back tells you nothing the first one didn't. Bumping a
   * wall five times should read as one blocked attempt, not five.
   */
  private logOnce(text: string, tone: Tone = 'muted'): void {
    const last = this.log[this.log.length - 1];
    if (last && last.text === text) return;
    this.logLine(text, tone);
  }

  move(e: Entity, dir: Dir): boolean {
    e.facing = dir;
    const v = DIR_VECTORS[dir];
    return this.moveTo(e, e.x + v.dx, e.y + v.dy, dir);
  }

  moveTo(e: Entity, x: number, y: number, dir: Dir): boolean {
    if (!e.alive) return false;
    if (this.grid.isDoor(x, y) && !this.grid.isOpenDoor(x, y)) {
      // F is the only thing that opens a door. Walking into one just tells you it is there.
      if (e === this.player) {
        this.logOnce(
          this.canWorkDoor(e, x, y) ? 'The door is shut — F opens it.' : 'The door is barred from the far side.',
        );
      }
      return false;
    }
    if (this.grid.isWall(x, y)) {
      this.logOnce(e === this.player ? 'The way is blocked.' : `${this.The(e)} bumps the wall.`);
      return false;
    }
    const body = this.actorAt(x, y);
    // A body is not a wall: weight decides whether it moves or you strike it, and both answers
    // are progress. Standing still is the one outcome this rule is not allowed to produce.
    if (body) return body === e ? false : this.bump(e, body, dir);
    if (e.energy < 100) {
      if (e === this.player) this.logLine('Not enough tempo to move (100).', 'muted');
      return false;
    }
    e.x = x;
    e.y = y;
    e.facing = dir;
    this.spend(e, 100);
    this.bus.emit('moved', e, undefined, { x, y });
    // Every step is logged so the log reads as a trace of the turn: yours in a quieter tone, a
    // creature's only when it lands on lit ground, because the log is allowed to say what the map
    // shows you and nothing else. A walk driven by auto-explore is exempt — it reports itself in
    // one line when it stops, and one line per tile would bury everything else.
    if (e !== this.player) {
      if (this.grid.isVisible(x, y)) this.logLine(`${this.The(e)} steps ${DIR_NAMES[dir]}.`);
    } else if (!this.quietSteps) {
      this.logLine(`You step ${DIR_NAMES[dir]}.`, 'muted');
    }
    this.settle();
    return true;
  }

  /**
   * Where a shove would put the body, or null when there is no floor for it to go to. The answer
   * is a tile rather than a yes, because the caller needs both: the body moves there, and you take
   * the tile it left. Null means the bump falls back to the strike.
   */
  shoveRoom(actor: Entity, body: Entity, dir: Dir = dirFromDelta(body.x - actor.x, body.y - actor.y) ?? 's'): { x: number; y: number } | null {
    const v = DIR_VECTORS[dir];
    const bx = body.x + v.dx;
    const by = body.y + v.dy;
    const room =
      this.grid.inBounds(bx, by) &&
      !this.grid.isWall(bx, by) &&
      !(this.grid.isDoor(bx, by) && !this.grid.isOpenDoor(bx, by)) &&
      !this.actorAt(bx, by);
    return room ? { x: bx, y: by } : null;
  }

  /**
   * Two bodies, one tile. Weight decides which of you moves.
   *
   * Out-massed, you cannot shift it, so the bump becomes your strike. Equal or lighter, it steps
   * back one and you take its tile. A body with nowhere to step cannot be shifted either — and
   * hitting it beats standing still — so that shove falls back to the strike too. A bump that
   * finds no room and nothing to hit refuses, and a refused bump spends nothing: if refusing
   * cost tempo, being refused would be the punishment.
   */
  private bump(actor: Entity, body: Entity, dir: Dir): boolean {
    actor.facing = dir;
    if (actor.mass < body.mass) return this.attack(actor, body);

    const room = this.shoveRoom(actor, body, dir);
    if (!room) return this.attack(actor, body);

    if (actor.energy < 100) {
      if (actor === this.player) this.logLine('Not enough tempo to shoulder past (100).', 'muted');
      return false;
    }

    const bx = room.x;
    const by = room.y;
    const tx = body.x;
    const ty = body.y;
    body.x = bx;
    body.y = by;
    actor.x = tx;
    actor.y = ty;
    this.spend(actor, 100);
    this.logLine(
      actor === this.player
        ? `You shoulder the ${body.name} aside.`
        : `${this.The(actor)} shoulders past the ${body.name}.`,
      'muted',
    );
    this.bus.emit('shoved', actor, body, { x: bx, y: by });
    this.settle();
    return true;
  }

  /** A bar only answers to someone standing on the side the bar is on. */
  private canWorkDoor(e: Entity, x: number, y: number): boolean {
    const inside = this.grid.barredInside(x, y);
    return !inside || (e.x === inside.x && e.y === inside.y);
  }

  /**
   * The door you would work: one you are standing beside, never one across a corner. The front
   * tile of a diagonal facing is diagonal, and at a double door that is the other leaf — which
   * is how pressing F beside one leaf used to work its partner. With two leaves in reach, the
   * one in front of you wins, so the leaf you are looking at is the leaf that moves.
   *
   * The tile under your feet is a doorway too. It ranks after anything you are looking at and
   * before the leaves at your sides, because at a double door a partner leaf beside you would
   * otherwise answer F while the one you are standing in stays open.
   */
  private doorToWork(): { x: number; y: number } | null {
    const p = this.player;
    const v = DIR_VECTORS[p.facing];
    const cardinals: Dir[] = ['n', 'e', 's', 'w'];
    const ahead = cardinals.filter((d) => {
      const n = DIR_VECTORS[d];
      return n.dx * v.dx + n.dy * v.dy > 0;
    });

    const doors: Array<{ x: number; y: number }> = [];
    // The front tile of a diagonal facing is diagonal, and that leaf is the one you are looking at —
    // at a double door the two cardinal leaves flank it, so it has to rank first or F works a
    // partner leaf while the one dead ahead stays shut.
    if (v.dx !== 0 && v.dy !== 0) doors.push({ x: p.x + v.dx, y: p.y + v.dy });
    for (const d of ahead) {
      const n = DIR_VECTORS[d];
      doors.push({ x: p.x + n.dx, y: p.y + n.dy });
    }
    doors.push({ x: p.x, y: p.y });
    for (const d of cardinals.filter((c) => !ahead.includes(c))) {
      const n = DIR_VECTORS[d];
      doors.push({ x: p.x + n.dx, y: p.y + n.dy });
    }

    for (const t of doors) {
      if (this.grid.isDoor(t.x, t.y)) return t;
    }
    return null;
  }

  /**
   * Work a door without walking into it: an open one swings shut, a shut one opens (lifting its
   * bar, if you are on the side the bar is on). Same beat as a step, and nothing moves — you get
   * to see the threshold before committing your body to it.
   */
  workDoor(): boolean {
    if (!this.canPlayerAct()) return false;
    const target = this.doorToWork();
    if (!target) {
      this.logOnce('Nothing to work here.');
      return false;
    }
    return this.grid.isOpenDoor(target.x, target.y)
      ? this.closeDoor(target.x, target.y)
      : this.openDoor(target.x, target.y);
  }

  private closeDoor(x: number, y: number): boolean {
    const p = this.player;
    // Shutting a door never moves you. A doorway you are standing in is still yours to pull to:
    // the leaf swings shut in the frame around you and you keep the side you chose to stand on.
    const standingIn = x === p.x && y === p.y;
    if (!standingIn && this.actorAt(x, y)) {
      this.logOnce('Something is standing in the doorway.');
      return false;
    }
    if (p.energy < 100) {
      this.logLine('Not enough tempo to close the door (100).', 'muted');
      return false;
    }
    if (!this.grid.closeDoorAt(x, y)) return false;
    this.spend(p, 100);
    this.logLine(standingIn ? 'You pull the door shut around you.' : 'You pull the door shut.', 'muted');
    this.settle();
    return true;
  }

  private openDoor(x: number, y: number): boolean {
    const p = this.player;
    const barred = this.grid.isBarredDoor(x, y);
    if (!this.canWorkDoor(p, x, y)) {
      this.logOnce('The door is barred from the far side.');
      return false;
    }
    if (p.energy < 100) {
      this.logLine('Not enough tempo to open the door (100).', 'muted');
      return false;
    }
    if (!this.grid.openDoorAt(x, y)) return false;
    this.spend(p, 100);
    this.logLine(barred ? 'You lift the bar. The door swings open.' : 'You open the door.', 'muted');
    this.settle();
    return true;
  }

  attack(attacker: Entity, target: Entity): boolean {
    if (!attacker.alive || !target.alive) return false;
    if (attacker.energy < attacker.attackCost) return false;
    if (cheb(attacker, target) > 1) return false;
    const d = dirFromDelta(target.x - attacker.x, target.y - attacker.y);
    if (d) attacker.facing = d;
    this.spend(attacker, attacker.attackCost);
    this.bus.emit('attack', attacker, target, { base: attacker.damage });
    this.settle();
    return true;
  }

  /**
   * The tell. The creature stops, locks its facing, and promises its swing to the tile you are on.
   * It pays the deposit now, which leaves it short of its own cost — so the beat you are owed
   * arrives before the swing does, and the swing lands whether you are still there or not.
   */
  private commit(a: Entity): void {
    const d = dirFromDelta(this.player.x - a.x, this.player.y - a.y);
    if (d) a.facing = d;
    // Whatever is in the bank goes into the wind-up. Emptying it is what guarantees the beat: a
    // swing that could be paid out of a saved turn would never be answerable.
    this.spend(a, a.energy);
    // A weaver already outside your guard has nothing to gain from trading, so it hits instead.
    const swap = a.skill === 'swap' && !this.isFlanking(a);
    a.windup = {
      kind: swap ? 'swap' : 'swing',
      x: this.player.x,
      y: this.player.y,
      dir: a.facing,
      damage: swap ? 0 : a.damage,
      owed: WINDUP_LANDING,
    };
    a.readyAt = WINDUP_LANDING;
    this.logLine(
      swap
        ? `${this.The(a)} narrows — it means to trade places with you.`
        : `${this.The(a)} draws back — ${a.damage} on that tile.`,
      'warn',
    );
    this.bus.emit('waited', a);
    this.settle();
  }

  /** The landing: it hits the tile it was promised to, and nothing else. */
  private resolveSwing(a: Entity): void {
    const w = a.windup;
    if (!w) return;
    a.windup = null;
    a.readyAt = 100;
    this.spend(a, Math.min(w.owed, a.energy));
    a.facing = w.dir;

    const victim = this.actorAt(w.x, w.y);
    if (w.kind === 'swap') return this.resolveSwap(a, w, victim);
    if (victim && victim.alive && victim.faction !== a.faction) {
      this.bus.emit('attack', a, victim, { base: w.damage, verb: 'hammers' });
    } else {
      this.logLine(`${this.The(a)} swings at the ground where you stood.`);
      this.bus.emit('swing-missed', a, undefined, { x: w.x, y: w.y });
    }
    this.settle();
  }

  /** True when it is already outside your front arc: trading would only walk it back into it. */
  private isFlanking(a: Entity): boolean {
    const from = dirFromDelta(a.x - this.player.x, a.y - this.player.y);
    return from !== null && !inFrontArc(this.player.facing, from);
  }

  /**
   * The trade landing. Both tiles are occupied by definition, so this asks the map for nothing:
   * it takes the tile it promised and leaves its victim on the tile it came from. Its facing turns
   * to follow, which is why your back is to it — and why the swing after this one is a flank.
   *
   * A body no longer standing beside the promised tile cannot make the trade at all, so a shove or
   * a step away answers it exactly like stepping off a swing.
   */
  private resolveSwap(a: Entity, w: Windup, victim: Entity | null): void {
    if (!victim || !victim.alive || victim === a || victim.faction === a.faction || cheb(a, w) > 1) {
      this.logLine(`${this.The(a)} grabs at the ground where you stood.`);
      this.bus.emit('swing-missed', a, undefined, { x: w.x, y: w.y });
      this.settle();
      return;
    }

    const from = { x: a.x, y: a.y };
    const to = { x: victim.x, y: victim.y };
    a.x = to.x;
    a.y = to.y;
    victim.x = from.x;
    victim.y = from.y;
    a.facing = dirFromDelta(from.x - to.x, from.y - to.y) ?? a.facing;
    this.shake = Math.min(1.2, this.shake + 0.3);
    this.logLine(
      victim === this.player
        ? `${this.The(a)} trades places with you — your back is to it.`
        : `${this.The(a)} trades places with the ${victim.name}.`,
      'warn',
    );
    this.bus.emit('swapped', a, victim, { x: a.x, y: a.y });
    this.settle();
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
      // Two different memories: `seenAt` is where you saw it, `lastKnown` is where it saw you.
      if (this.grid.isVisible(e.x, e.y)) e.seenAt = { x: e.x, y: e.y };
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
    // A committed swing is a promise about a tile, and it stays on the board even if you break
    // sight of it: a tell you can lose is not a tell.
    if (e.windup) {
      return e.windup.kind === 'swap'
        ? { type: 'swap', x: e.windup.x, y: e.windup.y }
        : { type: 'attack', x: e.windup.x, y: e.windup.y, damage: e.windup.damage };
    }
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
      // It has no way to work a door, so a shut one is a wall to it. Aiming at one also starved
      // the scheduler: a refused step spends nothing, so the creature stayed ready for ever and
      // nobody else was ever granted tempo.
      if (this.grid.isDoor(c.x, c.y) && !this.grid.isOpenDoor(c.x, c.y)) continue;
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
        // A beat ends the moment the turn comes back to you: everything logged between two
        // handovers is one action of yours and the world's answer to it.
        this.beat++;
        return;
      }
      if (!a.alive) continue;
      this.actAI(a);
      if (this.gameOver) return;
    }
  }

  private actAI(a: Entity): void {
    // Its whole turn is the swing once it has committed: no stepping, no re-facing, no chasing.
    if (a.windup) return void this.resolveSwing(a);

    if (a.perception === 'engaged') {
      if (cheb(a, this.player) <= 1) {
        if (a.energy >= MIN_COST) return void this.commit(a);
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
      const shutDoor = this.grid.isDoor(nx, ny) && !this.grid.isOpenDoor(nx, ny);
      if (!this.grid.isWall(nx, ny) && !this.actorAt(nx, ny) && !shutDoor) {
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
    const bonus = flanked ? Math.max(1, Math.ceil(attacker.damage * 0.4)) : 0;
    const total = attacker.damage + bonus;
    const hpAfter = Math.max(0, target.hp - total);
    return {
      base: attacker.damage,
      bonus,
      total,
      flanked,
      cost: attacker.attackCost,
      affordable: attacker.energy >= attacker.attackCost,
      targetHpAfter: hpAfter,
      kill: hpAfter === 0,
    };
  }

  /**
   * What it can do to you from where it stands. A committed swing is already promised to a tile,
   * so it answers with the price of that tile rather than with "something adjacent".
   */
  counterOf(
    target: Entity,
  ): { damage: number; cost: number; committed: boolean; swap: boolean; aim: { x: number; y: number } | null } | null {
    if (!target.alive || target.faction === 'player') return null;
    if (target.windup) {
      return {
        damage: target.windup.damage,
        cost: target.windup.owed,
        committed: true,
        swap: target.windup.kind === 'swap',
        aim: { x: target.windup.x, y: target.windup.y },
      };
    }
    if (cheb(target, this.player) > 1) return null;
    return { damage: target.damage, cost: target.attackCost, committed: false, swap: false, aim: null };
  }

  // ---------------------------------------------------------------- persistence

  /**
   * A world as data. The dungeon is not in here: it comes back from the seed, so a save only has
   * to carry what happened since the room was carved.
   */
  saveState(): WorldState {
    const g = this.grid;
    const doors: DoorState[] = [];
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        const axis = g.doorAt(x, y);
        if (!axis) continue;
        const inside = g.doorInside(x, y);
        doors.push({
          x,
          y,
          axis,
          open: g.isOpenDoor(x, y),
          barred: g.isBarredDoor(x, y),
          ix: inside?.x ?? 0,
          iy: inside?.y ?? 0,
        });
      }
    }

    let explored = '';
    for (let i = 0; i < g.explored.length; i++) {
      explored += g.explored[i].toString(16).padStart(2, '0');
    }

    return {
      seed: this.seed,
      style: this.style,
      turn: this.turn,
      beat: this.beat,
      subticks: this.scheduler.subticks,
      rng: this.rng.state32,
      logSeq: this.logSeq,
      nextId: this.nextId,
      player: this.player.id,
      entities: this.entities.map(entityState),
      doors,
      explored,
      log: this.log.map((l) => ({ ...l })),
    };
  }

  /**
   * Rebuild from a seed, then lay the saved history over the top. Doors and explored tiles are
   * applied after the rebuild because the same seed carves the same room, so tile for tile these
   * land where they were. Anything the save cannot place is simply left as the fresh room has it.
   */
  loadState(s: WorldState): void {
    this.reset(s.seed, s.style);
    const g = this.grid;

    for (const d of s.doors) {
      if (!g.inBounds(d.x, d.y)) continue;
      g.setDoor(d.x, d.y, d.axis, d.ix, d.iy);
      if (d.barred) g.barDoor(d.x, d.y, d.ix, d.iy);
      else if (d.open) g.openDoorAt(d.x, d.y);
    }

    for (let i = 0; i < g.explored.length; i++) {
      g.explored[i] = parseInt(s.explored.slice(i * 2, i * 2 + 2), 16) || 0;
    }

    this.entities = s.entities.map(entityFromState);
    this.player = this.entities.find((e) => e.id === s.player) ?? this.entities.find((e) => e.faction === 'player') ?? this.player;
    this.scheduler.actors = [];
    for (const e of this.entities) if (e.kind === 'actor' && e.alive) this.scheduler.add(e);

    this.scheduler.subticks = s.subticks;
    this.rng.state32 = s.rng;
    this.logSeq = s.logSeq;
    this.nextId = s.nextId;
    this.turn = s.turn;
    this.beat = s.beat;
    this.log = s.log;
    this.gameOver = !this.player.alive;
    // A save is taken between turns, so the delver is the one owed the next action.
    this.current = this.player;
    this.refresh();
  }

  // ---------------------------------------------------------------- log

  logLine(text: string, tone: Tone = 'info'): void {
    this.log.push({ id: this.logSeq++, text, tone, beat: this.beat });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
  }

  The(e: Entity): string {
    return e === this.player ? 'You' : `The ${e.name}`;
  }
}
