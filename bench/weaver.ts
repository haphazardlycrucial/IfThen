/** The trade: the tell, the swap itself, and the two answers to it. */
import { World, WEAVER } from '../src/core/world';
import type { Entity } from '../src/core/types';

const out = (pass: boolean, label: string, detail = '') =>
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);

/** The drill with its cast removed and one weaver standing next to the delver. */
function setup(): { w: World; p: Entity; v: Entity } {
  const w = new World(7, 'drill');
  for (const h of w.hostiles()) {
    h.alive = false;
    w.scheduler.remove(h);
  }
  const p = w.player;
  const v = w.spawnEnemy(WEAVER, p.x + 1, p.y);
  v.perception = 'engaged';
  w.refresh();
  return { w, p, v };
}

/** Give the creature its turns by keeping the delver un-ready: same loop the duel bench uses. */
function letItAct(w: World, p: Entity, turns: number): void {
  for (let i = 0; i < turns; i++) {
    p.energy = 0;
    p.readyAt = 100;
    w.advance();
  }
}

function untilPromised(w: World, p: Entity, v: Entity): void {
  for (let i = 0; i < 20 && !v.windup; i++) letItAct(w, p, 1);
}

function untilLanded(w: World, p: Entity, v: Entity): void {
  for (let i = 0; i < 20 && v.windup; i++) letItAct(w, p, 1);
}

{
  const w = new World(7, 'drill');
  const names = w.hostiles().map((h) => h.name);
  out(names.includes('weaver'), 'the drill has a weaver in it', names.join(', '));
  const v = w.hostiles().find((h) => h.name === 'weaver');
  out(Boolean(v && v.skill === 'swap'), 'the weaver is the one that trades', v?.skill ?? 'none');
}

{
  const { w, p, v } = setup();
  const p0 = { x: p.x, y: p.y };
  const v0 = { x: v.x, y: v.y };

  untilPromised(w, p, v);
  out(Boolean(v.windup), 'it commits a tell before it acts', v.windup?.kind ?? 'no windup');
  out(v.windup?.kind === 'swap', 'the tell is a trade, not a hit');
  out(p.hp === p.maxHp && p.x === p0.x, 'the tell alone moves nobody', `you ${p.x},${p.y}`);

  untilLanded(w, p, v);
  out(
    p.x === v0.x && p.y === v0.y && v.x === p0.x && v.y === p0.y,
    'the tiles actually trade',
    `you ${p0.x},${p0.y}→${p.x},${p.y} · weaver ${v0.x},${v0.y}→${v.x},${v.y}`,
  );
  out(p.hp === p.maxHp, 'the trade costs no vitality', `${p.hp}/${p.maxHp}`);
  out(w.previewAttack(v, p).flanked, 'you come out of it with your back to it', `+${w.previewAttack(v, p).bonus} next hit`);
}

{
  const { w, p, v } = setup();
  untilPromised(w, p, v);
  const promised = v.windup ? { x: v.windup.x, y: v.windup.y } : null;
  p.energy = 100;
  p.readyAt = 100;
  w.move(p, 'w');
  untilLanded(w, p, v);
  out(Boolean(promised) && p.x !== promised!.x, 'stepping off the tile answers the trade', `you are at ${p.x},${p.y}`);
  out(p.hp === p.maxHp, 'a trade grabbing at nothing costs you nothing');
}

{
  const { w, p, v } = setup();
  untilPromised(w, p, v);
  p.energy = 100;
  p.readyAt = 100;
  const shoved = w.move(p, 'e');
  const afterShove = { x: p.x, y: p.y };
  untilLanded(w, p, v);
  out(shoved, 'a shove moves a body lighter than you');
  out(p.x === afterShove.x && p.y === afterShove.y, 'a shove out of reach answers the trade too', `still at ${p.x},${p.y}`);
}

{
  // A weaver already behind you has nothing to gain from trading, so it should swing.
  const { w, p, v } = setup();
  // Facing east with the weaver to the west: already outside the guard, so there is no trade to make.
  p.facing = 'e';
  v.x = p.x - 1;
  v.y = p.y;
  v.facing = 'e';
  w.refresh();
  untilPromised(w, p, v);
  out(v.windup?.kind === 'swing', 'from behind you it swings instead of trading', v.windup?.kind ?? 'none');
  untilLanded(w, p, v);
  out(p.hp < p.maxHp, 'and that swing lands', `${p.hp}/${p.maxHp}`);
}
