// The client the view modal is editing, shared by the client editor's modules
// (./client-info-edit and its Wake on LAN and Actions panes): what was loaded
// for it, and the editor's flags. They live here alone; the other modules read
// them and write them through the setters. Also the loads that fill them.
import type {
  ClientVariableView,
  ClientView,
  FogHostView,
  FogTaskTypeView,
  GroupView,
} from '@showtrak/protocol';
import { Capabilities } from './state';
import { HandleNonFatalError } from './utils';
import { IsFogAvailable } from './fog';
import type { ClientSettingsDraft } from './lib/client-info-edit';

export interface FogState {
  Available: boolean;
  LinkedID: number | null;
  LinkedName: string | null;
  Hosts: FogHostView[];
  TaskTypes: FogTaskTypeView[];
}

const NO_FOG: FogState = {
  Available: false,
  LinkedID: null,
  LinkedName: null,
  Hosts: [],
  TaskTypes: [],
};

export interface MountedClient {
  UUID: string;
  Client: ClientView;
  Integrated: boolean;
  Groups: GroupView[];
  /** The Preferences disconnect grace a client with no override inherits;
   *  null where settings cannot be read (the Web UI). */
  InheritedGrace: number | null;
  Variables: ClientVariableView[];
  Fog: FogState;
  /** The form as it was last populated; Save is offered once it differs. */
  Baseline: ClientSettingsDraft | null;
}

export let Mounted: MountedClient | null = null;
export let Editing = false;
// One in-flight MAC or action operation at a time; buttons disable meanwhile.
export let Busy = false;
// Bumped on every mount so an async render for a client that has since been
// replaced (or closed) drops its result instead of drawing it.
export let MountToken = 0;

export function setMounted(Value: MountedClient | null): void {
  Mounted = Value;
}

export function setEditing(Value: boolean): void {
  Editing = Value;
}

export function setBusy(Value: boolean): void {
  Busy = Value;
}

/** Bump MountToken and return its new value. */
export function NextMountToken(): number {
  return ++MountToken;
}

// --- Loading -----------------------------------------------------------------

export async function LoadGroups(): Promise<GroupView[]> {
  try {
    const Groups = await window.API.GetAllGroups();
    return Array.isArray(Groups) ? Groups : [];
  } catch (err) {
    HandleNonFatalError('ClientInfoEdit:LoadGroups', err);
    return [];
  }
}

export async function LoadInheritedGrace(): Promise<number | null> {
  // The Web UI cannot read settings, so it shows the default without its value.
  if (Capabilities.isWeb) return null;
  try {
    // Imported lazily: ./settings pulls in the audio stack at module load.
    const { GetSettingValue } = await import('./settings');
    const Raw = Number(await GetSettingValue('CLIENT_OFFLINE_GRACE_SECONDS'));
    return Number.isInteger(Raw) && Raw >= 0 ? Raw : 0;
  } catch (err) {
    HandleNonFatalError('ClientInfoEdit:LoadOfflineGrace', err);
    return 0;
  }
}

export async function LoadVariables(UUID: string): Promise<ClientVariableView[]> {
  try {
    return (await window.API.GetClientVariables(UUID)) || [];
  } catch {
    return [];
  }
}

// FOG degrades rather than fails: disabled or unreachable hides everything FOG,
// and a host-list failure falls back to the backend's cached list, so opening a
// client never depends on a FOG server being up.
export async function LoadFogState(UUID: string): Promise<FogState> {
  if (!IsFogAvailable()) return NO_FOG;
  try {
    const [[LinkErr, Link], [HostsErr, Hosts], TaskTypes] = await Promise.all([
      window.API.GetFogHostLink(UUID),
      window.API.GetFogHosts(),
      window.API.GetFogTaskTypes(),
    ]);
    return {
      Available: true,
      LinkedID: !LinkErr && Link ? Link.FogHostID : null,
      LinkedName: !LinkErr && Link ? Link.FogHostName : null,
      Hosts: !HostsErr && Array.isArray(Hosts) ? Hosts : [],
      TaskTypes: Array.isArray(TaskTypes) ? TaskTypes : [],
    };
  } catch (err) {
    HandleNonFatalError('ClientInfoEdit:LoadFog', err);
    return NO_FOG;
  }
}

export async function ReloadClient(): Promise<ClientView | null> {
  if (!Mounted) return null;
  const UUID = Mounted.UUID;
  const Fresh = await window.API.GetClient(UUID);
  if (!Fresh || !Mounted || Mounted.UUID !== UUID) return null;
  Mounted.Client = Fresh;
  return Fresh;
}

export function LinkedFogHost(): FogHostView | null {
  if (!Mounted || !Mounted.Fog.LinkedID) return null;
  const ID = Mounted.Fog.LinkedID;
  return Mounted.Fog.Hosts.find((Host) => Host.FogHostID === ID) || null;
}
