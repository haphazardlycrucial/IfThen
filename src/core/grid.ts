export const FLOOR = 0;
export const WALL = 1;

/**
 * A door is not a wall: it sits in a gap and can be opened. It is stored beside the tiles
 * rather than in them because a closed door is opaque and solid while still being floor you
 * intend to walk through, and the explorers have to treat it as passable but unseen-past.
 * 'ns' = the passage runs north-south, so the leaf lies across it.
 */
export type DoorAxis = 'ns' | 'ew';
const NO_DOOR = 0;
const DOOR_NS = 1;
const DOOR_EW = 2;

export class Grid {
  readonly w: number;
  readonly h: number;
  private tiles: Uint8Array;
  private doorAxis: Uint8Array;
  /** 0 = closed, 1 = open, 2 = locked. */
  private doorState: Uint8Array;
  /** Unit vector from a door toward the room it serves, and the side its bar can be worked from. */
  private doorInsideX: Int8Array;
  private doorInsideY: Int8Array;
  visible: Uint8Array;
  explored: Uint8Array;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.tiles = new Uint8Array(w * h);
    this.doorAxis = new Uint8Array(w * h);
    this.doorState = new Uint8Array(w * h);
    this.doorInsideX = new Int8Array(w * h);
    this.doorInsideY = new Int8Array(w * h);
    this.visible = new Uint8Array(w * h);
    this.explored = new Uint8Array(w * h);
  }

  idx(x: number, y: number): number {
    return y * this.w + x;
  }

  inBounds(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.w && y < this.h;
  }

  isWall(x: number, y: number): boolean {
    if (!this.inBounds(x, y)) return true;
    return this.tiles[this.idx(x, y)] === WALL;
  }

  setWall(x: number, y: number, wall = true): void {
    if (!this.inBounds(x, y)) return;
    this.tiles[this.idx(x, y)] = wall ? WALL : FLOOR;
  }

  fill(wall: boolean): void {
    this.tiles.fill(wall ? WALL : FLOOR);
  }

  // ------------------------------------------------------------------ doors

  /**
   * `insideX, insideY` is the unit vector toward the room the door serves. The leaf hangs on the
   * room's side of its tile, so its face sits in the wall line rather than sunk in the gap.
   */
  setDoor(x: number, y: number, axis: DoorAxis, insideX = 0, insideY = 0): void {
    if (!this.inBounds(x, y)) return;
    const i = this.idx(x, y);
    this.doorAxis[i] = axis === 'ns' ? DOOR_NS : DOOR_EW;
    this.doorState[i] = 0;
    this.doorInsideX[i] = insideX;
    this.doorInsideY[i] = insideY;
  }

  /** Which side of the leaf the room is on, as a unit vector. Null when it was never recorded. */
  doorInside(x: number, y: number): { x: number; y: number } | null {
    if (!this.isDoor(x, y)) return null;
    const i = this.idx(x, y);
    const dx = this.doorInsideX[i];
    const dy = this.doorInsideY[i];
    if (dx === 0 && dy === 0) return null;
    return { x: dx, y: dy };
  }

  /**
   * Barred on the far side: it only opens for someone already standing on that side. No key,
   * no item — the obstacle is the bar itself, which is a reason to find the other way in.
   */
  barDoor(x: number, y: number, insideX: number, insideY: number): void {
    if (!this.isDoor(x, y)) return;
    const i = this.idx(x, y);
    this.doorState[i] = 2;
    this.doorInsideX[i] = insideX;
    this.doorInsideY[i] = insideY;
  }

  unbarDoor(x: number, y: number): void {
    if (!this.isBarredDoor(x, y)) return;
    this.doorState[this.idx(x, y)] = 0;
  }

  /** The tile you have to be standing on to lift the bar. */
  barredInside(x: number, y: number): { x: number; y: number } | null {
    if (!this.isBarredDoor(x, y)) return null;
    const i = this.idx(x, y);
    return { x: x + this.doorInsideX[i], y: y + this.doorInsideY[i] };
  }

  doorAt(x: number, y: number): DoorAxis | null {
    if (!this.inBounds(x, y)) return null;
    const v = this.doorAxis[this.idx(x, y)];
    return v === NO_DOOR ? null : v === DOOR_NS ? 'ns' : 'ew';
  }

  isDoor(x: number, y: number): boolean {
    return this.doorAt(x, y) !== null;
  }

  isClosedDoor(x: number, y: number): boolean {
    return this.isDoor(x, y) && this.doorState[this.idx(x, y)] === 0;
  }

  isBarredDoor(x: number, y: number): boolean {
    return this.isDoor(x, y) && this.doorState[this.idx(x, y)] === 2;
  }

  isOpenDoor(x: number, y: number): boolean {
    return this.isDoor(x, y) && this.doorState[this.idx(x, y)] === 1;
  }

  /** Swings the leaf. Whether you are allowed to is the world's call, not the grid's. */
  openDoorAt(x: number, y: number): boolean {
    if (!this.isDoor(x, y) || this.isOpenDoor(x, y)) return false;
    // The inside vector stays: the leaf still hangs on the room's side of the threshold.
    this.doorState[this.idx(x, y)] = 1;
    return true;
  }

  /** Takes a door out of a doorway: the tile is plain floor again, no frame, no leaf. */
  clearDoor(x: number, y: number): void {
    if (!this.isDoor(x, y)) return;
    const i = this.idx(x, y);
    this.doorAxis[i] = NO_DOOR;
    this.doorState[i] = 0;
    this.doorInsideX[i] = 0;
    this.doorInsideY[i] = 0;
  }

  /** Swings the leaf shut. A shut door is solid and opaque again from that moment. */
  closeDoorAt(x: number, y: number): boolean {
    if (!this.isOpenDoor(x, y)) return false;
    this.doorState[this.idx(x, y)] = 0;
    return true;
  }

  /** Solid to the eye and to the foot. An open door is just floor with a frame. */
  blocksSight(x: number, y: number): boolean {
    return this.isWall(x, y) || (this.isDoor(x, y) && !this.isOpenDoor(x, y));
  }

  isVisible(x: number, y: number): boolean {
    return this.inBounds(x, y) && this.visible[this.idx(x, y)] === 1;
  }

  isExplored(x: number, y: number): boolean {
    return this.inBounds(x, y) && this.explored[this.idx(x, y)] === 1;
  }

  /** Bresenham sight line. Walls and closed doors block; the endpoints do not. */
  lineOfSight(x0: number, y0: number, x1: number, y1: number): boolean {
    let x = x0;
    let y = y0;
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    let guard = 0;

    while (guard++ < 512) {
      if (x === x1 && y === y1) return true;
      const isOrigin = x === x0 && y === y0;
      if (!isOrigin && this.blocksSight(x, y)) return false;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        x += sx;
      }
      if (e2 < dx) {
        err += dx;
        y += sy;
      }
    }
    return false;
  }

  computeFov(ox: number, oy: number, radius: number): void {
    this.visible.fill(0);
    const r2 = radius * radius;
    for (let y = oy - radius; y <= oy + radius; y++) {
      for (let x = ox - radius; x <= ox + radius; x++) {
        if (!this.inBounds(x, y)) continue;
        const dx = x - ox;
        const dy = y - oy;
        if (dx * dx + dy * dy > r2) continue;
        if (!this.lineOfSight(ox, oy, x, y)) continue;
        const i = this.idx(x, y);
        this.visible[i] = 1;
        this.explored[i] = 1;
      }
    }
  }

  clearSeen(): void {
    this.visible.fill(0);
    this.explored.fill(0);
  }
}
