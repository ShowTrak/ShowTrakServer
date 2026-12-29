// The view modal's history: which entity it is showing, and loading that
// entity's sample series, with the bookkeeping that decides when a live push
// reloads them. Split out of ./monitoring-history-modal, which draws the series
// and still exports every name it used to export from here.
import {
  AllClients,
  DummyClients,
  FreeKioskTerminals,
  MonitorHistoryModalContext,
  MonitoringTargets,
  setMonitorHistorySeries,
} from './state';
import type { MonitorHistorySeriesEntry } from './state';
import { MONITOR_HISTORY_WINDOW_MS } from './lib/history-window';
import type {
  ClientApplicationHistorySeries,
  ClientAudioHistorySeries,
  ClientNetworkHistorySeries,
  ClientStorageHistorySeries,
  ClientServiceHistorySeries,
  ClientDisplayHistorySeries,
  ClientUSBHistorySeries,
  ClientView,
  DummyClientView,
  FreeKioskTerminalView,
  FreeKioskMetricSample,
  HistorySample,
  MonitoringTargetView,
} from '@showtrak/protocol';
import { HandleNonFatalError } from './utils';
import { SYSTEM_CHECK_ORDER } from './lib/system-health';
import { SetFreeKioskSeries } from './freekiosk-modal';

// Discriminated view-model for the currently-open monitor history modal.
export type MonitorHistoryEntity =
  | { type: 'target'; id: number; title: string; target: MonitoringTargetView }
  | { type: 'dummy'; id: string; title: string; dummy: DummyClientView }
  | { type: 'freekiosk'; id: string; title: string; terminal: FreeKioskTerminalView }
  | { type: 'client'; id: string; title: string; client: ClientView | null };

// The history modal is target-centric: it renders an overall status timeline
// plus one timeline per dependent check (or a single dummy-client timeline).
export function ResolveMonitorHistoryContextEntity(): MonitorHistoryEntity | null {
  const Context = MonitorHistoryModalContext;
  if (!Context || !Context.type) return null;
  if (Context.type === 'target') {
    const target = MonitoringTargets.find((T) => Number(T.TargetID) === Number(Context.id));
    if (!target) return null;
    return {
      type: 'target',
      id: Number(target.TargetID),
      title: target.Nickname || target.Address || `Target ${target.TargetID}`,
      target,
    };
  }
  if (Context.type === 'dummy') {
    const id = String(Context.id || '').trim();
    const dummy = DummyClients.find((D) => String(D.UUID) === id);
    if (!dummy) return null;
    return {
      type: 'dummy',
      id,
      title: dummy.Nickname || dummy.DummyID || 'Dummy Client',
      dummy,
    };
  }
  if (Context.type === 'freekiosk') {
    const id = String(Context.id || '').trim();
    const terminal = FreeKioskTerminals.find((K) => String(K.UUID) === id);
    if (!terminal) return null;
    return {
      type: 'freekiosk',
      id,
      title: terminal.Nickname || terminal.Address || 'FreeKiosk Terminal',
      terminal,
    };
  }
  if (Context.type === 'client') {
    const id = String(Context.id || '').trim();
    const client = AllClients.find((C) => C && String(C.UUID) === id);
    if (!client) return { type: 'client', id, title: 'Client Info', client: null };
    return {
      type: 'client',
      id,
      title: client.Nickname || client.Hostname || 'Client Info',
      client,
    };
  }
  return null;
}

export function IsMonitorHistoryContextFor(entityType: string, id: string | number) {
  if (!MonitorHistoryModalContext || MonitorHistoryModalContext.type !== entityType) return false;
  if (entityType === 'target') return Number(MonitorHistoryModalContext.id) === Number(id);
  if (entityType === 'dummy')
    return String(MonitorHistoryModalContext.id || '') === String(id || '');
  if (entityType === 'client')
    return String(MonitorHistoryModalContext.id || '') === String(id || '');
  if (entityType === 'freekiosk')
    return String(MonitorHistoryModalContext.id || '') === String(id || '');
  return false;
}

// Fetch the raw sample series backing the open modal. For a monitoring target
// this pulls one series per check; for a dummy client it pulls its single
// uptime series.
// Loads never overlap. Each fills a fresh set of series across many awaits and
// swaps it in whole at the end, so two at once (the modal reloads on client
// heartbeats and monitor updates) cannot interleave, a render that lands
// mid-load draws the last complete set rather than a half-filled one, and a
// slow IPC round cannot let them pile up. A forced call that lands mid-load
// joins it and causes exactly one more load after it, which reads the context
// as it is by then; every caller's promise settles only once the latest load is
// in, so a render after awaiting it always draws current data.
let HistoryLoadInFlight: Promise<void> | null = null;
let HistoryLoadAgain = false;

// Live pushes (a client heartbeat every second, every monitor update) reload
// the open modal's history at most this often. Each reload is a round of IPC
// reads (ten for a client), and every one of them used to run on every push.
// Between reloads the status cards still update on every push, as they read
// the live entity; only the timelines wait, and a change of state does not:
// a render that draws a different set of states than the last load saw forces
// a reload at once (see NoteRenderedHistoryStates).
export const HISTORY_RELOAD_INTERVAL_MS = 15 * 1000;

// How far back a load asks for. The timelines and charts draw the last hour;
// the margin covers a browser whose clock runs ahead of the server's (the
// server applies the window by its own clock). The metric series (CPU and
// memory, FreeKiosk readings) are still read whole: their charts carry the
// last reading before the window forward into it.
export const HISTORY_FETCH_WINDOW_MS = MONITOR_HISTORY_WINDOW_MS + 10 * 60 * 1000;

// The status-history reads take an optional trailing window (see
// main/registrars/monitoring.ts). The shared preload typings predate it.
interface WindowedHistoryApi {
  GetMonitoringCheckHistory(CheckID: number, WindowMs?: number): Promise<HistorySample[]>;
  GetDummyClientHistory(UUID: string, WindowMs?: number): Promise<HistorySample[]>;
  GetClientHistory(UUID: string, WindowMs?: number): Promise<HistorySample[]>;
  GetClientApplicationHistory(
    UUID: string,
    WindowMs?: number
  ): Promise<ClientApplicationHistorySeries[]>;
  GetClientUSBHistory(UUID: string, WindowMs?: number): Promise<ClientUSBHistorySeries[]>;
  GetClientDisplayHistory(UUID: string, WindowMs?: number): Promise<ClientDisplayHistorySeries[]>;
  GetClientAudioHistory(UUID: string, WindowMs?: number): Promise<ClientAudioHistorySeries[]>;
  GetClientNetworkHistory(UUID: string, WindowMs?: number): Promise<ClientNetworkHistorySeries[]>;
  GetClientStorageHistory(UUID: string, WindowMs?: number): Promise<ClientStorageHistorySeries[]>;
  GetClientServiceHistory(UUID: string, WindowMs?: number): Promise<ClientServiceHistorySeries[]>;
  GetClientSystemCheckHistory(
    UUID: string,
    WindowMs?: number
  ): Promise<Array<{ CheckKey?: string; samples?: HistorySample[] }>>;
}

function HistoryApi(): WindowedHistoryApi {
  return window.API as unknown as WindowedHistoryApi;
}

/** The entity a load or render is for, as one comparable key. */
export function HistoryContextKey(
  Context: { type?: string; id?: string | number } | null | undefined
): string | null {
  if (!Context || !Context.type) return null;
  return `${Context.type}:${String(Context.id ?? '')}`;
}

/** The last load: which entity, and when it started. */
export interface HistoryLoadStamp {
  Key: string;
  At: number;
}

/**
 * Whether a live push should reload the history: a different entity than the
 * last load, or that load is HISTORY_RELOAD_INTERVAL_MS old. Pure.
 */
export function HistoryReloadDue(
  Last: HistoryLoadStamp | null,
  Key: string | null,
  Now: number,
  IntervalMs: number = HISTORY_RELOAD_INTERVAL_MS
): boolean {
  if (!Key) return false;
  if (!Last || Last.Key !== Key) return true;
  return Now - Last.At >= IntervalMs || Now < Last.At;
}

let LastHistoryLoad: HistoryLoadStamp | null = null;
// The states the first render after the last load drew (null until then).
let HistoryStatesAtLoad: string | null = null;
// Which entity the series in MonitorHistorySeries belong to.
let HistorySeriesKey: string | null = null;

/**
 * Load the open modal's history. A live push calls it bare and gets a reload
 * only when one is due (HistoryReloadDue); opening the modal, or anything else
 * that must have fresh data, passes Force.
 */
export function LoadHistorySamplesForContext(Options: { Force?: boolean } = {}): Promise<void> {
  if (HistoryLoadInFlight) {
    // A forced load must see the context as it is now, so it queues another
    // round; a live push just waits for the one already running.
    if (Options.Force) HistoryLoadAgain = true;
    return HistoryLoadInFlight;
  }
  const Key = HistoryContextKey(MonitorHistoryModalContext);
  if (!Options.Force && Key && !HistoryReloadDue(LastHistoryLoad, Key, Date.now())) {
    return Promise.resolve();
  }
  HistoryLoadInFlight = (async () => {
    try {
      // A failed load still runs the one queued behind it; only a failure of
      // the last load reaches the callers.
      let LastErr: unknown = null;
      do {
        HistoryLoadAgain = false;
        LastErr = null;
        try {
          await LoadHistorySamplesOnce();
        } catch (Err) {
          LastErr = Err;
        }
      } while (HistoryLoadAgain);
      if (LastErr) throw LastErr;
    } finally {
      HistoryLoadInFlight = null;
    }
  })();
  return HistoryLoadInFlight;
}

/**
 * After a render: if the states it drew differ from those drawn right after
 * the last load, something changed state since, and the timelines should show
 * it now rather than at the next timed reload.
 */
export function NoteRenderedHistoryStates(
  Key: string | null,
  States: string,
  Rerender: () => void
) {
  if (!Key || !LastHistoryLoad || LastHistoryLoad.Key !== Key) return;
  if (HistoryStatesAtLoad === null) {
    HistoryStatesAtLoad = States;
    return;
  }
  if (HistoryStatesAtLoad === States) return;
  HistoryStatesAtLoad = States;
  LoadHistorySamplesForContext({ Force: true })
    .then(() => {
      if (HistoryContextKey(MonitorHistoryModalContext) === Key) Rerender();
    })
    .catch((Err) => HandleNonFatalError('Monitoring:ReloadHistoryOnStateChange', Err));
}

async function LoadHistorySamplesOnce() {
  const LoadKey = HistoryContextKey(MonitorHistoryModalContext);
  // Another entity's series must not be drawn under this one while it loads.
  if (LoadKey !== HistorySeriesKey) setMonitorHistorySeries([]);
  HistorySeriesKey = LoadKey;
  LastHistoryLoad = LoadKey ? { Key: LoadKey, At: Date.now() } : null;
  HistoryStatesAtLoad = null;
  const entity = ResolveMonitorHistoryContextEntity();
  if (!entity) {
    setMonitorHistorySeries([]);
    return;
  }
  if (entity.type === 'freekiosk') {
    // A terminal has ~60 series, so they come back in one call rather than
    // one call per metric.
    try {
      SetFreeKioskSeries(await window.API.GetFreeKioskHistory(entity.id));
    } catch {
      SetFreeKioskSeries([]);
    }
    return;
  }
  const Api = HistoryApi();
  const Window = HISTORY_FETCH_WINDOW_MS;
  const Series: MonitorHistorySeriesEntry[] = [];
  // Swapped in whole once complete (see above), unless the modal moved on to
  // another entity while this one was loading.
  const Commit = () => {
    if (HistoryContextKey(MonitorHistoryModalContext) === LoadKey) setMonitorHistorySeries(Series);
  };
  if (entity.type === 'target') {
    const checks = Array.isArray(entity.target.Checks) ? entity.target.Checks : [];
    for (const check of checks) {
      if (!check || check.CheckID == null) continue;
      let samples: HistorySample[] = [];
      try {
        samples = await Api.GetMonitoringCheckHistory(Number(check.CheckID), Window);
      } catch {
        samples = [];
      }
      Series.push({
        checkID: Number(check.CheckID),
        samples: Array.isArray(samples) ? samples : [],
      });
    }
    Commit();
    return;
  }
  if (entity.type === 'dummy') {
    let samples: HistorySample[] = [];
    try {
      samples = await Api.GetDummyClientHistory(String(entity.id), Window);
    } catch {
      samples = [];
    }
    Series.push({ dummy: true, samples: Array.isArray(samples) ? samples : [] });
  }
  if (entity.type === 'client') await LoadClientSeries(Api, String(entity.id), Series);
  Commit();
}

/** One kind of critical item a client watches: reading its series, and each series' entry. */
interface ClientItemSeriesKind {
  Read(Api: WindowedHistoryApi, UUID: string, WindowMs: number): Promise<unknown[]>;
  Entry(Item: unknown): MonitorHistorySeriesEntry | null;
}

// Each entry drives its own status timeline in the modal, mirroring per-check
// monitoring rows. Read in this order, one after another.
const CLIENT_ITEM_SERIES: ClientItemSeriesKind[] = [
  // Per-critical-application running/not-running series.
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientApplicationHistory(UUID, WindowMs),
    Entry: (Item) => {
      const App = Item as ClientApplicationHistorySeries | null;
      if (!App || !App.Key) return null;
      return {
        applicationKey: String(App.Key),
        applicationName: App.Name ? String(App.Name) : String(App.Key),
        samples: Array.isArray(App.samples) ? App.samples : [],
      };
    },
  },
  // Per-critical-USB-device connected/disconnected series.
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientUSBHistory(UUID, WindowMs),
    Entry: (Item) => {
      const Device = Item as ClientUSBHistorySeries | null;
      if (!Device || !Device.Serial) return null;
      return {
        usbSerial: String(Device.Serial),
        usbName: Device.Name ? String(Device.Name) : String(Device.Serial),
        samples: Array.isArray(Device.samples) ? Device.samples : [],
      };
    },
  },
  // Per-critical-display connected/changed/missing series.
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientDisplayHistory(UUID, WindowMs),
    Entry: (Item) => {
      const Display = Item as ClientDisplayHistorySeries | null;
      if (!Display || !Display.DisplayID) return null;
      return {
        displayID: String(Display.DisplayID),
        displayName: Display.Name ? String(Display.Name) : String(Display.DisplayID),
        samples: Array.isArray(Display.samples) ? Display.samples : [],
      };
    },
  },
  // Per-critical-audio-endpoint series (connected / conditions broken / missing).
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientAudioHistory(UUID, WindowMs),
    Entry: (Item) => {
      const Endpoint = Item as ClientAudioHistorySeries | null;
      if (!Endpoint || !Endpoint.EndpointID) return null;
      return {
        audioEndpointID: String(Endpoint.EndpointID),
        audioName: Endpoint.Name ? String(Endpoint.Name) : String(Endpoint.EndpointID),
        samples: Array.isArray(Endpoint.samples) ? Endpoint.samples : [],
      };
    },
  },
  // Per-critical-network-interface series (connected / conditions broken / missing).
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientNetworkHistory(UUID, WindowMs),
    Entry: (Item) => {
      const Iface = Item as ClientNetworkHistorySeries | null;
      if (!Iface || !Iface.InterfaceName) return null;
      return {
        networkInterfaceName: String(Iface.InterfaceName),
        samples: Array.isArray(Iface.samples) ? Iface.samples : [],
      };
    },
  },
  // Per-monitored-storage-volume series (mounted / conditions broken / missing).
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientStorageHistory(UUID, WindowMs),
    Entry: (Item) => {
      const Volume = Item as ClientStorageHistorySeries | null;
      if (!Volume || !Volume.MountPoint) return null;
      return {
        storageMountPoint: String(Volume.MountPoint),
        samples: Array.isArray(Volume.samples) ? Volume.samples : [],
      };
    },
  },
  // Per-monitored-service series (as it should be / not / no longer installed).
  {
    Read: (Api, UUID, WindowMs) => Api.GetClientServiceHistory(UUID, WindowMs),
    Entry: (Item) => {
      const Service = Item as ClientServiceHistorySeries | null;
      if (!Service || !Service.Key) return null;
      return {
        serviceKey: String(Service.Key),
        samples: Array.isArray(Service.samples) ? Service.samples : [],
      };
    },
  },
];

// A client: its own status series, one per critical item it watches, then its
// monitored system checks.
async function LoadClientSeries(
  Api: WindowedHistoryApi,
  UUID: string,
  Series: MonitorHistorySeriesEntry[]
) {
  const Window = HISTORY_FETCH_WINDOW_MS;
  let samples: HistorySample[] = [];
  try {
    samples = await Api.GetClientHistory(UUID, Window);
  } catch {
    samples = [];
  }
  Series.push({ client: true, samples: Array.isArray(samples) ? samples : [] });

  for (const Kind of CLIENT_ITEM_SERIES) {
    let Items: unknown[] = [];
    try {
      Items = await Kind.Read(Api, UUID, Window);
    } catch {
      Items = [];
    }
    for (const Item of Array.isArray(Items) ? Items : []) {
      const Entry = Kind.Entry(Item);
      if (Entry) Series.push(Entry);
    }
  }

  // Monitored system checks: a healthy/failing series each, and the CPU and
  // memory readings their line charts are drawn from.
  let checks: Array<{ CheckKey?: string; samples?: HistorySample[] }> = [];
  try {
    checks = await Api.GetClientSystemCheckHistory(UUID, Window);
  } catch {
    checks = [];
  }
  let vitals: { Cpu?: FreeKioskMetricSample[]; Ram?: FreeKioskMetricSample[] } = {};
  try {
    vitals = (await window.API.GetClientVitalsHistory(UUID)) || {};
  } catch {
    vitals = {};
  }
  const ChecksByKey = new Map(
    (Array.isArray(checks) ? checks : [])
      .filter((Check) => Check && Check.CheckKey)
      .map((Check) => [String(Check.CheckKey), Check.samples] as const)
  );
  for (const Key of SYSTEM_CHECK_ORDER) {
    const Samples = ChecksByKey.get(Key);
    Series.push({
      systemCheckKey: Key,
      samples: Array.isArray(Samples) ? Samples : [],
      ...(Key === 'cpu' ? { metricSamples: Array.isArray(vitals.Cpu) ? vitals.Cpu : [] } : {}),
      ...(Key === 'ram' ? { metricSamples: Array.isArray(vitals.Ram) ? vitals.Ram : [] } : {}),
    });
  }
}
