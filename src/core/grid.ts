export const FLOOR = 0;
export const WALL = 1;

export class Grid {
  readonly w: number;
  readonly h: number;
  private tiles: Uint8Array;
  visible: Uint8Array;
  explored: Uint8Array;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.tiles = new Uint8Array(w * h);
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

  isVisible(x: number, y: number): boolean {
    return this.inBounds(x, y) && this.visible[this.idx(x, y)] === 1;
  }

  isExplored(x: number, y: number): boolean {
    return this.inBounds(x, y) && this.explored[this.idx(x, y)] === 1;
  }

  /** Bresenham sight line. Walls block; the endpoints do not. */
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
      if (!isOrigin && this.isWall(x, y)) return false;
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
