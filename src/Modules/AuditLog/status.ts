// Status changes for the audit log (pure).
//
// What is logged is deliberately narrow: each entity's top-level state
// (connected/online, offline, degraded, recovered), and the things an operator
// has chosen to monitor on it: monitored USB devices, displays, audio
// endpoints, network interfaces, storage volumes, services and applications,
// system checks, FreeKiosk metric alarms and a monitor's checks. Unmonitored hardware coming and going
// is not, and neither is a heartbeat.
//
// Every function here compares a fresh snapshot with what was seen last time
// and returns the entries to write plus the state to keep. Nothing reads the
// clock or the managers, so each transition is testable on its own.
//
// ShowTrak clients live in ./status-client and the monitored items they are
// judged on in ./status-items; dummy clients, FreeKiosk terminals and monitors
// are below.
import { Device, Entity, Line } from './message';
import type { SummaryPart } from './message';
import { Rows, StringList, Text, type Entry, type Row } from './status-items';

export {
  ClientDisplayName,
  DiffClientStatus,
  NewClientAuditState,
  type ClientAuditState,
  type ClientStatusLike,
} from './status-client';
export { DescribeDisplayMode } from './status-items';

// ---- Dummy clients -------------------------------------------------------------

export interface DummyStatusLike {
  UUID?: unknown;
  Nickname?: unknown;
  DummyID?: unknown;
  State?: unknown;
  DegradedWarnings?: unknown;
}

// A dummy's state machine: IDLE (never heard from, or reset), ONLINE,
// DEGRADED (one heartbeat missed), OFFLINE. Idle is not news: it is either
// where it starts or the result of a reset, which is logged as the action.
export function DiffDummyStatus(
  Previous: string | undefined,
  Dummy: DummyStatusLike
): { State: string; Entries: Entry[] } {
  const State = Text(Dummy.State).toUpperCase() || 'IDLE';
  const Before = Previous || 'IDLE';
  const UUID = Text(Dummy.UUID);
  if (!UUID || State === Before || State === 'IDLE') return { State, Entries: [] };
  const Name = Text(Dummy.Nickname) || Text(Dummy.DummyID) || UUID;
  const Entry = (Severity: Entry['Severity'], Word: string, Details: string[] = []): Entry => ({
    EntityType: 'dummy',
    EntityID: UUID,
    EntityName: Name,
    Category: 'status',
    Severity,
    Summary: Line(Entity(Name), ` ${Word}`),
    Details,
  });
  if (State === 'ONLINE') {
    return { State, Entries: [Entry('success', Before === 'DEGRADED' ? 'Recovered' : 'Online')] };
  }
  if (State === 'DEGRADED') {
    return { State, Entries: [Entry('warning', 'Degraded', StringList(Dummy.DegradedWarnings))] };
  }
  if (State === 'OFFLINE') return { State, Entries: [Entry('error', 'Offline')] };
  return { State, Entries: [] };
}

// ---- FreeKiosk terminals ---------------------------------------------------------

export interface FreeKioskStatusLike {
  UUID?: unknown;
  Nickname?: unknown;
  Hostname?: unknown;
  State?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  Alarms?: unknown;
  LastError?: unknown;
}

export interface FreeKioskAuditState {
  Online: boolean;
  Degraded: boolean;
  Alarms: Map<string, string>;
}

export function DiffFreeKioskStatus(
  Previous: FreeKioskAuditState | undefined,
  Terminal: FreeKioskStatusLike
): { State: FreeKioskAuditState | undefined; Entries: Entry[] } {
  const UUID = Text(Terminal.UUID);
  // IDLE: never polled yet, so nothing is known.
  if (!UUID || Text(Terminal.State).toUpperCase() === 'IDLE')
    return { State: Previous, Entries: [] };
  const Name = Text(Terminal.Nickname) || Text(Terminal.Hostname) || UUID;
  const Entries: Entry[] = [];
  const Say = (Severity: Entry['Severity'], Parts: SummaryPart[], Details: string[] = []) =>
    Entries.push({
      EntityType: 'freekiosk',
      EntityID: UUID,
      EntityName: Name,
      Category: 'status',
      Severity,
      Summary: Line(...Parts),
      Details,
    });
  const Online = !!Terminal.Online;
  const State: FreeKioskAuditState = Previous
    ? { ...Previous, Alarms: new Map(Previous.Alarms) }
    : { Online: !Online, Degraded: false, Alarms: new Map() };

  if (!Online) {
    if (State.Online || !Previous) {
      Say('error', [Entity(Name), ' Offline'], [Text(Terminal.LastError)].filter(Boolean));
    }
    // An unreachable terminal reports no metrics, so its alarms are frozen
    // until it answers again and are judged against that reading.
    State.Online = false;
    return { State, Entries };
  }
  if (!State.Online) Say('success', [Entity(Name), Previous ? ' Back Online' : ' Online']);
  State.Online = true;

  const Alarms = new Map<string, Row>();
  for (const Alarm of Rows(Terminal.Alarms)) {
    const Key = Text(Alarm.Key);
    if (Key) Alarms.set(Key, Alarm);
  }
  for (const [Key, Alarm] of Alarms) {
    if (State.Alarms.has(Key)) continue;
    Say('warning', [Device(Text(Alarm.Label) || Key)], [Text(Alarm.Reason)].filter(Boolean));
  }
  for (const [Key, Label] of State.Alarms) {
    if (!Alarms.has(Key)) Say('success', [Device(Label), ' back to normal']);
  }
  State.Alarms = new Map([...Alarms].map(([Key, Alarm]) => [Key, Text(Alarm.Label) || Key]));

  const Degraded = !!Terminal.Degraded;
  if (Degraded && !State.Degraded) Say('warning', [Entity(Name), ' Degraded']);
  else if (!Degraded && State.Degraded) Say('success', [Entity(Name), ' Recovered']);
  State.Degraded = Degraded;
  return { State, Entries };
}

// ---- Monitors ----------------------------------------------------------------------

export interface MonitorStatusLike {
  TargetID?: unknown;
  Nickname?: unknown;
  Address?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  LastChecked?: unknown;
  LastError?: unknown;
  Checks?: unknown;
}

interface Verdict {
  Online: boolean;
  Degraded: boolean;
}

export interface MonitorAuditState {
  Target: Verdict | null;
  Checks: Map<string, Verdict>;
}

function VerdictWord(Before: Verdict | null, After: Verdict): [Entry['Severity'], string] | null {
  if (!After.Online) return Before && !Before.Online ? null : ['error', 'Offline'];
  if (After.Degraded)
    return Before && Before.Online && Before.Degraded ? null : ['warning', 'Degraded'];
  if (!Before) return ['success', 'Online'];
  if (!Before.Online) return ['success', 'Back Online'];
  if (Before.Degraded) return ['success', 'Recovered'];
  return null;
}

export function MonitorDisplayName(Target: MonitorStatusLike): string {
  return Text(Target.Nickname) || Text(Target.Address) || `Monitor ${Text(Target.TargetID)}`;
}

export function DiffMonitorStatus(
  Previous: MonitorAuditState | undefined,
  Target: MonitorStatusLike
): { State: MonitorAuditState; Entries: Entry[] } {
  const State: MonitorAuditState = Previous
    ? { Target: Previous.Target, Checks: new Map(Previous.Checks) }
    : { Target: null, Checks: new Map() };
  const Entries: Entry[] = [];
  const TargetID = Text(Target.TargetID);
  if (!TargetID) return { State, Entries };
  const Name = MonitorDisplayName(Target);
  const Say = (Severity: Entry['Severity'], Parts: SummaryPart[], Details: string[] = []) =>
    Entries.push({
      EntityType: 'monitor',
      EntityID: TargetID,
      EntityName: Name,
      Category: 'status',
      Severity,
      Summary: Line(...Parts),
      Details,
    });

  // Checks first: a check going down is why its monitor turns degraded.
  const Live = new Set<string>();
  for (const Check of Rows(Target.Checks)) {
    const CheckID = Text(Check.CheckID);
    if (!CheckID) continue;
    Live.add(CheckID);
    if (Check.LastChecked === null || Check.LastChecked === undefined) continue;
    const After: Verdict = { Online: !!Check.Online, Degraded: !!Check.Degraded };
    const Before = State.Checks.get(CheckID) || null;
    State.Checks.set(CheckID, After);
    // A check's first verdict is only news when it is a fault; the monitor's
    // own first verdict below already says it is being watched.
    if (!Before && After.Online && !After.Degraded) continue;
    const Word = VerdictWord(Before, After);
    if (!Word) continue;
    const CheckName = Text(Check.Name) || Text(Check.Method) || `Check ${CheckID}`;
    const Error = Word[0] === 'success' ? '' : Text(Check.LastError);
    Say(Word[0], [Device(CheckName), ` ${Word[1]}`], Error ? [Error] : []);
  }
  for (const CheckID of [...State.Checks.keys()])
    if (!Live.has(CheckID)) State.Checks.delete(CheckID);

  if (Target.LastChecked !== null && Target.LastChecked !== undefined) {
    const After: Verdict = { Online: !!Target.Online, Degraded: !!Target.Degraded };
    const Word = VerdictWord(State.Target, After);
    State.Target = After;
    if (Word) {
      const Error = Word[0] === 'success' ? '' : Text(Target.LastError);
      Say(Word[0], [Entity(Name), ` ${Word[1]}`], Error ? [Error] : []);
    }
  }
  return { State, Entries };
}
