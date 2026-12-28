// MonitoringMethods registry.
// Each method is a self-contained module that describes its UI-facing schema
// and provides a Run() implementation. New methods are added by dropping a new
// file into this folder, importing it below, and adding it to MethodModules.
//
// The imports are `import * as` rather than `require()` on purpose. `require()`
// returns `any`, so annotating the array as MonitoringMethod[] checked nothing:
// a method could rename Debug, change Run's signature or drop Settings entirely
// and still compile, failing only when a probe ran in production. A namespace
// import carries the module's real shape, so MethodModules now type-checks all
// of them against the contract in ./types.
import { CreateLogger } from '../Logger';
import { Manager as CacheManager } from '../CacheManager';
import { RedactSensitiveValues } from '../Utils/redact';
import { MethodInfo } from './info';
import { MethodGroups, DEFAULT_GROUP } from './groups';
import { MethodDiscovery } from './discovery';
import { ProbeLimiter } from './_probe-limiter';
import {
  NormalizeFields,
  RefuseUnreadableNumbers,
  SanitizeSettingOptions,
} from './_registry-fields';
import {
  getMethodRunCacheKey,
  getMethodRunCacheTtlMs,
  MarkProbeResult,
  stableStringify,
} from './_registry-run-cache';
import {
  MONITORING_MAX_CONCURRENT_PINGS,
  MONITORING_MAX_CONCURRENT_PROBES,
} from '../Config/constants';
import type { MonitorLiveLevelChange, MonitorLiveLevelResult } from '@showtrak/protocol';
import type {
  LiveLevelsFrame,
  MonitoringActionDef,
  MonitoringActionOptions,
  MonitoringSettingOptions,
  MonitoringActionResult,
  MonitoringMethod,
  MonitoringResult,
  MonitoringTargetLike,
  MonitoringTileWidget,
} from './types';

// General
import * as ping from './ping';
import * as tcpPort from './tcp-port';
import * as http from './http';
import * as httpJson from './http-json';
import * as dns from './dns';
import * as snmpOid from './snmp-oid';
// Lighting (DMX)
import * as sacnUniverse from './sacn-universe';
import * as sacnUniversePriority from './sacn-universe-priority';
import * as artnetUniverse from './artnet-universe';
import * as artnetNode from './artnet-node';
// Lighting consoles: ETC Eos (OSC)
import * as eos from './eos';
// Lighting consoles: MA Lighting grandMA2 (Telnet remote) & grandMA3 (liveness)
import * as ma2 from './ma2';
import * as ma3 from './ma3';
// Lighting consoles: Avolites Titan (WebAPI)
import * as avolites from './avolites';
// Lighting consoles: ChamSys MagicQ (web server)
import * as chamsys from './chamsys';
// Video
import * as ndiSource from './ndi-source';
// Video: Blackmagic Design switchers, recorders and routers
import * as atem from './atem';
import * as hyperdeck from './hyperdeck';
import * as videohub from './videohub';
import * as blackmagicCamera from './blackmagic-camera';
// Video: LED and presentation processors
import * as bromptonTessera from './brompton-tessera';
import * as barcoEventmaster from './barco-eventmaster';
import * as analogwayLivepremier from './analogway-livepremier';
import * as datapathFx4 from './datapath-fx4';
// Video: AJA devices and PTZ cameras
import * as ajaDevice from './aja-device';
import * as ptzCamera from './ptz-camera';
// Video: Ross openGear frames
import * as opengearFrame from './opengear-frame';
// Video: streaming and recording software
import * as obsStudio from './obs-studio';
import * as propresenter from './propresenter';
// Video: motion capture
import * as motive from './motive';
// Sound: cue playback & audio networking
import * as qlab5 from './qlab5';
import * as qlab4 from './qlab4';
import * as danteDevice from './dante-device';
// Sound: wireless microphones
import * as shureWireless from './shure-wireless';
import * as sennheiserWireless from './sennheiser-wireless';
// Sound: intercom
import * as clearcomArcadia from './clearcom-arcadia';
import * as clearcomFreespeakIi from './clearcom-freespeak-ii';
import * as greengo from './greengo';
// Sound: mixing consoles and DSP
import * as x32Console from './x32-console';
import * as behringerWing from './behringer-wing';
import * as yamahaConsole from './yamaha-console';
import * as qsysCore from './qsys-core';
import * as biampTesira from './biamp-tesira';
import * as symetrixDsp from './symetrix-dsp';
import * as tascamMx8a from './tascam-mx8a';
import * as allenHeathConsole from './allen-heath-console';
import * as digicoConsole from './digico-console';
import * as dbaudioDs100 from './dbaudio-ds100';
// Sound: amplifiers
import * as dbaudioAmp from './dbaudio-amp';
import * as powersoftAmp from './powersoft-amp';
// Media Servers
import * as watchoutStatus from './watchout-status';
import * as resolumeStatus from './resolume-status';
import * as disguiseStatus from './disguise-status';
import * as milluminStatus from './millumin-status';
import * as pixera from './pixera';
import * as sevenSenseDelta from './7thsense-delta';
// Control & Messaging
import * as companionStatus from './companion-status';
import * as mqttTopic from './mqtt-topic';
import * as artnetTimecode from './artnet-timecode';
import * as abletonLink from './ableton-link';
// Digital Signage
import * as brightsign from './brightsign';
// Projectors
import * as pjlink from './pjlink';
import * as snmpProjector from './snmp-projector';
// Power (UPS)
import * as nutUps from './nut-ups';
import * as snmpUps from './snmp-ups';
import * as snmpUpsV3 from './snmp-ups-v3';
// Power: smart relays and sensors
import * as shellyGen2 from './shelly-gen2';
// Network infrastructure
import * as unifiNetwork from './unifi-network';
import * as luminexGigacore from './luminex-gigacore';
import * as netgearAv from './netgear-av';
import * as igmpQuerier from './igmp-querier';

const Logger = CreateLogger('MonitoringMethods');

// Caps how many probes run at once (see _probe-limiter.ts). Where pings are
// answered by the shared Windows helper they take no slot at all: each is a line
// on a pipe rather than a process, and holding slots for 2 s per offline host
// only starved the queue. ping.ts then caps its own ping.exe fallback.
const PROBES = new ProbeLimiter(
  MONITORING_MAX_CONCURRENT_PROBES,
  ping.UsesSharedHelper ? {} : { ping: MONITORING_MAX_CONCURRENT_PINGS }
);
const UNLIMITED_METHODS = new Set<string>(ping.UsesSharedHelper ? [ping.ID] : []);

const RUN_CACHE = CacheManager.GetBucket('MonitoringMethods:Run', {
  defaultTtlMs: 1000,
  maxEntries: 2000,
});

// Ordered so methods sharing a Group (see ./groups) are contiguous, which keeps
// the editor's grouped method picker tidy.
const MethodModules: MonitoringMethod[] = [
  // General
  ping,
  tcpPort,
  http,
  httpJson,
  dns,
  snmpOid,
  // Lighting (DMX)
  sacnUniverse,
  sacnUniversePriority,
  artnetUniverse,
  artnetNode,
  // Lighting consoles: ETC Eos (OSC)
  eos,
  // Lighting consoles: MA Lighting grandMA2 (Telnet remote) & grandMA3 (liveness)
  ma2,
  ma3,
  // Lighting consoles: Avolites Titan (WebAPI)
  avolites,
  // Lighting consoles: ChamSys MagicQ (web server)
  chamsys,
  // Video
  ndiSource,
  // Video: Blackmagic Design switchers, recorders and routers
  atem,
  hyperdeck,
  videohub,
  blackmagicCamera,
  // Video: LED and presentation processors
  bromptonTessera,
  barcoEventmaster,
  analogwayLivepremier,
  datapathFx4,
  // Video: AJA devices and PTZ cameras
  ajaDevice,
  ptzCamera,
  // Video: Ross openGear frames
  opengearFrame,
  // Video: streaming and recording software
  obsStudio,
  propresenter,
  // Video: motion capture
  motive,
  // Sound: cue playback & audio networking
  qlab5,
  qlab4,
  danteDevice,
  // Sound: wireless microphones
  shureWireless,
  sennheiserWireless,
  // Sound: intercom
  clearcomArcadia,
  clearcomFreespeakIi,
  greengo,
  // Sound: mixing consoles and DSP
  x32Console,
  behringerWing,
  yamahaConsole,
  qsysCore,
  biampTesira,
  symetrixDsp,
  tascamMx8a,
  allenHeathConsole,
  digicoConsole,
  dbaudioDs100,
  // Sound: amplifiers
  dbaudioAmp,
  powersoftAmp,
  // Media Servers
  watchoutStatus,
  resolumeStatus,
  disguiseStatus,
  milluminStatus,
  pixera,
  sevenSenseDelta,
  // Control & Messaging
  companionStatus,
  mqttTopic,
  artnetTimecode,
  abletonLink,
  // Digital Signage
  brightsign,
  // Projectors
  pjlink,
  snmpProjector,
  // Power (UPS)
  nutUps,
  snmpUps,
  snmpUpsV3,
  // Power: smart relays and sensors
  shellyGen2,
  // Network infrastructure
  unifiNetwork,
  luminexGigacore,
  netgearAv,
  igmpQuerier,
];

const Methods = new Map<string, MonitoringMethod>();

for (const Mod of MethodModules) {
  if (!Mod || !Mod.ID) {
    Logger.warn('Skipping monitoring method with missing ID');
    continue;
  }
  Methods.set(Mod.ID, Mod);
}

// Strip the Run() implementation; the renderer only needs the schema.
function PublicShape(Method: MonitoringMethod) {
  return {
    ID: Method.ID,
    Name: Method.Name,
    Description: Method.Description || '',
    Info: Method.Info || MethodInfo[Method.ID] || null,
    // Grouping label for the editor's method picker. A method may export its own
    // Group; otherwise the central map decides, falling back to "Other".
    Group: Method.Group || MethodGroups[Method.ID] || DEFAULT_GROUP,
    Settings: Array.isArray(Method.Settings) ? Method.Settings : [],
    DefaultInterval: Method.DefaultInterval || 30000,
    // Capability flags default to true; a method opts out by exporting `false`.
    // The editor uses these to hide the Address / Degraded Threshold fields.
    UsesAddress: Method.UsesAddress !== false,
    SupportsLatencyThreshold: Method.SupportsLatencyThreshold !== false,
    // Controllable actions travel with the schema rather than on a channel of
    // their own: the renderer already loads the method catalogue to draw the
    // editor, so a method that gains actions grows a control panel with no
    // second round trip and no client change.
    Actions: Array.isArray(Method.Actions) ? Method.Actions : [],
    // LAN discovery signature, so the discovery wizard can suggest this check.
    Discovery: DiscoveryOf(Method),
  };
}

function DiscoveryOf(Method: MonitoringMethod) {
  return Method.Discovery || MethodDiscovery[Method.ID] || null;
}

const Manager = {
  GetAll: () => Array.from(Methods.values()).map(PublicShape),

  Get: (ID: string): MonitoringMethod | null => Methods.get(ID) || null,

  Has: (ID: string): boolean => Methods.has(ID),

  // Every TCP port a discovery signature listens for, so a LAN scan can probe
  // each live host for all of them.
  GetDiscoveryTcpPorts: (): number[] => {
    const Ports = new Set<number>();
    for (const Method of Methods.values()) {
      for (const Port of DiscoveryOf(Method)?.TcpPorts || []) Ports.add(Port);
    }
    return Array.from(Ports).sort((A, B) => A - B);
  },

  // Apply schema defaults to whatever the user submitted.
  NormalizeSettings: (ID: string, Input: unknown): Record<string, unknown> => {
    const Method = Methods.get(ID);
    if (!Method) return {};

    // Allow methods to apply custom normalization logic
    let MethodNormalized: unknown = Input;
    if (typeof Method.NormalizeSettings === 'function') {
      MethodNormalized = Method.NormalizeSettings(Input);
    }

    return NormalizeFields(Array.isArray(Method.Settings) ? Method.Settings : [], MethodNormalized);
  },

  // Stored settings with every `Sensitive` field masked, for surfaces that must
  // not hand out device credentials. An unknown method yields {}: without its
  // schema there is no telling which values are secrets, so none are released.
  RedactSettings: (ID: string, Settings: unknown): Record<string, unknown> => {
    const Method = Methods.get(ID);
    if (!Method) return {};
    const Values =
      Settings && typeof Settings === 'object' ? (Settings as Record<string, unknown>) : {};
    return RedactSensitiveValues(Array.isArray(Method.Settings) ? Method.Settings : [], Values);
  },

  // A check with its settings masked like that.
  RedactCheck: <Check extends { Method: string; Settings?: unknown }>(View: Check) => ({
    ...View,
    Settings: Manager.RedactSettings(View.Method, View.Settings),
  }),

  // --- Controllable actions ------------------------------------------------

  GetActions: (ID: string): MonitoringActionDef[] => {
    const Method = Methods.get(ID);
    return Method && Array.isArray(Method.Actions) ? Method.Actions : [];
  },

  GetAction: (ID: string, ActionID: string): MonitoringActionDef | null => {
    const Method = Methods.get(ID);
    if (!Method || !Array.isArray(Method.Actions)) return null;
    return Method.Actions.find((Action) => Action.ID === ActionID) || null;
  },

  // The declared schema IS the allowlist: anything the action did not ask for is
  // dropped rather than handed to the method, so a parameter meant for one
  // action can never ride along with another.
  NormalizeActionParams: (
    ID: string,
    ActionID: string,
    Input: unknown
  ): Record<string, unknown> => {
    const Action = Manager.GetAction(ID, ActionID);
    if (!Action) return {};
    const Fields = Array.isArray(Action.Params) ? Action.Params : [];
    RefuseUnreadableNumbers(Fields, Input);
    return NormalizeFields(Fields, Input);
  },

  // Dynamic parameter choices for one check, derived from its latest probe
  // result. A method that offers none (or throws) simply reports nothing;
  // the renderer then falls back to the action's static field schema.
  GetActionOptions: (ID: string, Result: MonitoringResult): MonitoringActionOptions => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.GetActionOptions !== 'function') return {};
    try {
      const Options = Method.GetActionOptions(Result);
      return Options && typeof Options === 'object' ? Options : {};
    } catch (Err) {
      Logger.warn(
        `GetActionOptions failed for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
      );
      return {};
    }
  },

  // Items the device reported for its FromDevice 'list' settings, from its latest
  // successful probe. Only keys naming such a setting, with well-formed entries,
  // get through, so a method cannot push arbitrary data into the editor.
  GetSettingOptions: (ID: string, Result: MonitoringResult): MonitoringSettingOptions => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.GetSettingOptions !== 'function') return {};
    let Raw: unknown;
    try {
      Raw = Method.GetSettingOptions(Result);
    } catch (Err) {
      Logger.warn(
        `GetSettingOptions failed for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
      );
      return {};
    }
    if (!Raw || typeof Raw !== 'object') return {};
    return SanitizeSettingOptions(Method.Settings || [], Raw);
  },

  // Label for one action with its parameters bound, as a starred favourite shows
  // it. Falls back to the plain action label, then to the raw id, so a method
  // that describes nothing still produces a usable menu entry.
  DescribeAction: (ID: string, ActionID: string, Params: Record<string, unknown>): string => {
    const Action = Manager.GetAction(ID, ActionID);
    const Method = Methods.get(ID);
    if (Method && typeof Method.DescribeAction === 'function') {
      try {
        const Described = Method.DescribeAction(ActionID, Params || {});
        if (Described && String(Described).trim()) return String(Described).trim();
      } catch (Err) {
        Logger.warn(
          `DescribeAction failed for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
        );
      }
    }
    return (Action && Action.Label) || ActionID;
  },

  // Perform one action against one target. Unlike Run() this is NEVER cached:
  // an action is a mutation, and replaying a cached "success" would silently
  // swallow the second press of a button.
  RunAction: async (
    ID: string,
    Target: MonitoringTargetLike,
    ActionID: string,
    Params: unknown
  ): Promise<MonitoringActionResult> => {
    const Method = Methods.get(ID);
    if (!Method) return { Success: false, Error: `Unknown method: ${ID}` };
    const Action = Manager.GetAction(ID, ActionID);
    if (!Action) {
      return { Success: false, Error: `"${Method.Name}" has no action "${ActionID}"` };
    }
    if (typeof Method.RunAction !== 'function') {
      return { Success: false, Error: `"${Method.Name}" cannot perform actions` };
    }

    let Result: MonitoringActionResult;
    try {
      const Normalized = Manager.NormalizeActionParams(ID, ActionID, Params);
      Result = await Method.RunAction(Target, ActionID, Normalized);
    } catch (Err) {
      return {
        Success: false,
        Error: Err && (Err as Error).message ? (Err as Error).message : String(Err),
      };
    }

    // The device's state just changed, so every cached read of it is now a lie.
    // Drop both the shared run cache and whatever the method caches privately,
    // so the follow-up probe the caller fires reports the NEW state instead of
    // a snapshot taken moments before the action landed.
    if (Result && Result.Success) Manager.InvalidateRun(ID, Target);

    return Result;
  },

  // Forget the cached probe result for one target, so the next Run() re-probes.
  InvalidateRun: (ID: string, Target: MonitoringTargetLike): void => {
    const Method = Methods.get(ID);
    if (!Method) return;
    RUN_CACHE.Delete(getMethodRunCacheKey(ID, Method, Target));
    if (typeof Method.InvalidateCaches === 'function') {
      try {
        Method.InvalidateCaches(Target);
      } catch (Err) {
        Logger.warn(
          `InvalidateCaches failed for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
        );
      }
    }
  },

  Run: async (ID: string, Target: MonitoringTargetLike): Promise<MonitoringResult> => {
    const Method = Methods.get(ID);
    // A saved check whose method no longer exists (e.g. a removed/renamed method)
    // surfaces as Degraded rather than Offline, so the operator is alerted to fix
    // it instead of it silently reading as an outage.
    if (!Method) {
      return {
        Success: true,
        Degraded: true,
        DegradedReason: `Unknown method: ${ID}`,
        LatencyMs: null,
      };
    }

    const CacheKey = getMethodRunCacheKey(ID, Method, Target);
    const CacheTtlMs = getMethodRunCacheTtlMs(Method, Target);
    try {
      // The limiter sits inside the cache factory: a cache hit, or a caller
      // joining an identical probe already in flight, never waits for a slot.
      return (await RUN_CACHE.GetOrCreate(
        CacheKey,
        () =>
          UNLIMITED_METHODS.has(ID)
            ? Promise.resolve()
                .then(() => Method.Run(Target))
                .then(MarkProbeResult)
            : PROBES.Run(ID, async () => Method.Run(Target)).then(MarkProbeResult),
        {
          ttlMs: CacheTtlMs,
        }
      )) as MonitoringResult;
    } catch (Err) {
      return {
        Success: false,
        Error: Err && (Err as Error).message ? (Err as Error).message : String(Err),
      };
    }
  },

  // Whether a check streams live levels while its view is open. False for a
  // method without them, or when the method's own hook throws.
  HasLiveLevels: (ID: string, Target: MonitoringTargetLike): boolean => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.HasLiveLevels !== 'function') return false;
    if (typeof Method.StartLiveLevels !== 'function') return false;
    try {
      return Method.HasLiveLevels(Target) === true;
    } catch {
      return false;
    }
  },

  // The widget a check puts on its monitor's tile (see MonitoringTileWidget);
  // null for none, or when the method's hook throws.
  GetTileWidget: (
    ID: string,
    Target: MonitoringTargetLike,
    Result: MonitoringResult | null
  ): MonitoringTileWidget | null => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.GetTileWidget !== 'function') return null;
    try {
      const Widget = Method.GetTileWidget(Target, Result);
      return Widget && typeof Widget.Kind === 'string' && Widget.Kind ? Widget : null;
    } catch {
      return null;
    }
  },

  // Move one live channel's fader or mute (see MonitoringMethod.SetLiveLevel).
  SetLiveLevel: async (
    ID: string,
    Target: MonitoringTargetLike,
    ChannelID: string,
    Change: MonitorLiveLevelChange
  ): Promise<MonitorLiveLevelResult> => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.SetLiveLevel !== 'function') {
      return { Success: false, Error: 'This check type has no live control' };
    }
    try {
      return await Method.SetLiveLevel(Target, ChannelID, Change);
    } catch (Err) {
      return {
        Success: false,
        Error: Err && (Err as Error).message ? (Err as Error).message : String(Err),
      };
    }
  },

  // Have a running stream that is waiting to try its device again do so soon.
  RetryLiveLevels: (ID: string, Target: MonitoringTargetLike): void => {
    Methods.get(ID)?.RetryLiveLevels?.(Target);
  },

  // Start a check's live level stream; null when it has none. The returned
  // function stops it and never throws.
  StartLiveLevels: (
    ID: string,
    Target: MonitoringTargetLike,
    OnFrame: (Frame: LiveLevelsFrame) => void
  ): (() => void) | null => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.StartLiveLevels !== 'function') return null;
    try {
      const Stop = Method.StartLiveLevels(Target, OnFrame);
      return () => {
        try {
          Stop();
        } catch (Err) {
          Logger.warn(
            `Stopping live levels failed for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
          );
        }
      };
    } catch (Err) {
      Logger.warn(
        `Live levels failed to start for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
      );
      return null;
    }
  },

  // Build the HTML "last response" debug panel for a check. Each method may
  // expose an optional Debug(Result, Target) returning an HTML string; the method
  // is responsible for escaping any untrusted values it embeds. Returns null when
  // the method provides no debug view or rendering fails.
  BuildDebug: (
    ID: string,
    Result: MonitoringResult,
    Target: MonitoringTargetLike
  ): string | null => {
    const Method = Methods.get(ID);
    if (!Method || typeof Method.Debug !== 'function') return null;
    try {
      const Html = Method.Debug(Result, Target);
      return typeof Html === 'string' && Html.length ? Html : null;
    } catch (Err) {
      Logger.warn(
        `Debug renderer failed for method ${ID}: ${Err && (Err as Error).message ? (Err as Error).message : Err}`
      );
      return null;
    }
  },
};

export { Manager, getMethodRunCacheKey, stableStringify };
