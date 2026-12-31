// Tags over many things at once: how many carry each, and what a change means.
//
// Membership belongs to the tag, so a change is one rewrite of the tag's scope.
// What carries a tag through its group, another tag or "all clients" keeps it:
// taking that away would change the tag for others too (see ../tag-picker).
import type { TagScope, TagView } from '@showtrak/protocol';
import { ArrayOrEmpty } from '@showtrak/protocol/common';
import { GetTagMembershipKind, type TagBadgeEntity } from './tag-badges';

/** Touched tags only: TagID -> everything carries it, or nothing does. */
export type TagsDraft = Map<number, boolean>;

export interface TagSummary {
  State: 'on' | 'off' | 'some';
  /** How many carry it now, by any route. */
  Count: number;
  Total: number;
  /** All of them carry it through something else: there is nothing to change. */
  Locked: boolean;
}

function Members(Tag: TagView, Entities: readonly TagBadgeEntity[], AllTags: TagView[]) {
  const Own = new Set(ArrayOrEmpty(Tag.Scope?.Clients).map(String));
  const Direct = Entities.filter((Entity) => Own.has(Entity.ScopedID));
  const Inherited = Entities.filter((Entity) => {
    const Kind = GetTagMembershipKind(Tag, Entity, AllTags);
    return Kind !== null && Kind !== 'direct';
  });
  const Carrying = new Set([...Direct, ...Inherited].map((Entity) => Entity.ScopedID));
  return { Direct, Inherited, Carrying };
}

export function SummariseTag(
  Tag: TagView,
  Entities: readonly TagBadgeEntity[],
  AllTags: TagView[],
  Draft: TagsDraft
): TagSummary {
  const { Inherited, Carrying } = Members(Tag, Entities, AllTags);
  const Wanted = Draft.get(Tag.TagID);
  const Count = Wanted === undefined ? Carrying.size : Wanted ? Entities.length : Inherited.length;
  return {
    State: !Count ? 'off' : Count === Entities.length ? 'on' : 'some',
    Count,
    Total: Entities.length,
    Locked: Entities.length > 0 && Inherited.length === Entities.length,
  };
}

/** What pressing the chip does: some -> all -> none -> as it was. */
export function CycleTag(
  Tag: TagView,
  Entities: readonly TagBadgeEntity[],
  AllTags: TagView[],
  Draft: TagsDraft
): void {
  const { Direct, Carrying } = Members(Tag, Entities, AllTags);
  const All = Carrying.size === Entities.length;
  const Steps: Array<boolean | undefined> = [undefined];
  if (!All) Steps.push(true);
  if (Direct.length) Steps.push(false);
  const Next = Steps[(Steps.indexOf(Draft.get(Tag.TagID)) + 1) % Steps.length];
  if (Next === undefined) Draft.delete(Tag.TagID);
  else Draft.set(Tag.TagID, Next);
}

/** The tag's scope with the change put in, or null when it changes nothing. */
export function NextTagScope(
  Tag: TagView,
  Entities: readonly TagBadgeEntity[],
  AllTags: TagView[],
  On: boolean
): TagScope | null {
  const { Direct, Carrying } = Members(Tag, Entities, AllTags);
  const Clients = ArrayOrEmpty(Tag.Scope?.Clients).map(String);
  const Missing = Entities.filter((Entity) => !Carrying.has(Entity.ScopedID));
  if (On ? !Missing.length : !Direct.length) return null;
  const Leaving = new Set(Direct.map((Entity) => Entity.ScopedID));
  return {
    Workspace: !!Tag.Scope?.Workspace,
    Groups: [...ArrayOrEmpty(Tag.Scope?.Groups)],
    Clients: On
      ? [...Clients, ...Missing.map((Entity) => Entity.ScopedID)]
      : Clients.filter((ID) => !Leaving.has(ID)),
    Tags: [...ArrayOrEmpty(Tag.Scope?.Tags)],
  };
}
