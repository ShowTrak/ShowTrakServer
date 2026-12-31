// What a bulk edit is about: the selected things, looked up and sorted by kind.
//
// A selection is a list of keys: a bare UUID for a client, or a prefix and an id
// for everything else. The things are looked up again for every save, so a bulk
// edit always compares with what the server holds now.
import type {
  ClientView,
  DummyClientView,
  FreeKioskTerminalView,
  MonitoringCheckView,
  MonitoringTargetView,
} from '@showtrak/protocol';
import { IsIntegratedClientEntity } from '../state/client-labels';

/** One check, with the monitor it belongs to: that is what saves it. */
export interface BulkCheck {
  Monitor: MonitoringTargetView;
  Check: MonitoringCheckView;
}

export interface BulkTargets {
  /** ShowTrak Clients. */
  Clients: ClientView[];
  /** SDK clients: they run no scripts and report no hardware. */
  SdkClients: ClientView[];
  Monitors: MonitoringTargetView[];
  /** The checks of the selected monitors, and those selected on their own. */
  Checks: BulkCheck[];
  Dummies: DummyClientView[];
  Kiosks: FreeKioskTerminalView[];
  /** How many things were selected; a monitor counts once, not once per check. */
  Count: number;
}

export interface BulkSources {
  Clients: readonly ClientView[];
  Monitors: readonly MonitoringTargetView[];
  Dummies: readonly DummyClientView[];
  Kiosks: readonly FreeKioskTerminalView[];
}

/** What this surface may change (a Web UI permission each). */
export interface BulkPermissions {
  canManageClients: boolean;
  canManageMonitoring: boolean;
}

/** What anything editable is called on screen. */
export function BulkTargetName(Target: {
  Nickname?: string | null;
  Hostname?: string | null;
  UUID?: string;
}): string {
  return String(Target.Nickname || Target.Hostname || Target.UUID || 'Unnamed');
}

export function BulkCheckName({ Monitor, Check }: BulkCheck): string {
  const Name = String(Check.Name || Check.Address || Check.Method);
  return `${BulkTargetName(Monitor)} - ${Name}`;
}

/**
 * Look up a selection. Keys that name nothing (deleted meanwhile, or a device
 * waiting for adoption) are left out, as is whatever this surface may not edit,
 * and an outdated client: that can only be updated.
 */
export function ResolveBulkTargets(
  Selection: readonly string[],
  Sources: BulkSources,
  Permissions: BulkPermissions
): BulkTargets {
  const Out: BulkTargets = {
    Clients: [],
    SdkClients: [],
    Monitors: [],
    Checks: [],
    Dummies: [],
    Kiosks: [],
    Count: 0,
  };
  const Keys = new Set(Selection.map(String));
  if (Permissions.canManageClients) {
    for (const Client of Sources.Clients) {
      if (!Client || !Keys.has(String(Client.UUID)) || Client.Outdated) continue;
      (IsIntegratedClientEntity(Client) ? Out.SdkClients : Out.Clients).push(Client);
      Out.Count += 1;
    }
  }
  if (Permissions.canManageMonitoring) {
    for (const Monitor of Sources.Monitors) {
      if (!Monitor) continue;
      const Whole = Keys.has(`monitor:${Monitor.TargetID}`);
      if (Whole) {
        Out.Monitors.push(Monitor);
        Out.Count += 1;
      }
      for (const Check of Monitor.Checks || []) {
        if (!Whole && !Keys.has(`check:${Check.CheckID}`)) continue;
        Out.Checks.push({ Monitor, Check });
        if (!Whole) Out.Count += 1;
      }
    }
    for (const Dummy of Sources.Dummies) {
      if (!Dummy || !Keys.has(`dummy:${Dummy.UUID}`)) continue;
      Out.Dummies.push(Dummy);
      Out.Count += 1;
    }
    for (const Kiosk of Sources.Kiosks) {
      if (!Kiosk || !Keys.has(`kiosk:${Kiosk.UUID}`)) continue;
      Out.Kiosks.push(Kiosk);
      Out.Count += 1;
    }
  }
  return Out;
}

/** One monitor on its own: only its checks have anything to edit together. */
export function IsSingleMonitor(Targets: BulkTargets): boolean {
  return Targets.Count === 1 && Targets.Monitors.length === 1;
}

/**
 * The name of the menu row and of the window, or null when there is nothing to
 * edit together: fewer than two things, or one monitor with fewer than two checks.
 */
export function BulkEditTitle(Targets: BulkTargets): string | null {
  if (Targets.Count >= 2) return `Edit ${Targets.Count} Targets`;
  if (IsSingleMonitor(Targets) && Targets.Checks.length >= 2) {
    return `Edit ${Targets.Checks.length} Checks`;
  }
  return null;
}
