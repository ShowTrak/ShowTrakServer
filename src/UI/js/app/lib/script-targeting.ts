// Pure targeting rules for offering a script to a client.
//
// Extracted from wire-context-menu.ts so the two conditions that decide whether
// a script appears against a machine can be tested without a DOM or a context
// menu. The menu construction stays where it was; these keep the decision.
//
// Worth being explicit about what this is and is not: the AUTHORITATIVE
// whitelist gate lives server-side in ScriptWhitelistManager.IsClientAllowed.
// This copy exists so a client that is not permitted never appears in the menu
// in the first place; it is a usability guard, not the security boundary. It
// still matters: a script offered against the wrong machine is a script an
// operator will run on the wrong machine.

import type { ClientView, ScriptWhitelistScope, TagView } from '@showtrak/protocol';
import { ScopeCoversEntity } from './scope-matching';
import {
  DescribeElevationBlock,
  GetElevationBlockReason,
  type ElevationBlockReason,
  type ElevationSubject,
} from '../../../../common/elevation';

/**
 * Whether a client is admitted by a script's per-show whitelist.
 *
 * An absent scope, or `Workspace: true`, means unrestricted; that is the
 * default for a script nobody has narrowed. Otherwise the client must be named
 * directly, belong to a whitelisted group, or carry a whitelisted tag.
 *
 * `Tags` is the full tag list, needed only to expand a tag-based whitelist
 * (tags nest). Omitting it under-matches such a whitelist, which here hides a
 * script the client may in fact run, so callers pass it.
 */
export function IsClientWhitelisted(
  Scope: ScriptWhitelistScope | null | undefined,
  Client: Pick<ClientView, 'UUID' | 'GroupID'> | null | undefined,
  Tags?: TagView[] | null
): boolean {
  if (!Scope || Scope.Workspace) return true;
  if (!Client || !Client.UUID) return false;
  return ScopeCoversEntity(
    Scope,
    { ScopedID: String(Client.UUID), GroupID: Client.GroupID ?? null },
    Tags
  );
}

/** The script fields the targeting rules read. */
type TargetableScript = {
  CompatiblePlatforms?: unknown;
  Whitelist?: ScriptWhitelistScope | null;
  isEnabled?: boolean;
  /** Set to run with administrator rights. */
  Elevated?: boolean;
};

/** A client as the targeting rules read it. */
type TargetableClient = Pick<ClientView, 'UUID' | 'GroupID' | 'OperatingSystem' | 'Outdated'>;

/**
 * Whether a script can run on this client at all: it must be enabled, its OS
 * must be supported AND the whitelist must admit it. An outdated client is sent
 * no scripts until it is updated.
 *
 * All of them are required. Dropping any produces a menu entry the author has
 * switched off, one that fails on execution (wrong OS), or one that runs
 * somewhere it was explicitly restricted away from. The catalog always sets
 * isEnabled (false for a script whose Script.json failed to parse), so only an
 * explicit false hides a script.
 */
export function IsScriptTargetable(
  Script: TargetableScript,
  Client: TargetableClient | null | undefined,
  Tags?: TagView[] | null
): boolean {
  if (Script && Script.isEnabled === false) return false;
  if (!Client || !Client.OperatingSystem || Client.Outdated) return false;
  const Compatible = Array.isArray(Script && Script.CompatiblePlatforms)
    ? (Script.CompatiblePlatforms as string[])
    : [];
  if (!Compatible.includes(Client.OperatingSystem)) return false;
  return IsClientWhitelisted(Script && Script.Whitelist, Client, Tags);
}

/**
 * The subset of clients a script may be dispatched to.
 *
 * An empty result means the script is not offered at all, rather than offered
 * and then silently doing nothing.
 */
export function ResolveScriptTargets(
  Script: TargetableScript,
  Clients: TargetableClient[] | null | undefined,
  Tags?: TagView[] | null
): string[] {
  return (Array.isArray(Clients) ? Clients : [])
    .filter((Client) => IsScriptTargetable(Script, Client, Tags))
    .map((Client) => Client.UUID);
}

/** Why a selected client won't run a script, as the menu's info popover words it. */
export type ScriptSkipReason =
  | 'Disabled'
  | 'Unsupported'
  | 'Outdated'
  | 'Offline'
  | 'Client too old'
  | 'No admin helper'
  | 'Admin helper not started'
  | 'Not encrypted'
  | 'No admin rights'
  | 'Key not accepted';

/** The same reasons a run as administrator is refused for, in the popover's few words. */
const ELEVATION_SKIP_WORDS: Record<ElevationBlockReason, ScriptSkipReason> = {
  offline: 'Offline',
  'client-too-old': 'Client too old',
  'not-installed': 'No admin helper',
  'start-failed': 'Admin helper not started',
  unencrypted: 'Not encrypted',
  unsupported: 'No admin rights',
  'key-changed': 'Key not accepted',
};

/** A client as the skip rules read it. */
type SkippableClient = TargetableClient & Pick<ClientView, 'Online'> & ElevationSubject;

/**
 * Why a script won't run on a client, or null when it will.
 *
 * Unsupported is its OS, Disabled is the whitelist and Offline is the machine
 * itself. The first that applies wins, so a client that is both offline and
 * outside the whitelist reads as Disabled: coming back online won't help it.
 *
 * A script set to run as administrator also won't run on a client that cannot
 * give it the rights (the server refuses it there, see common/elevation).
 */
export function GetScriptSkipReason(
  Script: TargetableScript,
  Client: SkippableClient | null | undefined,
  Tags?: TagView[] | null
): ScriptSkipReason | null {
  const Compatible = Array.isArray(Script && Script.CompatiblePlatforms)
    ? (Script.CompatiblePlatforms as string[])
    : [];
  if (!Client || !Client.OperatingSystem || !Compatible.includes(Client.OperatingSystem)) {
    return 'Unsupported';
  }
  if (!IsClientWhitelisted(Script && Script.Whitelist, Client, Tags)) return 'Disabled';
  if (Client.Outdated) return 'Outdated';
  if (!Client.Online) return 'Offline';
  if (Script && Script.Elevated === true) {
    const Block = GetElevationBlockReason(Client);
    if (Block) return ELEVATION_SKIP_WORDS[Block];
  }
  return null;
}

/**
 * Why a script set to run as administrator cannot be run on ANY of the clients
 * it would go to, as a sentence for the operator; null when at least one of
 * them can run it (or the script is an ordinary one). The menu greys the
 * script out for this: with nowhere to run, pressing it could only fail.
 *
 * `Targets` are the clients the script would be sent to (ResolveScriptTargets).
 */
export function GetScriptElevationBlock(
  Script: TargetableScript,
  Targets: Array<ElevationSubject | null | undefined> | null | undefined
): string | null {
  if (!Script || Script.Elevated !== true) return null;
  const List = Array.isArray(Targets) ? Targets : [];
  if (List.length === 0) return null;
  const Reasons = List.map((Client) => GetElevationBlockReason(Client));
  if (Reasons.some((Reason) => Reason === null)) return null;
  const Distinct = Array.from(new Set(Reasons)) as ElevationBlockReason[];
  if (List.length === 1) {
    return `This script runs as administrator. ${DescribeElevationBlock(Distinct[0]!)}`;
  }
  if (Distinct.length === 1) {
    const Shared: Record<ElevationBlockReason, string> = {
      offline: 'they are all offline.',
      'client-too-old': 'they all need ShowTrak Client 3.32.0 or newer.',
      'not-installed': 'the administrator helper is not installed on any of them.',
      'start-failed': 'the administrator helper did not start on any of them.',
      unencrypted: 'none of them is on an encrypted connection.',
      unsupported: 'none of them has a way to run a script as administrator.',
      'key-changed': 'they all connected with a different encryption key from the one on record.',
    };
    return `This script runs as administrator, and none of the selected clients can run it: ${Shared[Distinct[0]!]}`;
  }
  return 'This script runs as administrator, and none of the selected clients can run it. The info icon says why for each.';
}
