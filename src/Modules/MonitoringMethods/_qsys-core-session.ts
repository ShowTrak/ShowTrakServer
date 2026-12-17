// The Q-SYS Core probe: one QRC session that logs on (when a user is set),
// reads StatusGet, then the asserted Named Controls and the design devices on
// an Active Core, and hands back what it found. The steps are described at the
// top of qsys-core.ts.
import { RunTcpSession, type TcpSession } from './_tcp-session';
import { SessionEnded, SocketFailure, type SessionProbe } from './_dsp-console-shared';
import type { DeviceCategory, DevicePlan, QsysConfig } from './_qsys-core-settings';
import {
  DescribeError,
  ERR_LOGON_REQUIRED,
  ERR_STANDBY,
  ERR_UNKNOWN_COMPONENT,
  ParseControlResult,
  ParseCoreStatus,
  QrcChannel,
  type ControlReading,
  type CoreStatus,
  type QrcError,
  type RpcCall,
  type RpcReply,
} from './_qsys-core-protocol';
import {
  ApplyDeviceError,
  ApplyDeviceResult,
  CategorizeType,
  IsAmpOutputType,
  NewDeviceReading,
  ParseComponentList,
  type DesignComponent,
  type DeviceReading,
} from './_qsys-core-devices';

// Design devices read per probe. Only status components count, but a large
// design can still expose hundreds; past this the rest are counted, not read.
export const MAX_DEVICES = 128;
// Device reads in flight at once. Enough to finish a big design in a handful
// of round trips without dropping 128 requests on the Core in one burst.
const MAX_IN_FLIGHT = 8;

// --- One-connection probe ------------------------------------------------------

export type LogonState = 'not-attempted' | 'ok' | 'rejected';

export interface CoreSnapshot {
  // A JSON-RPC answer or notification proved this is a Q-SYS Core.
  IsQsys: boolean;
  Status: CoreStatus | null;
  // Where Status came from: the StatusGet reply, or (when that never arrived)
  // the unsolicited EngineStatus notification.
  StatusSource: 'StatusGet' | 'EngineStatus' | null;
  LogonState: LogonState;
  LogonError: string | null;
  StatusGetError: string | null;
  Controls: ControlReading[] | null;
  // Why the controls were not read (Standby/Idle Core), for the debug panel.
  ControlsSkipped: string | null;
  // Design devices, in the order they were asked for. Null when not checked.
  Devices: DeviceReading[] | null;
  // Why the devices were not read (Standby/Idle Core).
  DevicesSkipped: string | null;
  // Component.GetComponents failed.
  DiscoveryError: string | null;
  // Exposed components no enabled category matched, for the debug panel.
  DevicesUnmatched: DesignComponent[] | null;
  // Matching devices beyond MAX_DEVICES, counted but not read.
  DevicesOverLimit: number;
  // A stage that did not finish inside the budget, as a human reason.
  Incomplete: string | null;
}

export type CoreProbe = SessionProbe<CoreSnapshot>;

// What a probe knows before the Core has said anything.
function EmptySnapshot(): CoreSnapshot {
  return {
    IsQsys: false,
    Status: null,
    StatusSource: null,
    LogonState: 'not-attempted',
    LogonError: null,
    StatusGetError: null,
    Controls: null,
    ControlsSkipped: null,
    Devices: null,
    DevicesSkipped: null,
    DiscoveryError: null,
    DevicesUnmatched: null,
    DevicesOverLimit: 0,
    Incomplete: null,
  };
}

// Take the StatusGet reply into the snapshot.
function ApplyStatusGet(Snapshot: CoreSnapshot, StatusReply: RpcReply): void {
  if ('Error' in StatusReply) {
    // Logon required / Standby are Q-SYS's own codes; method-not-found
    // from some other JSON-RPC server is not a Core.
    const Code = StatusReply.Error.Code;
    if (Code === ERR_LOGON_REQUIRED || Code === ERR_STANDBY) Snapshot.IsQsys = true;
    Snapshot.StatusGetError = DescribeError(StatusReply.Error);
  } else {
    const Parsed = ParseCoreStatus(StatusReply.Result);
    if (Parsed) {
      Snapshot.IsQsys = true;
      Snapshot.Status = Parsed;
      Snapshot.StatusSource = 'StatusGet';
    }
  }
}

export function QueryCore(
  Config: QsysConfig,
  ControlNames: string[],
  Devices: DevicePlan | null = null
): Promise<CoreProbe> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Snapshot = EmptySnapshot();
  let Stage = 'connect';
  const Channel = new QrcChannel((Obj) => {
    if (Obj.method !== 'EngineStatus') return;
    const Parsed = ParseCoreStatus(Obj.params);
    if (!Parsed) return;
    Snapshot.IsQsys = true;
    // Keep it only as a fallback: StatusGet also carries Platform and Status.
    if (Snapshot.StatusSource !== 'StatusGet') {
      Snapshot.Status = Parsed;
      Snapshot.StatusSource = 'EngineStatus';
    }
  });

  const Reached = (Session: TcpSession<CoreProbe>): CoreProbe => ({
    Reachable: true,
    LatencyMs: Date.now() - Session.StartedAt,
    Snapshot,
  });

  // Ending early (timeout / close): reachable if the Core said anything at all.
  const Unfinished = (Session: TcpSession<CoreProbe>, NoReplyError: string): CoreProbe => {
    if (!Channel.BytesSeen) return { Reachable: false, Error: NoReplyError, Refused: false };
    if (Snapshot.IsQsys) Snapshot.Incomplete = `The Core did not finish ${Stage} in time`;
    return Reached(Session);
  };

  return RunTcpSession<CoreProbe>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnSettle: () => Channel.Close(),
    OnData: (Chunk, Session) => {
      if (!Channel.Feed(Chunk)) Session.Finish(Reached(Session));
    },
    OnTimeout: (Session) => Unfinished(Session, `No reply from the Q-SYS Core after ${BudgetMs}ms`),
    OnError: SocketFailure,
    OnClose: (Session) => Unfinished(Session, 'Connection closed before any reply'),
    OnConnect: (Session) => {
      const Call = (Method: string, Params: unknown): Promise<RpcReply> =>
        Channel.Call(Session.Socket, Method, Params);

      void (async () => {
        try {
          if (Config.User) {
            Stage = 'logon';
            const Reply = await Call('Logon', { User: Config.User, Password: Config.Password });
            Snapshot.IsQsys = true;
            if ('Error' in Reply) {
              Snapshot.LogonState = 'rejected';
              Snapshot.LogonError = DescribeError(Reply.Error);
            } else {
              Snapshot.LogonState = 'ok';
            }
          }

          Stage = 'StatusGet';
          const StatusReply = await Call('StatusGet', 0);
          ApplyStatusGet(Snapshot, StatusReply);

          if (ControlNames.length && Snapshot.IsQsys) {
            const State = Snapshot.Status ? Snapshot.Status.State : null;
            if (!Snapshot.Status) {
              Snapshot.ControlsSkipped = 'Core status unknown';
            } else if (State !== 'Active') {
              Snapshot.ControlsSkipped = `Core is ${State || 'not Active'}`;
            } else {
              Stage = 'Control.Get';
              const Batch = await Call('Control.Get', ControlNames);
              if (!('Error' in Batch)) {
                Snapshot.Controls = ParseControlResult(ControlNames, Batch.Result);
              } else {
                // One unknown name fails the whole batch, so ask one at a time
                // to say WHICH control is missing.
                const Readings: ControlReading[] = [];
                for (const Name of ControlNames) {
                  const One = await Call('Control.Get', [Name]);
                  if ('Error' in One) {
                    Readings.push({ Name, Found: false, Error: DescribeError(One.Error) });
                  } else {
                    Readings.push(...ParseControlResult([Name], One.Result));
                  }
                }
                Snapshot.Controls = Readings;
              }
            }
          }
          if (Devices && Snapshot.IsQsys) {
            const State = Snapshot.Status ? Snapshot.Status.State : null;
            if (!Snapshot.Status) {
              Snapshot.DevicesSkipped = 'Core status unknown';
            } else if (State !== 'Active') {
              Snapshot.DevicesSkipped = `Core is ${State || 'not Active'}`;
            } else {
              const Design = {
                Key: `${Config.Address}:${Config.Port}`,
                Code: Snapshot.Status.DesignCode,
              };
              await ReadDevices(Call, Devices, Snapshot, Design, (Next) => {
                Stage = Next;
              });
            }
          }
          Session.Finish(Reached(Session));
        } catch (Err) {
          if (Err instanceof SessionEnded) return; // already settled by timeout/close
          Session.Finish({
            Reachable: false,
            Error: Err instanceof Error ? Err.message : String(Err),
            Refused: false,
          });
        }
      })();
    },
  });
}

// A design's component list, per Core, while its DesignCode stands. Listing it
// (Component.GetComponents) returns every Named Component with its Properties:
// megabytes on a big design, and it only changes when another design is pushed,
// which changes the DesignCode StatusGet already reports on every probe. Also
// dropped after DESIGN_COMPONENTS_TTL_MS, when a listed component turns out to
// be unknown, and when an action runs.
const DESIGN_COMPONENTS_TTL_MS = 10 * 60 * 1000;
export const DesignComponentsCache = new Map<
  string,
  { DesignCode: string; At: number; Components: DesignComponent[] }
>();

interface DesignRef {
  // Address:Port of the Core.
  Key: string;
  DesignCode: string | null;
}

async function GetDesignComponents(
  Call: RpcCall,
  Design: DesignRef
): Promise<{ Components: DesignComponent[] } | { Error: QrcError }> {
  const Cached = DesignComponentsCache.get(Design.Key);
  if (
    Cached &&
    Design.DesignCode &&
    Cached.DesignCode === Design.DesignCode &&
    Date.now() - Cached.At < DESIGN_COMPONENTS_TTL_MS
  ) {
    return { Components: Cached.Components };
  }
  // The QRC page lists no parameters but its example sends "test"; Q-SYS's
  // own QRWC library sends the same, so this mirrors both.
  const Listing = await Call('Component.GetComponents', 'test');
  if ('Error' in Listing) {
    DesignComponentsCache.delete(Design.Key);
    return { Error: Listing.Error };
  }
  const Components = ParseComponentList(Listing.Result);
  if (Design.DesignCode) {
    DesignComponentsCache.set(Design.Key, {
      DesignCode: Design.DesignCode,
      At: Date.now(),
      Components,
    });
  } else {
    DesignComponentsCache.delete(Design.Key);
  }
  return { Components };
}

// Choose and read the design devices. Readings are put on the Snapshot before
// any is sent, so a probe that runs out of time still reports the ones that
// answered.
async function ReadDevices(
  Call: RpcCall,
  Plan: DevicePlan,
  Snapshot: CoreSnapshot,
  Design: { Key: string; Code: string | null },
  SetStage: (Stage: string) => void
): Promise<void> {
  const Ref: DesignRef = { Key: Design.Key, DesignCode: Design.Code };
  let Wanted: Array<{ Component: DesignComponent; Category: DeviceCategory }>;
  if (Plan.Source === 'list') {
    if (!Plan.Names.length) {
      Snapshot.Devices = [];
      return;
    }
    // The Type is unknown without GetComponents. It is only fetched when
    // amplifier faults are wanted, so a listed Amp Output still gets its fault
    // LEDs read; a failure here is not fatal.
    const Types = new Map<string, string | null>();
    if (Plan.AmpFaults) {
      SetStage('Component.GetComponents');
      const Listing = await GetDesignComponents(Call, Ref);
      if ('Components' in Listing) {
        for (const Component of Listing.Components) {
          Types.set(Component.Name, Component.Type);
        }
      }
    }
    Wanted = Plan.Names.map((Name) => {
      const Type = Types.get(Name) ?? null;
      return { Component: { Name, Type }, Category: CategorizeType(Type) ?? 'other' };
    });
  } else {
    SetStage('Component.GetComponents');
    const Listing = await GetDesignComponents(Call, Ref);
    if ('Error' in Listing) {
      Snapshot.DiscoveryError = DescribeError(Listing.Error);
      return;
    }
    const Enabled = new Set(Plan.Categories);
    const Unmatched: DesignComponent[] = [];
    Wanted = [];
    for (const Component of Listing.Components) {
      const Category = CategorizeType(Component.Type);
      if (Category == null) continue; // not a device status component
      if (Enabled.has(Category)) Wanted.push({ Component, Category });
      else if (Category === 'other') Unmatched.push(Component);
    }
    Snapshot.DevicesUnmatched = Unmatched;
  }

  if (Wanted.length > MAX_DEVICES) {
    Snapshot.DevicesOverLimit = Wanted.length - MAX_DEVICES;
    Wanted = Wanted.slice(0, MAX_DEVICES);
  }
  const Readings = Wanted.map((Entry) => NewDeviceReading(Entry.Component, Entry.Category));
  Snapshot.Devices = Readings;
  if (!Readings.length) return;

  SetStage('Component.Get');
  // A few at a time, matched by id: a big design is read in a handful of round
  // trips without one burst of a hundred requests at the Core.
  let Next = 0;
  const Worker = async (): Promise<void> => {
    for (let Reading = Readings[Next++]; Reading; Reading = Readings[Next++]) {
      // Only an Amp Output component carries the channel fault LEDs, so only
      // it is read whole; everything else asks for the status control alone.
      const AllControls = Plan.AmpFaults && IsAmpOutputType(Reading.Type);
      const Reply = AllControls
        ? await Call('Component.GetControls', { Name: Reading.Name })
        : await Call('Component.Get', {
            Name: Reading.Name,
            Controls: [{ Name: Plan.StatusControl }],
          });
      if ('Error' in Reply) {
        ApplyDeviceError(Reading, Reply.Error);
        // A listed component the Core no longer knows: the list is stale.
        if (Reply.Error.Code === ERR_UNKNOWN_COMPONENT) DesignComponentsCache.delete(Ref.Key);
      } else {
        ApplyDeviceResult(Reading, Reply.Result, Plan.StatusControl, AllControls);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, Readings.length) }, Worker));
}
