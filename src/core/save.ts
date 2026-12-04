import { DUNGEON_STYLES, type DungeonStyle, type World, type WorldState } from './world';

/**
 * Bump this whenever the world generator or the shape of `Entity` changes. An older save is then
 * discarded rather than loaded into a game that no longer means the same thing by it.
 */
export const SAVE_VERSION = 1;

/** localStorage key. Versioned, so a future format cannot collide with this one. */
export const STORAGE_KEY = 'delver.save.v1';

/** GET: the committed file. POST: written by the dev server, which is the only side that can. */
export const SAVE_URL = '/save.json';
export const SAVE_POST = '/api/save';

export interface Settings {
  minimap: boolean;
  /** Milliseconds between auto-explore steps. */
  autoStepMs: number;
  /** How many lines of log to show. */
  logLines: number;
}

export const DEFAULT_SETTINGS: Settings = { minimap: true, autoStepMs: 45, logLines: 160 };

export interface SaveFile {
  version: number;
  /** Increments on every write, so two copies of the save can be ordered. */
  rev: number;
  savedAt: number;
  settings: Settings;
  world: WorldState;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const num = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;

/**
 * Settings arrive from anywhere — a hand-edited file, an old version, a corrupt string — so every
 * field is coerced and clamped on its own. One bad value costs that value, never the screen.
 */
export function coerceSettings(raw: unknown): Settings {
  const o = isObject(raw) ? raw : {};
  return {
    minimap: typeof o.minimap === 'boolean' ? o.minimap : DEFAULT_SETTINGS.minimap,
    autoStepMs: num(o.autoStepMs, 10, 200, DEFAULT_SETTINGS.autoStepMs),
    logLines: num(o.logLines, 40, 300, DEFAULT_SETTINGS.logLines),
  };
}

/**
 * The only gate between a file and the game. Anything that is not recognisably a save of this
 * exact version is not a save: no partial loads, no guessing at a half-written file.
 */
export function validSave(raw: unknown): SaveFile | null {
  if (!isObject(raw)) return null;
  if (raw.version !== SAVE_VERSION) return null;
  if (typeof raw.rev !== 'number' || !Number.isFinite(raw.rev)) return null;
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt)) return null;

  const w = raw.world;
  if (!isObject(w)) return null;
  if (typeof w.seed !== 'number' || !Number.isFinite(w.seed)) return null;
  if (typeof w.style !== 'string' || !DUNGEON_STYLES.includes(w.style as DungeonStyle)) return null;
  if (!Array.isArray(w.entities) || w.entities.length === 0) return null;
  if (!w.entities.every((e) => isObject(e) && typeof e.x === 'number' && typeof e.y === 'number' && typeof e.hp === 'number')) {
    return null;
  }
  if (typeof w.player !== 'number') return null;
  if (!Array.isArray(w.doors)) return null;
  if (typeof w.explored !== 'string') return null;
  if (!Array.isArray(w.log)) return null;

  return {
    version: SAVE_VERSION,
    rev: raw.rev,
    savedAt: raw.savedAt,
    settings: coerceSettings(raw.settings),
    world: w as unknown as WorldState,
  };
}

export function parseSave(text: string | null): SaveFile | null {
  if (!text) return null;
  try {
    return validSave(JSON.parse(text));
  } catch {
    return null;
  }
}

export function readLocal(): SaveFile | null {
  try {
    return parseSave(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeLocal(save: SaveFile): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(save));
  } catch {
    // Full or blocked. The run is still in memory; losing the mirror is not worth a crash.
  }
}

/** The committed save, if this build is being served by something that has one. */
export async function readRepo(): Promise<SaveFile | null> {
  try {
    const res = await fetch(SAVE_URL, { cache: 'no-store' });
    if (!res.ok) return null;
    return parseSave(await res.text());
  } catch {
    return null;
  }
}

/** Hand the save to the dev server, which writes `save.json` for git to pick up. */
export function pushRepo(save: SaveFile): void {
  try {
    void fetch(SAVE_POST, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(save),
    });
  } catch {
    // A static build has no writer. localStorage is the save there.
  }
}

export function capture(world: World, settings: Settings, rev: number): SaveFile {
  return {
    version: SAVE_VERSION,
    rev,
    savedAt: Date.now(),
    settings: { ...settings },
    world: world.saveState(),
  };
}

/** Two copies of the same run: the later write wins, and a tie goes to the newer clock. */
export function later(a: SaveFile | null, b: SaveFile | null): SaveFile | null {
  if (!a) return b;
  if (!b) return a;
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  return a.savedAt >= b.savedAt ? a : b;
}
