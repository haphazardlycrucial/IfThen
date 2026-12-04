import { DIR_VECTORS } from '../core/types';
import type { Grid } from '../core/grid';
import type { World } from '../core/world';

export interface ViewState {
  hover: { x: number; y: number } | null;
  /** The tile picked by clicking. Drawn in a warmer colour than the hover ring, and it stays. */
  select: { x: number; y: number } | null;
}

const FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const MIN_TILE = 22;
const MAX_TILE = 48;
/** Fixed zoom; the camera follows the player instead of squeezing the whole dungeon in. */
const ZOOM = 48;

/** Minimap box, bottom-right of the stage. One source pixel per dungeon tile. */
const MAP_PAD = 14;
const MAP_MAX_W = 228;
const MAP_MAX_H = 172;

/** Materials at full light. Light only multiplies these down. */
const FLOOR = '#a89b89';
const WALL = '#6f6659';
const WALL_CAP = 'rgba(255, 240, 214, 0.30)';

/** How known a tile is, before blurring: what you can see, what you remember, what you don't. */
const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/**
 * Where a door leaf hangs along its passage: on the room-side edge of the tile, so its face sits
 * in the wall line instead of a slab sunk in the middle of the gap. Centred when the side is
 * unknown.
 */
const seatLeaf = (origin: number, tile: number, thick: number, side: number): number =>
  side > 0 ? origin + tile - thick : side < 0 ? origin : origin + (tile - thick) / 2;

const KNOWN_VISIBLE = 1;
const KNOWN_MEMORY = 0.7;
/** Fraction of a tile's occlusion sampled per light ray, for a soft penumbra. */
const OCCLUSION_SAMPLES: Array<[number, number]> = [
  [0.5, 0.5],
  [0.3, 0.3],
  [0.7, 0.3],
  [0.3, 0.7],
  [0.7, 0.7],
];

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private ox = 0;
  private oy = 0;
  private ts = 34;

  /** Per-tile light, after blurring. Smooth by construction, so upscaling stays smooth. */
  private shade = new Float32Array(0);
  private warm = new Float32Array(0);
  /** 1 where visible, 0.7 where remembered, 0 where never seen. Blurred before it gates. */
  private known = new Float32Array(0);
  /** How much of each tile a light can see, 0..1. This is the only thing that gets blurred. */
  private occl = new Float32Array(0);
  private lightVersion = -1;

  private shadeCanvas = document.createElement('canvas');
  private warmCanvas = document.createElement('canvas');

  /** One pixel per tile, upscaled. Rebuilt only when the world changes. */
  private mapCanvas = document.createElement('canvas');
  private mapCtx: CanvasRenderingContext2D | null = null;
  private mapKey = '';
  /** `m` hides it; nothing on it is knowledge you were not given. */
  showMap = true;

  constructor(private canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas context unavailable');
    this.ctx = ctx;
    this.resize();
  }

  resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth || 900;
    const h = this.canvas.clientHeight || 600;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.lightVersion = -1;
  }

  tileAt(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const x = Math.floor((clientX - rect.left - this.ox) / this.ts);
    const y = Math.floor((clientY - rect.top - this.oy) / this.ts);
    return { x, y };
  }

  draw(world: World, view: ViewState): void {
    const { ctx } = this;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#070a0e';
    ctx.fillRect(0, 0, w, h);

    const ts = Math.max(MIN_TILE, Math.min(MAX_TILE, ZOOM));
    this.ts = ts;

    const gw = world.grid.w * ts;
    const gh = world.grid.h * ts;

    // Camera: keep the delver centred, but never scroll past the dungeon's edge.
    const centred = { x: Math.round(w / 2 - (world.player.x + 0.5) * ts), y: Math.round(h / 2 - (world.player.y + 0.5) * ts) };
    const ox = gw <= w ? Math.round((w - gw) / 2) : Math.min(0, Math.max(w - gw, centred.x));
    const oy = gh <= h ? Math.round((h - gh) / 2) : Math.min(0, Math.max(h - gh, centred.y));
    this.ox = ox;
    this.oy = oy;

    // Light is expensive-ish (occlusion rays), so it's rebuilt only when the world changes.
    if (this.lightVersion !== world.version) {
      this.computeLight(world);
      this.lightVersion = world.version;
    }

    const shake = world.shake;
    const sx = shake > 0.02 ? (Math.random() * 2 - 1) * shake * 4 : 0;
    const sy = shake > 0.02 ? (Math.random() * 2 - 1) * shake * 4 : 0;

    ctx.save();
    ctx.translate(ox + sx, oy + sy);
    ctx.beginPath();
    ctx.rect(0, 0, gw, gh);
    ctx.clip();

    this.drawSurface(world);
    this.drawDoors(world);
    this.drawLight(world);
    this.drawLastKnown(world);
    this.drawHover(world, view);
    this.drawIntents(world, view);
    this.drawEntities(world, view);

    ctx.restore();

    ctx.strokeStyle = '#16222e';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, oy + 0.5, gw - 1, gh - 1);

    this.drawMinimap(world, w, h);
  }

  toggleMap(): boolean {
    this.showMap = !this.showMap;
    return this.showMap;
  }

  // ------------------------------------------------------------------ light

  /** Fraction of five rays from a light to a tile that get through. 0..1, not 0 or 1. */
  private clearFraction(g: Grid, sx: number, sy: number, tx: number, ty: number): number {
    const ox = sx + 0.5;
    const oy = sy + 0.5;
    let clear = 0;

    for (const [fx, fy] of OCCLUSION_SAMPLES) {
      const dx = tx + fx - ox;
      const dy = ty + fy - oy;
      const steps = Math.ceil(Math.hypot(dx, dy) * 3);
      let blocked = false;
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const x = Math.floor(ox + dx * t);
        const y = Math.floor(oy + dy * t);
        if (x === sx && y === sy) continue;
        if (g.blocksSight(x, y)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) clear++;
    }
    return clear / OCCLUSION_SAMPLES.length;
  }

  private computeLight(world: World): void {
    const g = world.grid;
    const n = g.w * g.h;
    if (this.shade.length !== n) {
      this.shade = new Float32Array(n);
      this.warm = new Float32Array(n);
      this.known = new Float32Array(n);
      this.occl = new Float32Array(n);
    }

    const level = new Float32Array(n);
    const glow = new Float32Array(n);
    const weight = new Float32Array(n);
    const seenSum = new Float32Array(n);

    const add = (cx: number, cy: number, radius: number, strength: number, warmth: number): void => {
      // radius may be fractional (falloff), but the loop bounds must stay integers.
      const reach = Math.ceil(radius);
      for (let y = cy - reach; y <= cy + reach; y++) {
        for (let x = cx - reach; x <= cx + reach; x++) {
          if (!g.inBounds(x, y)) continue;
          const d = Math.hypot(x - cx, y - cy);
          if (d > radius) continue;
          const f = Math.pow(1 - d / radius, 1.4);
          const seen = this.clearFraction(g, cx, cy, x, y);
          const i = g.idx(x, y);
          level[i] += strength * f;
          weight[i] += f;
          seenSum[i] += f * seen;
          if (warmth > 0) glow[i] += warmth * f * seen;
        }
      }
    };

    add(world.player.x, world.player.y, 10.5, 1.9, 0.3);
    for (const e of world.entities) {
      if (e.kind !== 'prop' || !e.alive || !e.tags.has('bright')) continue;
      add(e.x, e.y, 7, 1.25, 0.8);
    }

    for (let i = 0; i < n; i++) {
      const x = i % g.w;
      const y = (i / g.w) | 0;
      // Only occlusion is blurred. The distance falloff stays analytic, so the pool keeps
      // a bright core instead of dissolving into haze.
      this.occl[i] = weight[i] > 0 ? seenSum[i] / weight[i] : 1;
      this.known[i] = g.isVisible(x, y) || world.debug.reveal
        ? KNOWN_VISIBLE
        : g.isExplored(x, y)
          ? KNOWN_MEMORY
          : 0;
    }

    this.blurField(this.occl, g.w, g.h);
    this.blurField(this.known, g.w, g.h);
    this.blurField(glow, g.w, g.h);

    // Gate AFTER blurring: undiscovered ground goes truly black, but the edge stays a
    // gradient because the mask that gates it was blurred first.
    for (let i = 0; i < n; i++) {
      const gate = smoothstep(0.35, 0.85, this.known[i]);
      const lit = Math.min(1, level[i] * this.occl[i]);
      this.shade[i] = Math.min(1, (0.14 + 0.92 * lit) * gate);
      this.warm[i] = glow[i] * gate;
    }
  }

  /** Separable [1 2 1] blur: turns the tile mask into a gradient, so edges slide rather than snap. */
  private blurField(field: Float32Array, w: number, h: number): void {
    const tmp = new Float32Array(field.length);
    for (let pass = 0; pass < 1; pass++) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const c = y * w + x;
          const l = y * w + Math.max(0, x - 1);
          const r = y * w + Math.min(w - 1, x + 1);
          tmp[c] = (field[l] + field[c] * 2 + field[r]) * 0.25;
        }
      }
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const c = y * w + x;
          const u = Math.max(0, y - 1) * w + x;
          const d = Math.min(h - 1, y + 1) * w + x;
          field[c] = (tmp[u] + tmp[c] * 2 + tmp[d]) * 0.25;
        }
      }
    }
  }

  // ------------------------------------------------------------------ surface

  /** The tiles the camera can actually show; the grid is far bigger than the stage. */
  private visibleBounds(g: Grid): { x0: number; x1: number; y0: number; y1: number } {
    const ts = this.ts;
    const vw = this.canvas.clientWidth;
    const vh = this.canvas.clientHeight;
    return {
      x0: Math.max(0, Math.floor(-this.ox / ts) - 1),
      x1: Math.min(g.w - 1, Math.ceil((vw - this.ox) / ts) + 1),
      y0: Math.max(0, Math.floor(-this.oy / ts) - 1),
      y1: Math.min(g.h - 1, Math.ceil((vh - this.oy) / ts) + 1),
    };
  }

  /**
   * The floor is one solid fill for the whole room. Fog and light are not painted here
   * at all — the blurred field in drawLight decides what is visible, so no edge in this
   * layer can ever look like a tile.
   */
  private drawSurface(world: World): void {
    const { ctx, ts } = this;
    const g = world.grid;

    ctx.fillStyle = FLOOR;
    ctx.fillRect(0, 0, g.w * ts, g.h * ts);

    const { x0, x1, y0, y1 } = this.visibleBounds(g);

    ctx.beginPath();
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (g.isWall(x, y)) ctx.rect(x * ts, y * ts, ts, ts);
      }
    }
    ctx.fillStyle = WALL;
    ctx.fill();

    // Only exposed faces get a lit cap and a base shadow. Capping every wall tile
    // stripes the solid rock, which is what made it look like a grid.
    const capH = Math.max(2, Math.round(ts * 0.1));
    const baseH = Math.max(2, Math.round(ts * 0.06));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (!g.isWall(x, y)) continue;
        if (!g.isWall(x, y - 1)) {
          ctx.fillStyle = WALL_CAP;
          ctx.fillRect(x * ts, y * ts, ts, capH);
        }
        if (!g.isWall(x, y + 1)) {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
          ctx.fillRect(x * ts, y * ts + ts - baseH, ts, baseH);
        }
      }
    }
  }

  /**
   * Doors sit on the surface, before the light multiply, so a lit doorway is lit like the floor
   * around it. A leaf lies across its passage: east-west passage, north-south bar.
   */
  private drawDoors(world: World): void {
    const { ctx, ts } = this;
    const g = world.grid;
    const { x0, x1, y0, y1 } = this.visibleBounds(g);

    const thick = Math.max(4, Math.round(ts * 0.28));
    const jamb = Math.max(3, Math.round(ts * 0.16));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const axis = g.doorAt(x, y);
        if (!axis) continue;

        const px = x * ts;
        const py = y * ts;
        const bar = axis === 'ew';
        // A doorway is a threshold, not floor. Without a sill the bare stretch between you and a
        // leaf reads as another empty tile, which is how a door looks a tile further off than it is.
        ctx.fillStyle = 'rgba(26, 20, 13, 0.55)';
        ctx.fillRect(px, py, ts, ts);
        const side = g.doorInside(x, y);
        const lx = bar ? seatLeaf(px, ts, thick, side?.x ?? 0) : px;
        const ly = bar ? py : seatLeaf(py, ts, thick, side?.y ?? 0);
        const lw = bar ? thick : ts;
        const lh = bar ? ts : thick;

        if (g.isOpenDoor(x, y)) {
          // Open: only the outward jambs remain. A leaf that has swung back beside another open
          // leaf leaves no post between them — a pair should read as one clear mouth, not two.
          ctx.fillStyle = 'rgba(26, 20, 13, 0.92)';
          if (bar) {
            const up = g.isOpenDoor(x, y - 1) && g.doorAt(x, y - 1) === 'ew';
            const down = g.isOpenDoor(x, y + 1) && g.doorAt(x, y + 1) === 'ew';
            if (!up) ctx.fillRect(lx, py, thick, jamb);
            if (!down) ctx.fillRect(lx, py + ts - jamb, thick, jamb);
          } else {
            const left = g.isOpenDoor(x - 1, y) && g.doorAt(x - 1, y) === 'ns';
            const right = g.isOpenDoor(x + 1, y) && g.doorAt(x + 1, y) === 'ns';
            if (!left) ctx.fillRect(px, ly, jamb, thick);
            if (!right) ctx.fillRect(px + ts - jamb, ly, jamb, thick);
          }
          continue;
        }

        ctx.fillStyle = '#59422c';
        ctx.fillRect(lx, ly, lw, lh);
        ctx.fillStyle = '#7d5f3f';
        if (bar) ctx.fillRect(lx + thick * 0.34, ly + ts * 0.06, thick * 0.32, ts * 0.88);
        else ctx.fillRect(lx + ts * 0.06, ly + thick * 0.34, ts * 0.88, thick * 0.32);
        ctx.strokeStyle = 'rgba(12, 9, 6, 0.85)';
        ctx.lineWidth = Math.max(1, ts * 0.03);
        ctx.strokeRect(lx + 0.5, ly + 0.5, lw - 1, lh - 1);

        // A bar reads as a steel stud in the middle of the leaf, like a bracket you lift.
        if (g.isBarredDoor(x, y)) {
          const mx = lx + lw / 2;
          const my = ly + lh / 2;
          ctx.fillStyle = '#a9b6c4';
          ctx.beginPath();
          ctx.arc(mx, my, Math.max(2, ts * 0.09), 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#2b333c';
          ctx.beginPath();
          ctx.arc(mx, my, Math.max(1, ts * 0.038), 0, Math.PI * 2);
          ctx.fill();
        }

        // The brass stud is a hinge: it sits at the outer end of the leaf, never between two
        // leaves that meet in the middle of a pair.
        const alongY = bar ? (g.isDoor(x, y + 1) && !g.isDoor(x, y - 1) ? 0.24 : 0.76) : 0.5;
        const alongX = bar ? 0.5 : g.isDoor(x - 1, y) && !g.isDoor(x + 1, y) ? 0.76 : 0.24;
        ctx.fillStyle = '#d8b271';
        ctx.beginPath();
        ctx.arc(lx + lw * alongX, ly + lh * alongY, Math.max(1.2, ts * 0.05), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private drawLight(world: World): void {
    const { ctx, ts } = this;
    const g = world.grid;
    const w = g.w;
    const h = g.h;

    if (this.shadeCanvas.width !== w || this.shadeCanvas.height !== h) {
      this.shadeCanvas.width = w;
      this.shadeCanvas.height = h;
      this.warmCanvas.width = w;
      this.warmCanvas.height = h;
    }
    const sctx = this.shadeCanvas.getContext('2d');
    const wctx = this.warmCanvas.getContext('2d');
    if (!sctx || !wctx) return;

    const shade = sctx.createImageData(w, h);
    const glow = wctx.createImageData(w, h);

    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      const m = Math.max(0, Math.min(1, this.shade[i]));
      const W = Math.max(0, Math.min(1, this.warm[i]));

      shade.data[o] = Math.min(255, m * 255 + W * 16);
      shade.data[o + 1] = Math.min(255, m * 255 + W * 5);
      shade.data[o + 2] = Math.min(255, m * 255 - W * 12);
      shade.data[o + 3] = 255;

      glow.data[o] = 255;
      glow.data[o + 1] = 200;
      glow.data[o + 2] = 136;
      glow.data[o + 3] = Math.round(W * 30);
    }

    sctx.putImageData(shade, 0, 0);
    wctx.putImageData(glow, 0, 0);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(this.shadeCanvas, 0, 0, w, h, 0, 0, g.w * ts, g.h * ts);
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(this.warmCanvas, 0, 0, w, h, 0, 0, g.w * ts, g.h * ts);
    ctx.restore();
  }

  // ------------------------------------------------------------------ overlays

  private drawLastKnown(world: World): void {
    const { ctx, ts } = this;
    for (const e of world.hostiles()) {
      // Where you lost sight of it — not where it lost sight of you.
      if (!e.seenAt || world.grid.isVisible(e.x, e.y)) continue;
      const cx = (e.seenAt.x + 0.5) * ts;
      const cy = (e.seenAt.y + 0.5) * ts;
      ctx.strokeStyle = 'rgba(242, 176, 60, 0.65)';
      ctx.lineWidth = 2;
      const s = ts * 0.18;
      ctx.beginPath();
      ctx.moveTo(cx - s, cy - s);
      ctx.lineTo(cx + s, cy + s);
      ctx.moveTo(cx + s, cy - s);
      ctx.lineTo(cx - s, cy + s);
      ctx.stroke();
    }
  }

  private drawHover(world: World, view: ViewState): void {
    if (view.hover) {
      this.tileRing(world, view.hover, 'rgba(200, 226, 255, 0.14)', 'rgba(224, 240, 255, 0.8)', 1.5);
    }
    if (view.select) {
      this.tileRing(world, view.select, 'rgba(255, 206, 128, 0.12)', 'rgba(255, 206, 128, 0.95)', 2);
    }
  }

  /** One tile squared off, if you know the floor under it. */
  private tileRing(
    world: World,
    at: { x: number; y: number },
    fill: string,
    stroke: string,
    width: number,
  ): void {
    const { ctx, ts } = this;
    const { x, y } = at;
    if (x < 0 || y < 0 || x >= world.grid.w || y >= world.grid.h) return;
    if (!world.grid.isVisible(x, y)) return;
    const px = x * ts;
    const py = y * ts;
    ctx.fillStyle = fill;
    ctx.fillRect(px, py, ts, ts);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.strokeRect(px + 1, py + 1, ts - 2, ts - 2);
  }

  private drawIntents(world: World, view: ViewState): void {
    const { ctx, ts } = this;
    for (const e of world.hostiles()) {
      if (!e.intent) continue;
      const cx = (e.x + 0.5) * ts;
      const cy = (e.y + 0.5) * ts;
      const tx = (e.intent.x + 0.5) * ts;
      const ty = (e.intent.y + 0.5) * ts;
      const engaged = e.perception === 'engaged';
      // A committed swing is promised, not coming: solid and heavy so it reads as a clock.
      const committed = Boolean(e.windup);

      if (e.intent.type !== 'wait') {
        ctx.save();
        ctx.setLineDash(committed ? [] : engaged ? [6, 4] : [2, 5]);
        ctx.strokeStyle = committed
          ? 'rgba(255, 107, 93, 0.95)'
          : engaged
            ? 'rgba(255, 107, 93, 0.75)'
            : 'rgba(242, 176, 60, 0.6)';
        ctx.lineWidth = committed ? 2.8 : 1.8;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.restore();

        const ang = Math.atan2(ty - cy, tx - cx);
        ctx.fillStyle = engaged ? 'rgba(255, 107, 93, 0.9)' : 'rgba(242, 176, 60, 0.85)';
        ctx.beginPath();
        ctx.moveTo(tx + Math.cos(ang) * 9, ty + Math.sin(ang) * 9);
        ctx.lineTo(tx + Math.cos(ang + 2.5) * 7.5, ty + Math.sin(ang + 2.5) * 7.5);
        ctx.lineTo(tx + Math.cos(ang - 2.5) * 7.5, ty + Math.sin(ang - 2.5) * 7.5);
        ctx.closePath();
        ctx.fill();
      }

      if (e.intent.type === 'attack') {
        this.badge(tx, ty - ts * 0.42, `${e.intent.damage}`, '#ff6b5d');
      } else if (e.intent.type === 'swap') {
        // No number on a trade: what it takes is the tile, so that is all the badge can say.
        this.badge(tx, ty - ts * 0.42, '⇄', '#b98cff');
      }
    }

    if (view.hover && world.canPlayerAct()) {
      const target = world.actorAt(view.hover.x, view.hover.y);
      if (target && target.faction !== 'player') {
        const p = world.previewAttack(world.player, target);
        const tx = (target.x + 0.5) * ts;
        const ty = (target.y + 0.5) * ts;
        this.badge(tx, ty - ts * 0.62, `${p.total}`, p.kill ? '#ff6b5d' : '#93c5fd');
      }
    }
  }

  // ------------------------------------------------------------------ minimap

  /**
   * What you know, nothing more: explored floor and wall, your own position, enemies your
   * light currently reaches, and a hollow mark where you last saw one you have lost. That
   * last part is the point — a live map of the whole dungeon would hand you sight you have
   * not earned, which is the one advantage this dungeon is about withholding.
   */
  private drawMinimap(world: World, cw: number, ch: number): void {
    if (!this.showMap) return;

    const { ctx } = this;
    const g = world.grid;

    const scale = Math.min(MAP_MAX_W / g.w, MAP_MAX_H / g.h);
    const mw = Math.max(1, Math.round(g.w * scale));
    const mh = Math.max(1, Math.round(g.h * scale));
    if (mw < 48 || mh < 32) return;

    const key = `${world.seed}:${world.style}:${world.version}:${world.debug.reveal ? 1 : 0}`;
    if (key !== this.mapKey) {
      this.renderMapBase(world);
      this.mapKey = key;
    }

    const x0 = Math.round(cw - MAP_PAD - mw);
    const y0 = Math.round(ch - MAP_PAD - mh);

    ctx.save();
    ctx.fillStyle = 'rgba(6, 10, 14, 0.88)';
    ctx.strokeStyle = '#1e2b38';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x0 - 5.5, y0 - 5.5, mw + 11, mh + 11, 4);
    ctx.fill();
    ctx.stroke();

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.mapCanvas, x0, y0, mw, mh);
    ctx.imageSmoothingEnabled = true;

    const cw1 = mw / g.w;
    const ch1 = mh / g.h;
    const at = (tx: number, ty: number): [number, number] => [x0 + (tx + 0.5) * cw1, y0 + (ty + 0.5) * ch1];

    // A brazier you can see is a landmark you already have on screen.
    for (const e of world.entities) {
      if (e.kind !== 'prop' || !e.alive || !e.tags.has('bright')) continue;
      if (!g.isVisible(e.x, e.y) && !world.debug.reveal) continue;
      const [px, py] = at(e.x, e.y);
      ctx.fillStyle = 'rgba(242, 176, 60, 0.85)';
      ctx.beginPath();
      ctx.arc(px, py, 1.4, 0, Math.PI * 2);
      ctx.fill();
    }

    for (const e of world.hostiles()) {
      if (g.isVisible(e.x, e.y) || (world.debug.reveal && g.isExplored(e.x, e.y))) {
        const [px, py] = at(e.x, e.y);
        ctx.fillStyle = 'rgba(255, 107, 93, 0.22)';
        ctx.beginPath();
        ctx.arc(px, py, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ff6b5d';
        ctx.beginPath();
        ctx.arc(px, py, 2.1, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      // Lost it? Leave the place, not the creature.
      if (e.seenAt && g.isExplored(e.seenAt.x, e.seenAt.y)) {
        const [px, py] = at(e.seenAt.x, e.seenAt.y);
        ctx.strokeStyle = 'rgba(242, 176, 60, 0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(px, py, 2.2, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // You, drawn over a dark halo so the pip reads against lit floor as well as memory.
    const [px, py] = at(world.player.x, world.player.y);
    const v = DIR_VECTORS[world.player.facing];
    ctx.fillStyle = 'rgba(3, 8, 12, 0.72)';
    ctx.beginPath();
    ctx.arc(px, py, 4.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#6ee7b7';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + v.dx * 5.6, py + v.dy * 5.6);
    ctx.stroke();
    ctx.fillStyle = '#eafff7';
    ctx.beginPath();
    ctx.arc(px, py, 2.3, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  private renderMapBase(world: World): void {
    const g = world.grid;
    if (this.mapCanvas.width !== g.w || this.mapCanvas.height !== g.h) {
      this.mapCanvas.width = g.w;
      this.mapCanvas.height = g.h;
      this.mapCtx = this.mapCanvas.getContext('2d');
    }
    if (!this.mapCtx) this.mapCtx = this.mapCanvas.getContext('2d');
    const mctx = this.mapCtx;
    if (!mctx) return;

    const img = mctx.createImageData(g.w, g.h);
    for (let y = 0; y < g.h; y++) {
      for (let x = 0; x < g.w; x++) {
        const seen = g.isExplored(x, y) || world.debug.reveal;
        if (!seen) continue;
        const lit = g.isVisible(x, y) || world.debug.reveal;
        const o = g.idx(x, y) * 4;
        const door = g.doorAt(x, y) !== null;
        const locked = g.isBarredDoor(x, y);
        const wall = g.isWall(x, y);
        // A door reads as a doorway on the map too: warmer than floor, distinct from wall.
        img.data[o] = locked ? (lit ? 168 : 90) : door ? (lit ? 206 : 106) : wall ? (lit ? 82 : 44) : lit ? 198 : 104;
        img.data[o + 1] = locked ? (lit ? 186 : 98) : door ? (lit ? 158 : 78) : wall ? (lit ? 94 : 54) : lit ? 182 : 95;
        img.data[o + 2] = locked ? (lit ? 208 : 112) : door ? (lit ? 96 : 46) : wall ? (lit ? 110 : 66) : lit ? 156 : 82;
        img.data[o + 3] = 255;
      }
    }
    mctx.putImageData(img, 0, 0);
  }

  private badge(cx: number, cy: number, text: string, color: string): void {
    const { ctx, ts } = this;
    const size = Math.max(10, Math.round(ts * 0.32));
    ctx.font = `bold ${size}px ${FONT}`;
    const w = ctx.measureText(text).width + 10;
    const hh = size + 6;
    ctx.fillStyle = 'rgba(6, 10, 14, 0.92)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    const x = cx - w / 2;
    const y = cy - hh / 2;
    ctx.beginPath();
    ctx.roundRect(x, y, w, hh, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, y + hh / 2 + 0.5);
  }

  private drawEntities(world: World, view: ViewState): void {
    const { ctx, ts } = this;
    const sorted = [...world.entities].sort((a, b) => a.y - b.y || a.x - b.x);

    for (const e of sorted) {
      if (!e.alive) continue;
      const visible = world.grid.isVisible(e.x, e.y) || (world.debug.reveal && world.grid.isExplored(e.x, e.y));
      if (!visible) continue;

      const cx = (e.x + 0.5) * ts;
      const cy = (e.y + 0.5) * ts;
      const prop = e.kind === 'prop';
      const r = ts * (prop ? 0.26 : 0.36);

      ctx.beginPath();
      ctx.ellipse(cx, cy + r * 0.85, r * 0.95, r * 0.42, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = e.color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(3, 8, 12, 0.6)';
      ctx.stroke();

      if (e.flash > 0) {
        ctx.globalAlpha = Math.min(0.85, e.flash);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      ctx.fillStyle = '#12100d';
      ctx.font = `bold ${Math.round(ts * (prop ? 0.36 : 0.46))}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(e.glyph, cx, cy + 1);

      if (!prop) {
        const v = DIR_VECTORS[e.facing];
        ctx.beginPath();
        ctx.arc(cx + v.dx * r * 1.15, cy + v.dy * r * 1.15, Math.max(2, ts * 0.07), 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.fill();
      }

      if (e.kind === 'actor' && (e.hp < e.maxHp || e.faction !== 'player')) {
        const barW = ts * 0.76;
        const barX = cx - barW / 2;
        const barY = cy - r - ts * 0.3;
        ctx.fillStyle = 'rgba(4, 10, 14, 0.9)';
        ctx.fillRect(barX, barY, barW, Math.max(3, ts * 0.1));
        const pct = Math.max(0, e.hp / e.maxHp);
        ctx.fillStyle = e.faction === 'player' ? '#6ee7b7' : pct > 0.5 ? '#f2803c' : '#ff6b5d';
        ctx.fillRect(barX, barY, barW * pct, Math.max(3, ts * 0.1));
      }

      if (e.kind === 'actor' && e.faction !== 'player' && e.perception === 'unaware') {
        ctx.fillStyle = 'rgba(210, 232, 255, 0.92)';
        ctx.font = `bold ${Math.round(ts * 0.34)}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.fillText('?', cx + r + ts * 0.18, cy - r);
      }

      if (e.faction !== 'player' && e.tags.has('wounded')) {
        ctx.fillStyle = 'rgba(255, 130, 112, 0.95)';
        ctx.font = `${Math.round(ts * 0.26)}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.fillText('wounded', cx, cy + r + ts * 0.34);
      }

      if (view.hover && view.hover.x === e.x && view.hover.y === e.y) {
        ctx.beginPath();
        ctx.arc(cx, cy, r + ts * 0.12, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(214, 240, 255, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
  }
}
