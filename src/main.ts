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
import { DIR_VECTORS, dirFromDelta, type Dir, type Entity } from './core/types';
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
/**
 * What you clicked to read. Unlike the hover ring this stays put after the mouse leaves, and an
 * actor is remembered by id, so the panel keeps describing it while it walks around.
 */
let selection: { x: number; y: number; id: number | null } | null = null;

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
const auto: { on: boolean; timer: number | null; steps: number; startedAt: number } = {
  on: false,
  timer: null,
  steps: 0,
  startedAt: 0,
};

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
  const bank = Math.floor(p.energy);
  // Tempo is a bank, not a clock: 200 is the ceiling, 100 is one action, and the notch in the bar
  // is that price. The sentence under it is the part that says what the number means right now.
  const enPct = Math.min(100, (bank / 200) * 100);
  const tempoLine =
    !p.alive || world.gameOver
      ? 'The run is over.'
      : bank < ATTACK.cost
        ? `${ATTACK.cost - bank} tempo short of a turn. Holding banks 50 and lets the room move.`
        : 'Your turn. A step or a strike costs 100.';

  el.vitals.innerHTML = `
    <h4>You</h4>
    <div class="row"><span>vitality</span><span>${p.hp} / ${p.maxHp}</span></div>
    <div class="bar hp ${hpPct < 40 ? 'low' : ''}"><i style="width:${hpPct}%"></i></div>
    <div class="row"><span>tempo</span><span>${bank} banked</span></div>
    <div class="bar energy"><i style="width:${enPct}%"></i><em style="left:50%"></em></div>
    <div class="note">${tempoLine}</div>
    <div class="row"><span>your hit</span><span>${ATTACK.damage} for ${ATTACK.cost}</span></div>
    <div class="row"><span>facing</span><span>${p.facing.toUpperCase()}</span></div>
  `;

  el.preview.innerHTML = renderPreview();

  // One row per body, in the order they will act. A fast creature takes several beats before you
  // take one, and listing it once per beat buried the one thing this panel is for: who is next.
  const queue: Entity[] = [];
  const queued = new Set<number>();
  for (const f of world.scheduler.forecast(12)) {
    if (queued.has(f.e.id)) continue;
    queued.add(f.e.id);
    queue.push(f.e);
  }
  el.timeline.innerHTML =
    '<h4>Who goes next</h4>' +
    '<ol class="order">' +
    queue
      .slice(0, 5)
      .map((e, i) => {
        const you = e.faction === 'player';
        const doing = you ? (i === 0 ? 'your move' : 'your next turn') : nextMove(e, world.player);
        // Distance does double duty: it says whether the thing can touch you this beat, and it
        // tells two goblins apart when one row would otherwise read exactly like the other.
        const gap = Math.max(Math.abs(e.x - world.player.x), Math.abs(e.y - world.player.y));
        const state = `<span class="state">${e.hp} of ${e.maxHp} vitality · ${
          gap <= 1 ? 'beside you' : `${gap} tiles away`
        }</span>`;
        return (
          `<li class="${you ? 'you' : 'them'}${i === 0 ? ' next' : ''}">` +
          `<span class="mark">${i === 0 ? 'next' : i + 1}</span>` +
          `<span class="who">${you ? 'you' : `the ${e.name}`}</span>` +
          `<span class="doing">${doing}</span>` +
          (you ? '' : state) +
          `</li>`
        );
      })
      .join('') +
    '</ol>';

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
    return (
      h +
      `<div class="line">${world.gameOver ? 'You are dead. Press R for a new room.' : 'The room is taking its turn.'}</div>`
    );
  }

  if (!world.canAttack()) {
    return (
      h +
      `<div class="line">An action costs <b>${ATTACK.cost}</b> tempo, and you have <b>${Math.floor(p.energy)}</b> banked.</div>` +
      `<div class="line">Hold <kbd>space</kbd> to bank 50 and let the room take a beat without you.</div>`
    );
  }

  const sel = selectionAt();
  if (sel) {
    const target = sel.actor;
    if (sel.dead) {
      return h + `<div class="line">The ${sel.name} is dead.</div>` + '<div class="line">Click it again to let it go.</div>';
    }
    if (target) {
      const preview = world.previewAttack(p, target);
      const counter = world.counterOf(target);
      const rows: string[] = [];
      const room = world.shoveRoom(p, target);
      const heavier = target.mass > p.mass;
      const gap = Math.max(Math.abs(target.x - p.x), Math.abs(target.y - p.y));
      // Names, not pronouns: "it" stops meaning anything the moment two bodies are involved.
      const who = `the ${target.name}`;
      const Who = `The ${target.name}`;
      const vitality =
        target.hp >= target.maxHp
          ? `all <b>${target.maxHp}</b> vitality left`
          : `<b>${target.hp}</b> of ${target.maxHp} vitality left`;
      rows.push(
        `<div class="line">${Who} ${
          heavier ? 'is heavier than you' : target.mass < p.mass ? 'is lighter than you' : 'weighs the same as you'
        }, with ${vitality}.</div>`,
      );
      rows.push(
        `<div class="line">${
          gap > 1
            ? `${Who} is <b>${gap}</b> tiles away, so everything below applies once you are next to ${who}.`
            : heavier
              ? `Walking into ${who} is a strike, not a step.`
              : room
                ? `Walking into ${who} shoves it back a tile, and you take the tile it left.`
                : `There is no floor behind ${who}, so walking into it is a strike.`
        }</div>`,
      );
      // Flanking is a direction, so it only means anything at arm's length. At range the honest
      // number is the plain swing, not a bonus you cannot be getting from there.
      const flanked = gap <= 1 && preview.flanked;
      const dmg = flanked ? preview.total : preview.base;
      const hpLeft = Math.max(0, target.hp - dmg);
      const moreHits = Math.max(1, Math.ceil(hpLeft / dmg));
      rows.push(
        `<div class="line">You hit for <b>${dmg}</b> damage against ${who}${
          flanked ? `, <b>${preview.bonus}</b> more than usual for striking past its guard` : ''
        }. ` +
          `${Who} has <b>${target.hp}</b> left. ` +
          (hpLeft === 0
            ? 'That hit kills it.</div>'
            : `On hit, ${who} would have <b>${hpLeft}</b> left. ${Who} will die in <b>${moreHits}</b> more hit${
                moreHits === 1 ? '' : 's'
              }.</div>`),
      );
      if (target.windup) {
        const onYou = target.windup.x === p.x && target.windup.y === p.y;
        rows.push(
          `<div class="line hit">${
            target.windup.kind === 'swap'
              ? `${Who} has already committed to trading tiles with you, and that happens on its next turn.`
              : `${Who} has already started a swing at ${onYou ? 'your tile' : 'the tile you left'}. It lands for <b>${target.windup.damage}</b> damage on its next turn.`
          }</div>`,
        );
        if (!onYou) {
          rows.push(
            '<div class="line good">You are no longer on that tile, so the swing will miss unless you step back onto it.</div>',
          );
        }
      }
      rows.push(`<div class="line">${seenLine(target)}</div>`);
      if (counter && !counter.committed) {
        // A committed swing is already described above; this is what it does when it is just standing there.
        rows.push(
          `<div class="line hit">${
            target.skill === 'swap'
              ? `If you are beside ${who} when it acts, it will trade tiles with you instead of hitting.`
              : `If you are beside ${who} when it acts, it will hit you for <b>${counter.damage}</b> damage.${
                  counter.damage >= p.hp ? ' <span class="kill">That is enough to kill you.</span>' : ''
                }`
          }</div>`,
        );
      } else if (!counter) {
        rows.push(`<div class="line">${Who} cannot reach you from where it stands.</div>`);
      }
      const left = Math.max(0, Math.floor(p.energy - preview.cost));
      rows.push(
        `<div class="line">A strike costs <b>${preview.cost}</b> tempo, which would leave you with <b>${left}</b>.${
          left < ATTACK.cost
            ? ' That is less than an action, so the room acts before your next one.'
            : ' You would still have enough to act again straight away.'
        }</div>`,
      );
      return h + rows.join('');
    }

    const dx = sel.x - p.x;
    const dy = sel.y - p.y;
    const g = world.grid;
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) {
      if (g.isWall(sel.x, sel.y)) return h + '<div class="line">This tile is solid rock, so there is nothing to do with it.</div>';
      if (g.isDoor(sel.x, sel.y)) {
        const shut = !g.isOpenDoor(sel.x, sel.y);
        const barred = g.isBarredDoor(sel.x, sel.y);
        return (
          h +
          `<div class="line">This is a <b>${barred ? 'barred' : shut ? 'shut' : 'open'}</b> door.</div>` +
          `<div class="line">${
            barred
              ? 'The bar is on the far side of it, so you cannot lift it from here.'
              : `Pressing <kbd>F</kbd> will ${shut ? 'open' : 'close'} it for 100 tempo, and will not move you.`
          }</div>`
        );
      }
      const left = Math.max(0, Math.floor(p.energy - 100));
      return (
        h +
        `<div class="line">This tile is empty floor. Stepping onto it costs <b>100</b> tempo, which would leave you with <b>${left}</b>.</div>` +
        `<div class="line">${
          left >= ATTACK.cost
            ? 'You would still have enough tempo to act again straight away.'
            : 'That is less than an action, so the room acts before your next one.'
        }</div>`
      );
    }
    return h + `<div class="line">That tile is <b>${Math.max(Math.abs(dx), Math.abs(dy))}</b> tiles away, so it is out of reach this turn.</div>`;
  }

  return (
    h +
    '<div class="line">Click a tile to read it, and this panel will keep reading it until you click again.</div>' +
    '<div class="line">Walking into a body is the weight rule: heavier is a strike, lighter is a shove.</div>' +
    '<div class="line"><kbd>shift</kbd> and a direction strikes without walking.</div>'
  );
}

interface Picked {
  x: number;
  y: number;
  actor: Entity | null;
  dead: boolean;
  name: string;
}

/** Where the click selection points right now. A picked actor is followed by id, so it stays picked. */
function selectionAt(): Picked | null {
  if (!selection) return null;
  const id = selection.id;
  const tracked = id === null ? undefined : world.entities.find((e) => e.id === id);
  const x = tracked ? tracked.x : selection.x;
  const y = tracked ? tracked.y : selection.y;
  const here = world.actorAt(x, y);
  return {
    x,
    y,
    actor: here && here.faction !== 'player' ? here : null,
    dead: Boolean(tracked && !tracked.alive),
    name: tracked ? tracked.name : 'body',
  };
}

/**
 * The one thing it is most likely to do with its next turn, in the order its own AI decides:
 * a swing it has already promised, then the chase, then the trail, then the aimless step.
 */
function nextMove(e: Entity, you: Entity): string {
  const w = e.windup;
  if (w) {
    if (w.kind === 'swap') return 'trading tiles with you';
    const onYou = w.x === you.x && w.y === you.y;
    const killed = onYou && w.damage >= you.hp;
    return `landing ${w.damage} on ${onYou ? 'your tile' : 'where you were'}${
      killed ? ', <span class="kill">which kills you</span>' : ''
    }`;
  }
  const gap = Math.max(Math.abs(e.x - you.x), Math.abs(e.y - you.y));
  if (e.perception === 'engaged') {
    if (gap > 1) return 'closing on you';
    return `hitting you for ${e.damage}${e.damage >= you.hp ? ', <span class="kill">which kills you</span>' : ''}`;
  }
  if (e.perception === 'tracking') return 'following where you went';
  if (e.perception === 'suspicious') return 'looking for you';
  return 'wandering';
}

/** What a creature is doing, in words rather than a state name. */
function seenLine(t: Entity): string {
  const who = `The ${t.name}`;
  switch (t.perception) {
    case 'unaware':
      return `${who} has not noticed you.`;
    case 'suspicious':
      return `${who} is looking around, but not for you.`;
    case 'tracking':
      return `${who} is following your trail, back to where it last saw you.`;
    default:
      return `${who} is watching you.`;
  }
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
  auto.steps = 0;
  auto.startedAt = Date.now();
  world.logLine('Auto-exploring — any key takes the hand back.', 'muted');
  scheduleAuto();
  syncUI();
}

/** Seconds while the walk is short, minutes and seconds once it is not — 143.7 s reads badly. */
function elapsed(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} m ${rest} s`;
}

function stopAuto(reason?: string): void {
  if (!auto.on) return;
  auto.on = false;
  if (auto.timer !== null) {
    clearTimeout(auto.timer);
    auto.timer = null;
  }
  if (reason) world.logLine(reason, 'muted');
  // The run is reported as one line where it used to be one line per tile: how far it walked and
  // how long it held the hand, so a run is a fact you can read back rather than a scroll to count.
  const tiles = auto.steps === 1 ? '1 tile' : `${auto.steps} tiles`;
  world.logLine(`Auto-explored ${tiles} in ${elapsed((Date.now() - auto.startedAt) / 1000)}.`, 'muted');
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

  // The walk is silent tile by tile: stopAuto writes the one line that stands for all of it.
  world.quietSteps = true;
  const stepped = world.move(world.player, dir);
  world.quietSteps = false;
  if (!stepped) return stopAuto('Auto-explore stopped — the way is blocked.');
  auto.steps++;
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
    // The slash opens the bar and starts the command, the way it does in a chat box.
    if (!el.cmd.value) el.cmd.value = '/';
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
    selection = null;
    syncUI();
    saveNow();
  }
});

// The mouse only aims: the ring shows where it is, and nothing on the board moves until you
// press a key. One tile of aiming error used to be a turn spent in the wrong direction.
el.canvas.addEventListener('mousemove', (ev) => {
  hover = renderer.tileAt(ev.clientX, ev.clientY);
});

el.canvas.addEventListener('mouseleave', () => {
  hover = null;
});

// A click picks a tile to read, and the panel holds it while the mouse wanders off. Clicking the
// same tile lets it go; clicking a body keeps reading that body even after it walks.
el.canvas.addEventListener('click', (ev) => {
  const t = renderer.tileAt(ev.clientX, ev.clientY);
  if (t.x < 0 || t.y < 0 || t.x >= world.grid.w || t.y >= world.grid.h) return;
  if (selection && selection.x === t.x && selection.y === t.y) {
    selection = null;
    syncUI();
    return;
  }
  const actor = world.actorAt(t.x, t.y);
  selection = { x: t.x, y: t.y, id: actor ? actor.id : null };
  syncUI();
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
  'commands start with / — like /state',
  '/help · /state · /rules · /why · /tags',
  '/spawn <runt|thug|goblin|weaver> [n] · /kill · /heal · /god · /reveal',
  '/tp <x> <y> · /energy <n> · /speed <pct>',
  '/tag <self|nearest> add|remove <tag>',
  '/reset [seed] · /explore · /stop · /door · /settings',
  '/style drill|classic|maze|cavern|hub|lattice',
];

function runCommand(raw: string): void {
  const text = raw.trim();
  // The slash is the whole point: a stray word typed into the bar should not seed a new room.
  if (!text.startsWith('/')) {
    out('commands start with / — try /help', 'warn');
    return;
  }
  const parts = text.slice(1).split(/\s+/).filter(Boolean);
  const cmd = (parts.shift() ?? '').toLowerCase();
  const a = parts;
  if (cmd === '') {
    out('nothing after the slash — try /help', 'warn');
    return;
  }

  switch (cmd) {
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
      selection = null;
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
      selection = null;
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
    // One command and the bar gets out of the way: the keys belong to the delver again.
    el.cmd.blur();
    ev.preventDefault();
  }
});

// ------------------------------------------------------------------ loop

function frame(): void {
  world.shake *= 0.86;
  for (const e of world.entities) if (e.flash > 0) e.flash = Math.max(0, e.flash - 0.09);
  const picked = selectionAt();
  renderer.draw(world, { hover, select: picked ? { x: picked.x, y: picked.y } : null });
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
