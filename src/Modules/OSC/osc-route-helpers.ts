// What every OSC route shares: the request and result shapes, the result
// helpers, and resolving the clients, groups and tags a route addresses by key.
import type { OSCRouteValueList } from '@showtrak/protocol';
import type { ClientManagerType } from '../ClientManager';
import { Manager as Broadcast } from '../Broadcast';
import { Manager as GroupManager } from '../GroupManager';
import { Manager as TagManager } from '../TagManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';

// Not-yet-migrated JS manager, typed loosely until its own migration.
import { Manager as ClientManager } from '../ClientManager';

export interface RouteResult {
  ok: boolean;
  detail: string;
}

// Route params are extracted from the URL path parts, so every value is a string.
export type OSCRequest = Record<string, string>;

// Source metadata for an inbound OSC packet: the sender IP and the message's
// OSC arguments. Routes dispatch on the address alone, so arguments never
// change which route runs; the routes that take values read them from here.
// HTTP-mirrored calls carry no Args.
export interface OSCMeta {
  IP: string | null;
  Args?: OSCArg[];
}

// An OSC argument as node-osc decodes it, reduced to what a route can use.
export type OSCArg = string | number | boolean;

export type OSCRouteCallback = (
  Req: OSCRequest,
  Meta?: OSCMeta
) => RouteResult | Promise<RouteResult>;

// OSC.CreateRoute, as the route groups receive it.
export type CreateOSCRoute = (
  Path: string,
  Callback: OSCRouteCallback,
  Title?: string,
  Values?: OSCRouteValueList
) => void;

// Entity types reused from the (not-yet-migrated) managers via their typed public APIs.
type OSCGroup = NonNullable<Awaited<ReturnType<typeof GroupManager.Get>>[1]>;
type OSCClient = NonNullable<Awaited<ReturnType<ClientManagerType['GetAll']>>[1]>[number];
type OSCTag = NonNullable<Awaited<ReturnType<typeof TagManager.GetBySlug>>>;

export function failureResult(detail: unknown): RouteResult {
  return {
    ok: false,
    detail: String(detail || 'Request failed'),
  };
}

export function successResult(detail: unknown = ''): RouteResult {
  return {
    ok: true,
    detail: String(detail || ''),
  };
}

// Tell the operator why a route did nothing, and answer with the same reason.
export function refuse(Detail: string): RouteResult {
  Broadcast.emit('Notify', `OSC - ${Detail}`, 'error');
  return failureResult(Detail);
}

// Resolve a real client addressed over OSC by either its UUID or its slug
// (slugs are the friendly, human-typed key). UUID is tried first so an exact
// UUID always wins; slug is the fallback. Returns null when neither matches.
export async function resolveClientByKey(Key: string): Promise<OSCClient | null> {
  if (!Key) return null;
  const [Err, Client] = await ClientManager.Get(Key);
  if (!Err && Client) return Client;
  if (typeof ClientManager.GetBySlug === 'function') {
    return await ClientManager.GetBySlug(Key);
  }
  return null;
}

// Resolve a group addressed over OSC by either its numeric GroupID or its slug.
export async function resolveGroupByKey(Key: string): Promise<OSCGroup | null> {
  const Trimmed = String(Key ?? '').trim();
  // Slug first: a slug may itself be a number ("2").
  const BySlug = await GroupManager.GetBySlug(Trimmed);
  if (BySlug) return BySlug;
  if (/^\d+$/.test(Trimmed)) {
    const [GroupErr, Group] = await GroupManager.Get(Number(Trimmed));
    if (!GroupErr && Group) return Group;
  }
  return null;
}

export async function getGroupClients(
  GroupIDRaw: string
): Promise<[RouteResult, null, null] | [null, OSCGroup, OSCClient[]]> {
  const Group = await resolveGroupByKey(GroupIDRaw);
  if (!Group) {
    return [failureResult(`Invalid Group "${GroupIDRaw}"`), null, null];
  }

  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) {
    return [failureResult('Failed to fetch all clients'), null, null];
  }

  const GroupClients = (Clients || []).filter(
    (Client) => Number(Client.GroupID) === Number(Group.GroupID)
  );
  return [null, Group, GroupClients];
}

// Resolve a tag addressed over OSC by either its numeric TagID or its slug.
export async function resolveTagByKey(Key: string): Promise<OSCTag | null> {
  const Trimmed = String(Key ?? '').trim();
  // Slug first: a slug may itself be a number ("2").
  const BySlug = await TagManager.GetBySlug(Trimmed);
  if (BySlug) return BySlug;
  if (/^\d+$/.test(Trimmed)) {
    const [TagErr, Tag] = await TagManager.Get(Number(Trimmed));
    if (!TagErr && Tag) return Tag;
  }
  return null;
}

// Expand a tag into its member clients. Unlike a group (a single GroupID FK),
// tag membership is the dynamic Scope { Workspace, Groups[], Clients[], Tags[] },
// so a client belongs when it matches that scope, reusing the same predicate
// the script whitelist uses (Workspace = all, else by explicit UUID, group, or
// membership of another tag this one absorbs).
export async function getTagClients(
  TagKeyRaw: string
): Promise<[RouteResult, null, null] | [null, OSCTag, OSCClient[]]> {
  const Tag = await resolveTagByKey(TagKeyRaw);
  if (!Tag) {
    return [failureResult(`Invalid Tag "${TagKeyRaw}"`), null, null];
  }

  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) {
    return [failureResult('Failed to fetch all clients'), null, null];
  }

  // The tag list is needed to expand any tags this one absorbs.
  const AllTags = await TagManager.GetAllViews();
  const TagClients = (Clients || []).filter((Client) =>
    ScriptWhitelistManager.IsClientAllowed(Tag.Scope, Client, AllTags)
  );
  return [null, Tag, TagClients];
}
