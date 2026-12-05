export type Dir = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';
export type Perception = 'unaware' | 'suspicious' | 'tracking' | 'engaged';
export type Faction = 'player' | 'goblin' | 'neutral';
export type EntityKind = 'actor' | 'prop';

export const DIR_ORDER: Dir[] = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];

export const DIR_VECTORS: Record<Dir, { dx: number; dy: number }> = {
  n: { dx: 0, dy: -1 },
  ne: { dx: 1, dy: -1 },
  e: { dx: 1, dy: 0 },
  se: { dx: 1, dy: 1 },
  s: { dx: 0, dy: 1 },
  sw: { dx: -1, dy: 1 },
  w: { dx: -1, dy: 0 },
  nw: { dx: -1, dy: -1 },
};

/** The direction as the log would say it. */
export const DIR_NAMES: Record<Dir, string> = {
  n: 'north',
  ne: 'north-east',
  e: 'east',
  se: 'south-east',
  s: 'south',
  sw: 'south-west',
  w: 'west',
  nw: 'north-west',
};

export function dirFromDelta(dx: number, dy: number): Dir | null {
  const sx = Math.sign(dx);
  const sy = Math.sign(dy);
  for (const d of DIR_ORDER) {
    const v = DIR_VECTORS[d];
    if (v.dx === sx && v.dy === sy) return d;
  }
  return null;
}

/** The three directions a creature is guarding: its facing plus the two adjacent to it. */
export function frontArc(facing: Dir): Dir[] {
  const i = DIR_ORDER.indexOf(facing);
  return [DIR_ORDER[(i + 7) % 8], DIR_ORDER[i], DIR_ORDER[(i + 1) % 8]];
}

export function inFrontArc(facing: Dir, from: Dir): boolean {
  return frontArc(facing).includes(from);
}

export type Intent =
  | { type: 'attack'; x: number; y: number; damage: number }
  /** A trade promised to a tile: the price is your position, not your vitality. */
  | { type: 'swap'; x: number; y: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'wait'; x: number; y: number };

/**
 * A heavy swing paid in two beats: the deposit when the creature commits, the landing on its next
 * turn. The tile is captured at commit and never follows you — that gap is the whole fight.
 */
export interface Windup {
  /** 'swing' hits the tile; 'swap' trades places with whoever is standing on it. */
  kind: 'swing' | 'swap';
  x: number;
  y: number;
  dir: Dir;
  damage: number;
  /** Tempo still owed before the swing lands. */
  owed: number;
}

export interface Entity {
  id: number;
  kind: EntityKind;
  name: string;
  tags: Set<string>;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  /** Tempo bank. Actions cost from this; the scheduler tops it up. 100 = one standard turn. */
  energy: number;
  /** Speed as a percentage of normal (100 = normal). */
  speed: number;
  /** Damage of this creature's own attack. Not the player's verb. */
  damage: number;
  /** Tempo its attack costs, which for a banked swing is more than one turn. */
  attackCost: number;
  /** What it commits to once it has you in reach: a promised hit, or a trade of tiles. */
  skill: 'swing' | 'swap';
  /**
   * Weight class: 1 light, 2 medium, 3 heavy. Only decides who shifts whom when two bodies want
   * the same tile — it is a comparison between two things, never a stat with its own effects.
   */
  mass: number;
  /** Set while a heavy swing is promised to a tile. Facing is locked for as long as it is set. */
  windup: Windup | null;
  /** Tempo this actor needs before the scheduler offers it a turn. Raised to bank for a big action. */
  readyAt: number;
  facing: Dir;
  faction: Faction;
  alive: boolean;
  glyph: string;
  color: string;
  perception: Perception;
  /** Where the enemy last saw the player, so it can chase. */
  lastKnown: { x: number; y: number } | null;
  /** Where the player last saw the enemy. Memory for the map, never a live position. */
  seenAt?: { x: number; y: number } | null;
  intent: Intent | null;
  flash: number;
}

export interface GameEvent {
  type: string;
  source?: Entity;
  target?: Entity;
  data: Record<string, number | string | boolean | undefined>;
  seq: number;
  depth: number;
}
