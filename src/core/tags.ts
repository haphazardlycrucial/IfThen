/**
 * The shared vocabulary. Rules reference tag *families* where possible, not individual
 * tags, so the rule count stays linear as content grows.
 */
export type TagKind = 'descriptive' | 'interactional' | 'status' | 'custody' | 'personhood' | 'trait';

export interface TagDef {
  name: string;
  kind: TagKind;
  note: string;
}

export const TAG_DEFS: TagDef[] = [
  { name: 'flesh', kind: 'descriptive', note: 'made of meat; can bleed, can be eaten' },
  { name: 'metal', kind: 'descriptive', note: 'armour, blades, mechanisms' },
  { name: 'bone', kind: 'descriptive', note: 'dry remains, carved tools' },
  { name: 'plant', kind: 'descriptive', note: 'growing things, wood' },
  { name: 'undead', kind: 'descriptive', note: 'moved without being alive' },
  { name: 'construct', kind: 'descriptive', note: 'built, not born' },
  { name: 'corpse', kind: 'descriptive', note: 'a body that stopped being a person' },

  { name: 'flammable', kind: 'interactional', note: 'takes fire; the whole chain in §5 starts here' },
  { name: 'pierceable', kind: 'interactional', note: 'pointed things get through' },
  { name: 'shatterable', kind: 'interactional', note: 'breaks instead of bending' },
  { name: 'conductive', kind: 'interactional', note: 'carries shock' },
  { name: 'edible', kind: 'interactional', note: 'something can eat it' },
  { name: 'loud', kind: 'interactional', note: 'carries sound; wakes the room' },
  { name: 'bright', kind: 'interactional', note: 'casts light; you can be seen by it' },
  { name: 'warded', kind: 'interactional', note: 'ghosts cannot drift through it' },
  { name: 'consecrated', kind: 'interactional', note: 'the dead are unwelcome' },

  { name: 'wounded', kind: 'status', note: 'took a serious hit; a state others can read' },
  { name: 'flanked', kind: 'status', note: 'attacked outside its guard' },
  { name: 'terrified', kind: 'status', note: 'wants to leave, not to fight' },
  { name: 'rooted', kind: 'status', note: 'cannot move' },
  { name: 'stunned', kind: 'status', note: 'cannot act' },

  { name: 'owned', kind: 'custody', note: 'belongs to someone' },
  { name: 'carried', kind: 'custody', note: 'on a body' },
  { name: 'worn', kind: 'custody', note: 'in use, not in a pack' },
  { name: 'hoarded', kind: 'custody', note: 'in a place someone guards' },

  { name: 'sentient', kind: 'personhood', note: 'can hold a belief, a grudge, a goal' },
  { name: 'can_own', kind: 'personhood', note: 'property applies to it' },
  { name: 'sees_dead', kind: 'personhood', note: 'can perceive ghosts' },

  { name: 'greedy', kind: 'trait', note: 'strips a body fast and scatters it wide' },
  { name: 'proud', kind: 'trait', note: 'takes trophies it will wear' },
  { name: 'pious', kind: 'trait', note: 'buries the dead; gives loot away' },
  { name: 'hungry', kind: 'trait', note: 'eats the body and what it carried' },
  { name: 'pack', kind: 'trait', note: 'acts with others; loot goes many ways' },
];

export const TAG_NAMES = new Set(TAG_DEFS.map((t) => t.name));

export function isKnownTag(tag: string): boolean {
  return TAG_NAMES.has(tag);
}

export function tagsByKind(kind: TagKind): TagDef[] {
  return TAG_DEFS.filter((t) => t.kind === kind);
}
