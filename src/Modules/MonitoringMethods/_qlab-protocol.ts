// The QLab OSC conversation shared by the QLab checks (qlab4, qlab5): the
// override flags, matching a workspace, QLab's JSON reply envelope and its
// running-cue list. Pure.
import type { OscMessage } from './_osc-shared';

// The set of override flags we track. Overrides are GLOBAL (application-level) in
// QLab, addressed `/overrides/{key}` (NOT workspace-scoped) and are queried with
// no argument (read), replying with a boolean: true = that subsystem is enabled
// (normal); false = overridden/suppressed. Querying a key QLab doesn't recognise
// simply yields no reply (harmless).
export const OVERRIDE_KEYS = [
  'dmxOutputEnabled',
  'midiInputEnabled',
  'midiOutputEnabled',
  'mscInputEnabled',
  'mscOutputEnabled',
  'sysexInputEnabled',
  'sysexOutputEnabled',
  'networkExternalInputEnabled',
  'networkExternalOutputEnabled',
  'networkLocalInputEnabled',
  'networkLocalOutputEnabled',
  'timecodeInputEnabled',
  'timecodeOutputEnabled',
] as const;

export type OverrideKey = (typeof OVERRIDE_KEYS)[number];

// --- Workspace matching -----------------------------------------------------

export function NormalizeWorkspace(Value: unknown): string {
  return String(Value == null ? '' : Value)
    .trim()
    .toLowerCase()
    .replace(/\.qlab[45]?$/, '');
}

export interface QLabWorkspaceInfo {
  uniqueID?: unknown;
  displayName?: unknown;
}

export function WorkspaceMatches(Workspace: unknown, Wanted: unknown): boolean {
  if (!Workspace || typeof Workspace !== 'object') return false;
  const Ws = Workspace as QLabWorkspaceInfo;
  const WantedRaw = String(Wanted).trim().toLowerCase();
  const WantedNorm = NormalizeWorkspace(Wanted);
  if (!WantedNorm) return false;
  const UniqueID = Ws.uniqueID == null ? '' : String(Ws.uniqueID).trim().toLowerCase();
  if (UniqueID && (UniqueID === WantedRaw || UniqueID === WantedNorm)) return true;
  if (Ws.displayName != null && NormalizeWorkspace(Ws.displayName) === WantedNorm) return true;
  return false;
}

// Whether an entry of QLab's list of workspaces is the one with this unique ID.
export function IsWorkspaceWithID(Workspace: unknown, ID: string | null): boolean {
  if (!ID || !Workspace || typeof Workspace !== 'object') return false;
  const UniqueID = (Workspace as QLabWorkspaceInfo).uniqueID;
  return UniqueID != null && String(UniqueID) === ID;
}

// --- QLab reply envelope ----------------------------------------------------

export interface QLabReply {
  Address: string;
  Status: string;
  Data: unknown;
  WorkspaceID: string | null;
}

// QLab answers a query with an OSC message to `/reply/...` whose single string
// argument is a JSON envelope: {workspace_id, address, status, data}. Parse it.
// Returns null for anything that isn't a well-formed reply envelope.
export function ParseQLabReply(Message: OscMessage): QLabReply | null {
  if (!Message || typeof Message.Address !== 'string') return null;
  if (!Message.Address.startsWith('/reply')) return null;
  const Arg = Array.isArray(Message.Args) ? Message.Args.find((A) => typeof A === 'string') : null;
  if (typeof Arg !== 'string') return null;
  try {
    const Obj = JSON.parse(Arg) as Record<string, unknown>;
    if (!Obj || typeof Obj !== 'object') return null;
    const Address =
      typeof Obj.address === 'string' ? Obj.address : Message.Address.replace(/^\/reply/, '');
    return {
      Address,
      Status: typeof Obj.status === 'string' ? Obj.status : 'ok',
      Data: 'data' in Obj ? Obj.data : undefined,
      WorkspaceID: typeof Obj.workspace_id === 'string' ? Obj.workspace_id : null,
    };
  } catch {
    return null;
  }
}

// The key a reply is matched to its request on: the address with any
// `/workspace/<id>` prefix removed, since whether QLab echoes the prefix back
// is not something to depend on.
export function ReplyKey(Address: string): string {
  return String(Address || '').replace(/^\/workspace\/[^/]+/, '');
}

export function IsReportedFlag(Data: unknown): boolean {
  return typeof Data === 'boolean' || typeof Data === 'number';
}

// Why QLab refused a message, from its reply status. Shown to the operator
// verbatim, so it names the setting that fixes it.
export function DescribeRefusal(Status: string): string {
  if (Status === 'denied') {
    return 'QLab denied the command: this connection lacks control access. Set an OSC passcode with control access in QLab (Workspace Settings → Network) and enter it on this check';
  }
  if (Status === 'badpass') return 'QLab rejected the OSC passcode';
  return 'QLab could not carry out the command';
}

// --- Cue lists ------------------------------------------------------------------

export interface QLabCueRef {
  uniqueID: string;
  number: string;
  name: string;
  listName: string;
}

// Coerce QLab's runningOrPausedCues data into a clean cue-ref array.
export function NormalizeCueList(Data: unknown): QLabCueRef[] {
  if (!Array.isArray(Data)) return [];
  const Out: QLabCueRef[] = [];
  for (const Item of Data) {
    if (!Item || typeof Item !== 'object') continue;
    const C = Item as Record<string, unknown>;
    Out.push({
      uniqueID: C.uniqueID == null ? '' : String(C.uniqueID),
      number: C.number == null ? '' : String(C.number),
      name: C.name == null ? '' : String(C.name),
      listName: C.listName == null ? '' : String(C.listName),
    });
  }
  return Out;
}
