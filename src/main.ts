import {
  World,
  ATTACK,
  BRUISER,
  DUNGEON_STYLES,
  RUNT,
  THUG,
  WEAVER,
  type DungeonStyle,
  type EnemyDef,
  type Tone,
} from './core/world';
import {
  DEFAULT_SETTINGS,
  capture,
  coerceSettings,
  later,
  pushRepo,
  readLocal,
  readRepo,
  writeLocal,
  type Settings,
} from './core/save';
import { Renderer } from './ui/render';
import { DIR_VECTORS, dirFromDelta, type Dir } from './core/types';
import { planExplore } from './core/autoexplore';
import { TAG_DEFS } from './core/tags';

const params = new URLSearchParams(location.search);
const seedParam = Number(params.get('seed'));
const startSeed =
  Number.isFinite(seedParam) && seedParam > 0 ? Math.floor(seedParam) : 1000 + Math.floor(Math.random() * 900000);

// The drill, not a rolled level: two rooms and three weights, so a rule is felt in a few turns.
// `style classic` in the console rolls the real dungeon again.
const world = new World(startSeed, 'drill');
let hover: { x: number; y: number } | null = null;

// ---------------------------------------------------------------- persistence

/** Settings travel in the save file, so the screen always shows what was last chosen. */
const settings: Settings = { ...DEFAULT_SETTINGS };
/** Revision of the last write. Two copies of the save are ordered by this. */
let saveRev = 0;
let saveTimer: number | null = null;
/** `?seed=` is a deliberate fresh start, so it is never replaced by a save. */
const forcedSeed = Number.isFinite(seedParam) && seedParam > 0;

function saveNow(): void {
  const save = capture(world, settings, ++saveRev);
  writeLocal(save);
  pushRepo(save);
}

/** A dragged slider is a burst of changes: one write at the end of it, not one per pixel. */
function queueSave(): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 300);
}

/** One tile per tick, slow enough to watch and to interrupt. Paced by `settings.autoStepMs`. */
/** Driven by its own timer, not the render loop: stepping must not depend on frames being drawn. */
const auto: { on: boolean; timer: number | null } = { on: false, timer: null };

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const el = {
  seed: $('seed'),
  clock: $('clock'),
  turn: $('turn'),
  vitals: $('vitals'),
  preview: $('preview'),
  timeline: $('timeline'),
  log: $('log'),
  cmd: $<HTMLInputElement>('cmd'),
  banner: $('banner'),
  canvas: $<HTMLCanvasElement>('game'),
};

const renderer = new Renderer(el.canvas);
(window as unknown as { renderer: Renderer }).renderer = renderer;
(window as unknown as { planExplore: typeof planExplore }).planExplore = planExplore;
const logBox = document.createElement('div');
logBox.id = 'loglines';
el.log.innerHTML = '<h4>Log</h4>';
el.log.appendChild(logBox);

window.addEventListener('resize', () => renderer.resize());

// ------------------------------------------------------------------ HUD

function syncUI(): void {
  el.seed.textContent = String(world.seed);
  el.clock.textContent = String(world.scheduler.subticks);
  el.turn.textContent = String(world.turn);

  const p = world.player;
  const hpPct = Math.max(0, (p.hp / p.maxHp) * 100);
  const enPct = Math.min(100, (p.energy / 200) * 100);
  const canHit = world.canAttack();

  el.vitals.innerHTML = `
    <h4>You</h4>
    <div class="row"><span>vitality</span><span>${p.hp} / ${p.maxHp}</span></div>
    <div class="bar hp ${hpPct < 40 ? 'low' : ''}"><i style="width:${hpPct}%"></i></div>
    <div class="row"><span>tempo</span><span>${Math.floor(p.energy)} / 200</span></div>
    <div class="bar energy"><i style="width:${enPct}%"></i></div>
    <div class="row"><span>attack</span><span style="color:${canHit ? '#d6e2ee' : '#ff6b5d'}">${ATTACK.label} · ${ATTACK.damage} for ${ATTACK.cost}</span></div>
    <div class="row"><span>facing</span><span>${p.facing.toUpperCase()}</span></div>
  `;

  el.preview.innerHTML = renderPreview();

  const upcoming = world.scheduler.peek(7);
  el.timeline.innerHTML =
    '<h4>Next up <span style="color:#3f4f5e">(tempo order)</span></h4>' +
    '<div class="timeline">' +
    upcoming
      .map((e) => `<span class="tick ${e.faction === 'player' ? 'player' : 'enemy'}">${e.faction === 'player' ? 'you' : e.name}</span>`)
      .join('') +
    '</div>';

  const lines = world.log.slice(-settings.logLines);
  // The window can slide as well as grow, so the stamp is both ends of it.
  const stamp = `${lines[0]?.id ?? 0}:${lines[lines.length - 1]?.id ?? 0}`;
  if (logBox.dataset.stamp !== stamp) {
    logBox.dataset.stamp = stamp;
    // The number is the line's own count, so a gap means a line that has scrolled off the list;
    // the dashes are where one turn of yours and the world's answer to it ends.
    logBox.innerHTML = lines
      .map((l, i) => {
        const split = i > 0 && lines[i - 1]?.beat !== l.beat;
        const rule = split ? `<div class="rule">${'-'.repeat(90)}</div>` : '';
        return `${rule}<div class="${l.tone}"><i>${l.id}</i>${escapeHtml(l.text)}</div>`;
      })
      .join('');
    logBox.scrollTop = logBox.scrollHeight;
  }

  if (world.gameOver) {
    el.banner.hidden = false;
    el.banner.innerHTML = 'you die<small>press R to reset the room</small>';
  } else {
    el.banner.hidden = true;
  }
}

function renderPreview(): string {
  const p = world.player;
  const h = '<h4>Preview</h4>';

  if (!world.canPlayerAct()) {
    return h + `<div class="line">${world.gameOver ? 'The room is still.' : 'Waiting on the world…'}</div>`;
  }

  if (!world.canAttack()) {
    return (
      h +
      `<div class="line"><b>${ATTACK.label}</b> costs ${ATTACK.cost}; you have ${Math.floor(p.energy)}.</div>` +
      `<div class="line">hold <kbd>space</kbd> to bank 50 tempo and let the room move</div>`
    );
  }

  if (hover) {
    const target = world.actorAt(hover.x, hover.y);
    if (target && target.faction !== 'player') {
      const preview = world.previewAttack(p, target);
      const counter = world.counterOf(target);
      const rows: string[] = [];
      const room = world.shoveRoom(p, target);
      const weight =
        target.mass > p.mass ? 'heavier than you' : target.mass < p.mass ? 'lighter than you' : 'your weight';
      rows.push(
        `<div class="line"><b>${weight}</b> — ${
          target.mass > p.mass ? 'a bump is a strike' : room ? 'a bump shoves it a tile' : 'no floor behind it, so a bump strikes'
        }</div>`,
      );
      rows.push(`<div class="line"><b>${ATTACK.label}</b> · ${preview.cost} tempo</div>`);
      rows.push(
        `<div class="line">${target.name} ${target.hp} → <b>${preview.targetHpAfter}</b> ${preview.kill ? '<span class="kill">(dies)</span>' : `(−${preview.total})`}</div>`,
      );
      if (preview.flanked) rows.push(`<div class="line good">outside its guard: +${preview.bonus}</div>`);
      if (target.windup)
        rows.push(
          `<div class="line hit">committed — ${
            target.windup.kind === 'swap'
              ? 'it will trade places with you next turn'
              : `${target.windup.damage} lands on ${target.windup.x}, ${target.windup.y} next turn`
          }</div>`,
        );
      rows.push(
        `<div class="line">it is <b>${target.perception}</b>${target.perception === 'unaware' ? ' — it has not seen you' : ''}</div>`,
      );
      if (counter)
        rows.push(
          (counter.swap
            ? `<div class="line">it answers with a <span class="hit">trade of tiles</span> for ${counter.cost} tempo`
            : `<div class="line">it answers with <span class="hit">${counter.damage}</span> for ${counter.cost} tempo`) +
            `${counter.committed ? ' — already promised to that tile' : ''}</div>`,
        );
      else rows.push(`<div class="line">out of its reach right now</div>`);
      rows.push(`<div class="line">tempo after: <b>${Math.max(0, Math.floor(p.energy - preview.cost))}</b></div>`);
      return h + rows.join('');
    }

    const dx = hover.x - p.x;
    const dy = hover.y - p.y;
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) {
      if (world.grid.isWall(hover.x, hover.y)) return h + '<div class="line">solid wall</div>';
      return (
        h +
        `<div class="line">step → <b>${hover.x}, ${hover.y}</b> · 100 tempo</div>` +
        `<div class="line">tempo after: <b>${Math.max(0, Math.floor(p.energy - 100))}</b></div>`
      );
    }
    return h + `<div class="line">${hover.x}, ${hover.y} — too far to step</div>`;
  }

  return h + '<div class="line">hover a tile to see the odds</div>' + '<div class="line">walk into a body: heavier is a strike, lighter is a shove</div>' +     '<div class="line">shift+direction, or click a body beside you, to strike</div>';
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

// ------------------------------------------------------------------ settings

const settingsPanel = document.createElement('div');
settingsPanel.id = 'settings';
settingsPanel.hidden = true;
document.body.appendChild(settingsPanel);

/** Everything on the screen reads from `settings`; this is the one place they are applied. */
function applySettings(): void {
  renderer.showMap = settings.minimap;
}

function renderSettings(): void {
  settingsPanel.innerHTML = `
    <div class="card" role="dialog" aria-label="Settings">
      <h3>Settings</h3>
      <label class="row"><span>minimap</span><input type="checkbox" data-set="minimap" ${
        settings.minimap ? 'checked' : ''
      }><b>${settings.minimap ? 'on' : 'off'}</b></label>
      <label class="row"><span>auto-explore</span><input type="range" min="10" max="200" step="5" data-set="autoStepMs" value="${
        settings.autoStepMs
      }"><b>${settings.autoStepMs} ms</b></label>
      <label class="row"><span>log lines</span><input type="range" min="40" max="300" step="20" data-set="logLines" value="${
        settings.logLines
      }"><b>${settings.logLines}</b></label>
      <div class="foot">saved with the run · <kbd>Esc</kbd> closes</div>
    </div>`;
}

function openSettings(): void {
  renderSettings();
  settingsPanel.hidden = false;
}

function closeSettings(): void {
  settingsPanel.hidden = true;
}

function toggleSettings(): void {
  if (settingsPanel.hidden) openSettings();
  else closeSettings();
}

settingsPanel.addEventListener('input', (ev) => {
  const input = ev.target as HTMLInputElement;
  const key = input.dataset.set as keyof Settings | undefined;
  if (!key) return;
  if (key === 'minimap') settings.minimap = input.checked;
  else if (key === 'autoStepMs') settings.autoStepMs = Number(input.value);
  else settings.logLines = Number(input.value);
  // Nothing typed or dragged can take a setting out of its range.
  Object.assign(settings, coerceSettings(settings));

  applySettings();
  const readout = input.parentElement?.querySelector('b');
  if (readout) {
    readout.textContent =
      key === 'minimap'
        ? settings.minimap
          ? 'on'
          : 'off'
        : key === 'autoStepMs'
          ? `${settings.autoStepMs} ms`
          : String(settings.logLines);
  }
  syncUI();
  queueSave();
});

settingsPanel.addEventListener('click', (ev) => {
  // The dark around the card closes it, like any overlay.
  if (ev.target === settingsPanel) closeSettings();
});

// ------------------------------------------------------------------ actions

function afterPlayerAction(): void {
  world.turn++;
  world.advance();
  syncUI();
  saveNow();
}

function playerMove(dir: Dir): void {
  if (!world.canPlayerAct()) return;
  const v = DIR_VECTORS[dir];
  const target = world.actorAt(world.player.x + v.dx, world.player.y + v.dy);
  if (target && target.faction !== 'player' && target.mass > world.player.mass) {
    if (world.attack(world.player, target)) afterPlayerAction();
    else syncUI();
    return;
  }
  if (world.move(world.player, dir)) afterPlayerAction();
  else syncUI();
}

/**
 * A lunge: hit whatever is in that direction, whatever it weighs. Walking into a body is the
 * weight rule (shove or strike); this is you choosing to strike, and it is the only way a lighter
 * body can be hurt at all.
 */
function playerStrike(dir: Dir): void {
  if (!world.canPlayerAct()) return;
  const v = DIR_VECTORS[dir];
  const target = world.actorAt(world.player.x + v.dx, world.player.y + v.dy);
  if (!target || target.faction === 'player') {
    world.logLine('Nothing within reach.', 'muted');
    syncUI();
    return;
  }
  if (world.attack(world.player, target)) afterPlayerAction();
  else syncUI();
}

function playerHold(): void {
  if (!world.canPlayerAct()) return;
  world.hold();
  world.advance();
  syncUI();
  saveNow();
}

// ------------------------------------------------------------------ auto-explore

function exploredCount(): number {
  const g = world.grid;
  let seen = 0;
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) if (g.isExplored(x, y)) seen++;
  return seen;
}

function scheduleAuto(): void {
  if (!auto.on) return;
  auto.timer = window.setTimeout(() => {
    auto.timer = null;
    if (!auto.on) return;
    autoStep();
    scheduleAuto();
  }, settings.autoStepMs);
}

function startAuto(): void {
  if (auto.on) return;
  if (!world.canPlayerAct()) {
    world.logLine('You cannot move right now.', 'muted');
    return;
  }
  auto.on = true;
  world.logLine('Auto-exploring — any key takes the hand back.', 'muted');
  scheduleAuto();
  syncUI();
}

function stopAuto(reason?: string): void {
  if (!auto.on) return;
  auto.on = false;
  if (auto.timer !== null) {
    clearTimeout(auto.timer);
    auto.timer = null;
  }
  if (reason) world.logLine(reason, 'muted');
  syncUI();
}

/** Walks one tile toward the nearest thing worth seeing. Every step is a real, paid turn. */
function autoStep(): void {
  if (!auto.on) return;
  if (world.gameOver) return stopAuto('Auto-explore stopped.');
  if (!world.canPlayerAct()) return;

  for (const h of world.hostiles()) {
    if (world.grid.isVisible(h.x, h.y)) return stopAuto('Auto-explore stopped — something is here.');
  }

  const plan = planExplore(world);
  if (!plan || plan.path.length === 0) {
    return stopAuto(`Nothing left to reveal from here — ${exploredCount()} tiles seen.`);
  }

  const next = plan.path[0];

  // A shut door ends the run: opening one is your decision about what you will reveal.
  if (world.grid.isDoor(next.x, next.y) && !world.grid.isOpenDoor(next.x, next.y)) {
    return stopAuto('Auto-explore stopped — a door ahead.');
  }

  const dir = dirFromDelta(next.x - world.player.x, next.y - world.player.y);
  if (!dir) return stopAuto('Auto-explore stopped.');

  const hpBefore = world.player.hp;
  const tagsBefore = [...world.player.tags].sort().join(',');

  if (!world.move(world.player, dir)) return stopAuto('Auto-explore stopped — the way is blocked.');
  afterPlayerAction();

  if (world.player.hp < hpBefore) return stopAuto('Auto-explore stopped — you are hit.');
  if ([...world.player.tags].sort().join(',') !== tagsBefore) return stopAuto('Auto-explore stopped.');
  if (world.gameOver) return stopAuto('Auto-explore stopped.');
}

const CODES: Record<string, Dir> = {
  KeyW: 'n', KeyE: 'ne', KeyD: 'e', KeyC: 'se', KeyS: 's', KeyZ: 'sw', KeyA: 'w', KeyQ: 'nw',
  ArrowUp: 'n', ArrowRight: 'e', ArrowDown: 's', ArrowLeft: 'w',
  Numpad8: 'n', Numpad9: 'ne', Numpad6: 'e', Numpad3: 'se', Numpad2: 's', Numpad1: 'sw', Numpad4: 'w', Numpad7: 'nw',
};

window.addEventListener('keydown', (ev) => {
  if (document.activeElement === el.cmd) {
    if (ev.key === 'Escape') el.cmd.blur();
    return;
  }

  // The settings screen is modal: Esc opens and closes it, and nothing moves underneath it.
  if (ev.key === 'Escape') {
    ev.preventDefault();
    toggleSettings();
    return;
  }
  if (!settingsPanel.hidden) return;

  if (ev.key === '`' || ev.key === '~' || ev.key === '/') {
    ev.preventDefault();
    el.cmd.focus();
    return;
  }

  if (ev.key === 'o' || ev.key === 'O') {
    ev.preventDefault();
    if (auto.on) stopAuto('Auto-explore stopped.');
    else startAuto();
    return;
  }

  // Toggling the map does not interrupt auto-explore; it is a reading aid, not an action.
  if (ev.key === 'm' || ev.key === 'M') {
    ev.preventDefault();
    settings.minimap = !settings.minimap;
    applySettings();
    world.logLine(`Minimap ${settings.minimap ? 'on' : 'off'}.`, 'muted');
    queueSave();
    syncUI();
    return;
  }

  // Any other key takes the hand back before it does anything else.
  if (auto.on) stopAuto('Auto-explore stopped.');

  const dir = CODES[ev.code];
  if (dir) {
    ev.preventDefault();
    // Shift turns the step into a lunge: a bump is the weight rule, this is a chosen strike.
    if (ev.shiftKey) playerStrike(dir);
    else playerMove(dir);
    return;
  }

  if (ev.code === 'Space' || ev.key === '.') {
    ev.preventDefault();
    playerHold();
    return;
  }

  // F, not E: E is north-east in the eight-way movement layout.
  if (ev.key === 'f' || ev.key === 'F') {
    ev.preventDefault();
    if (world.workDoor()) afterPlayerAction();
    else syncUI();
    return;
  }

  if (ev.key === 'r' || ev.key === 'R') {
    auto.on = false;
    if (auto.timer !== null) {
      clearTimeout(auto.timer);
      auto.timer = null;
    }
    world.reset(1000 + Math.floor(Math.random() * 900000));
    hover = null;
    syncUI();
    saveNow();
  }
});

el.canvas.addEventListener('mousemove', (ev) => {
  const t = renderer.tileAt(ev.clientX, ev.clientY);
  const changed = !hover || hover.x !== t.x || hover.y !== t.y;
  hover = t;
  if (changed) syncUI();
});

el.canvas.addEventListener('mouseleave', () => {
  hover = null;
  syncUI();
});

// The mouse reads the board (on hover) and hits a body you clicked on. It never walks you
// anywhere: one tile of aiming error used to be a turn spent in the wrong direction.
el.canvas.addEventListener('click', (ev) => {
  if (!world.canPlayerAct()) return;
  const t = renderer.tileAt(ev.clientX, ev.clientY);
  const target = world.actorAt(t.x, t.y);
  if (target && target.faction !== 'player') {
    // Clicking a body means hit it. Walking into one is the weight rule, and that is the keys' job.
    if (Math.max(Math.abs(target.x - world.player.x), Math.abs(target.y - world.player.y)) <= 1) {
      if (world.attack(world.player, target)) afterPlayerAction();
      else syncUI();
      return;
    }
  }
});

// ------------------------------------------------------------------ debug console

function out(text: string, tone: Tone = 'debug'): void {
  world.logLine(text, tone);
}

function nearbyGoblin() {
  const list = world.hostiles();
  if (list.length === 0) return null;
  return list.sort(
    (a, b) =>
      Math.max(Math.abs(a.x - world.player.x), Math.abs(a.y - world.player.y)) -
      Math.max(Math.abs(b.x - world.player.x), Math.abs(b.y - world.player.y)),
  )[0];
}

/** Everything the console can put in the room, by the name you type. */
const SPAWN: Record<string, EnemyDef> = { runt: RUNT, thug: THUG, goblin: BRUISER, weaver: WEAVER };

const HELP = [
  'help · state · rules · why · tags',
  'spawn <runt|thug|goblin|weaver> [n] · kill · heal · god · reveal',
  'tp <x> <y> · energy <n> · speed <pct>',
  'tag <self|nearest> add|remove <tag>',
  'reset [seed] · explore · stop · door · settings',
  'style drill|classic|maze|cavern|hub|lattice',
];

function runCommand(raw: string): void {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  const cmd = (parts.shift() ?? '').toLowerCase();
  const a = parts;

  switch (cmd) {
    case '':
      break;
    case 'help':
      HELP.forEach((line) => out(line));
      break;
    case 'state': {
      out(`seed ${world.seed} · clock ${world.scheduler.subticks} · turn ${world.turn} · current ${world.current?.name ?? '—'}`);
      for (const e of world.entities) {
        if (e.kind !== 'actor') continue;
        out(
          `#${e.id} ${e.name} hp ${e.hp}/${e.maxHp} energy ${Math.floor(e.energy)} speed ${e.speed} ` +
            `face ${e.facing} perc ${e.perception} tags [${[...e.tags].join(', ')}]`,
        );
      }
      break;
    }
    case 'rules':
      world.bus.rules.forEach((r) => out(`${r.id.padEnd(14)} ${r.type.padEnd(9)} p${String(r.priority).padEnd(3)} ${r.describe}`));
      break;
    case 'why':
      if (world.bus.trace.length === 0) out('(no reactions since the last action)');
      world.bus.trace.forEach((t) => out(t));
      break;
    case 'tags': {
      const counts = new Map<string, number>();
      for (const e of world.entities) for (const t of e.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
      TAG_DEFS.forEach((t) => out(`${t.name.padEnd(13)} ${t.kind.padEnd(14)} ×${counts.get(t.name) ?? 0}  ${t.note}`));
      break;
    }
    case 'explore':
      startAuto();
      break;
    case 'stop':
      stopAuto('Auto-explore stopped.');
      break;
    case 'door':
      if (world.workDoor()) afterPlayerAction();
      break;
    case 'style': {
      const name = (a[0] ?? '').toLowerCase() as DungeonStyle;
      if (!DUNGEON_STYLES.includes(name)) {
        out(`style: ${DUNGEON_STYLES.join(' · ')}`);
        break;
      }
      auto.on = false;
      if (auto.timer !== null) {
        clearTimeout(auto.timer);
        auto.timer = null;
      }
      world.reset(world.seed, name);
      hover = null;
      syncUI();
      out(`dungeon style → ${name}`);
      break;
    }
    case 'spawn': {
      // `spawn 3` still means three goblins; a name picks the weight class.
      const first = (a[0] ?? '').toLowerCase();
      const numeric = first !== '' && Number.isFinite(Number(first));
      const def = SPAWN[numeric ? 'goblin' : first || 'goblin'];
      if (!def) {
        out(`spawn ${Object.keys(SPAWN).join('|')} [n]`, 'warn');
        break;
      }
      const n = Math.max(1, Math.min(12, Number(numeric ? first : a[1] ?? 1) || 1));
      let spawned = 0;
      for (let i = 0; i < n; i++) if (world.spawnNear(def)) spawned++;
      out(`spawned ${spawned} ${def.name}(s) — ${def.weight}`);
      break;
    }
    case 'kill': {
      const g = nearbyGoblin();
      if (!g) {
        out('nothing to kill');
        break;
      }
      world.debugKill(g);
      break;
    }
    case 'heal':
      world.player.hp = world.player.maxHp;
      out('healed', 'good');
      break;
    case 'god':
      world.debug.god = !world.debug.god;
      out(`god mode ${world.debug.god ? 'on' : 'off'}`);
      break;
    case 'reveal':
      world.debug.reveal = !world.debug.reveal;
      out(`reveal ${world.debug.reveal ? 'on' : 'off'}`);
      break;
    case 'tp': {
      const x = Number(a[0]);
      const y = Number(a[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || world.grid.isWall(x, y)) {
        out('usage: tp <x> <y> (floor tile)');
        break;
      }
      world.player.x = x;
      world.player.y = y;
      world.refresh();
      out(`teleported to ${x}, ${y}`);
      break;
    }
    case 'energy': {
      const n = Number(a[0]);
      if (!Number.isFinite(n)) {
        out('usage: energy <n>');
        break;
      }
      world.current = world.player;
      world.player.energy = Math.max(0, Math.min(200, n));
      world.player.readyAt = 100;
      out(`tempo set to ${world.player.energy}`);
      break;
    }
    case 'speed': {
      const n = Number(a[0]);
      if (!Number.isFinite(n)) {
        out('usage: speed <pct>');
        break;
      }
      world.player.speed = Math.max(10, Math.min(300, n));
      out(`speed set to ${world.player.speed}`);
      break;
    }
    case 'tag': {
      const who = a[0];
      const verb = a[1];
      const tag = a[2];
      if (!tag || (verb !== 'add' && verb !== 'remove')) {
        out('usage: tag <self|nearest> add|remove <tag>');
        break;
      }
      const target = who === 'self' ? world.player : nearbyGoblin();
      if (!target) {
        out('no target');
        break;
      }
      if (verb === 'add') target.tags.add(tag);
      else target.tags.delete(tag);
      out(`${target.name} tags: [${[...target.tags].join(', ')}]`);
      break;
    }
    case 'reset': {
      const s = Number(a[0]);
      world.reset(Number.isFinite(s) && s > 0 ? Math.floor(s) : 1000 + Math.floor(Math.random() * 900000));
      hover = null;
      out(`room reseeded: ${world.seed}`);
      break;
    }
    case 'clear':
      world.log = [];
      break;
    case 'settings':
      openSettings();
      break;
    default:
      out(`unknown command: ${cmd} — try help`, 'warn');
  }

  world.refresh();
  syncUI();
  saveNow();
}

el.cmd.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    const value = el.cmd.value;
    el.cmd.value = '';
    out(`› ${value}`, 'muted');
    runCommand(value);
    ev.preventDefault();
  }
});

// ------------------------------------------------------------------ loop

function frame(): void {
  world.shake *= 0.86;
  for (const e of world.entities) if (e.flash > 0) e.flash = Math.max(0, e.flash - 0.09);
  renderer.draw(world, { hover });
  requestAnimationFrame(frame);
}

world.logLine('Two rooms, two lanes, one goblin in the far room. The rest are yours to call in.', 'muted');
out('bump = weight rule · shift+dir or click = strike · console: spawn <runt|thug|goblin|weaver>', 'muted');
/**
 * Load the save, if there is one worth loading. The committed file and this browser's copy are
 * ordered by revision, because either one may be the other computer's later work. A save that
 * fails to apply is dropped rather than half-loaded, and the room already on screen stands.
 */
async function boot(): Promise<void> {
  if (forcedSeed) {
    world.logLine('Fresh room from the seed in the address bar — this run will be saved over the old one.', 'muted');
    saveNow();
    return;
  }

  const save = later(readLocal(), await readRepo());
  if (!save) {
    world.logLine('No save yet. This room is now being kept.', 'muted');
    saveNow();
    return;
  }

  try {
    saveRev = save.rev;
    Object.assign(settings, coerceSettings(save.settings));
    world.loadState(save.world);
    applySettings();
    world.logLine(`Resumed at turn ${world.turn}, revision ${save.rev}.`, 'muted');
  } catch {
    saveRev = 0;
    Object.assign(settings, DEFAULT_SETTINGS);
    applySettings();
    world.logLine('That save did not fit the room. Starting fresh.', 'warn');
    saveNow();
  }
  syncUI();
}

syncUI();
requestAnimationFrame(frame);
void boot();

// Debug handle for DevTools / scripted smoke tests. The in-game console is the normal way in.
(window as unknown as { delver: World }).delver = world;
