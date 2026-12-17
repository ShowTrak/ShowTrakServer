// Netgear AV Line switch health (M4250, M4300, M4350) over the switch's REST
// API: HTTPS on port 8443, rooted at /api/v1.
//
// Sources. Netgear sends its REST API reference on request only, so this is
// built from two public copies of it that agree:
//   - the Bitfocus Companion module (github.com/bitfocus/companion-module-netgear-avline),
//     maintained and run against M4250, M4300 and M4350 switches;
//   - the M4300 ConfigAgent OpenAPI spec 2.0.0.59 ("M4300 REST API") that the
//     Companion module was written from, mirrored in
//     github.com/ready-1/netgear_m4300_ansible (config/m4300_configagent_2_0_0_59.yaml).
//
//   POST /login            {"login":{"username","password"}} -> {resp, login:{token, expires}}
//                          Every later request sends "Authorization: Bearer <token>".
//   GET  /device_info      -> {resp, deviceInfo:{name, model, serialNumber, swVer,
//                             upTime, numOfPorts, numOfActivePorts, fanState,
//                             temperatureSensors:[{sensorNum, sensorDesc,
//                             sensorTemp, sensorState}], adminPoePower (mW)}}
//   GET  /sw_portstats?portid=ALL -> {resp, switchStatsPort:[{portId, status
//                             (0 = link up, 1 = link down), speed (enum), ...}]}
//   GET  /swcfg_poe?portid=ALL    -> {resp, poePortConfig:[{portid, enable,
//                             status (enum), currentPower (mW), powerLimit, ...}]}
//   GET  /poe_config       -> {resp, poe_config:{pseMainOperationStatus,
//                             totalPowerConsumedWatts, ...}}
//   GET  /snooping_queriers?family=igmp&vlanid=<n> -> {resp, snooping_queriers:
//                             {operState, lastQuerierAddress, adminMode, ...}}
//   POST /swcfg_poe?portid=<n>  {"poePortConfig":{...the port's config, reset:true}}
//                          Power cycles PoE on the port. The switch rejects a
//                          trimmed body, so the port's config is read first and
//                          sent back whole without its portid (Companion module).
//
// Every reply carries resp.status ("success" | "failure" | "fail"); firmware
// reports failures, including a dead token, as a 200 with a failure envelope,
// so the envelope is checked as well as the HTTP status. A 401, or a failure
// whose message speaks of the token / login / session, means log in again.
//
// The login token is cached per switch and account and reused across probes so
// the switch is not logged in to every poll. It is renewed shortly before the
// lifetime the switch reported, replaced after a rejection (one re-login and
// retry per request), and dropped once no check has used it for
// MONITORING_INTEREST_TTL_MS. There is no logout: an unused token simply
// expires on the switch.
//
// NOT AVAILABLE: power supply state is not in the API. Fan state is shown as the
// switch reports it but not judged, as its values are not documented.
//
// Result semantics:
//   - No answer, or the reply is not this API              -> offline.
//   - Login rejected                                        -> degraded.
//   - Any enabled check breached                            -> degraded.
//
// The API session and token cache are in ./_netgear-av-api, the reply parsing
// and verdicts in ./_netgear-av-parse.
import {
  BuildSwitchUrl,
  CardList,
  EmptyPortListNotes,
  JoinReasons,
  MonitoredPortLists,
  NumOrNull,
  ParseActionPort,
  ParsePortList,
  PortCard,
  PortVerdictOf,
  StrOrNull,
} from './_switch-shared';
import { IsRecord } from '@showtrak/protocol/common';
import { FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import { AddressPortError } from './_target-checks';
import {
  ApiSession,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT_MS,
  EnvelopeFailure,
  ParseConfig,
  TokenIsStale,
  Tokens,
  type ApiReply,
} from './_netgear-av-api';
import {
  BAD_SENSOR_STATES,
  EvaluatePoe,
  EvaluatePorts,
  EvaluateTemperature,
  FormatSpeed,
  ParseDeviceInfo,
  ParsePoePorts,
  ParsePortStats,
  ParseQuerier,
  SENSOR_STATES,
  type NetgearDevice,
  type NetgearTemperatureSensor,
  type PoePort,
  type PoeState,
  type PortStat,
  type PortState,
  type QuerierState,
} from './_netgear-av-parse';

const ID = 'netgear-av';
const MAX_QUERIER_VLANS = 16;

// Re-exported from the modules they moved to, so importers of this module keep
// working.
export { FormatSpeed };
export type {
  ApiReply,
  NetgearTemperatureSensor,
  NetgearDevice,
  PortStat,
  PoePort,
  QuerierState,
  PortState,
  PoeState,
};

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Username',
    Label: 'Username',
    Type: 'string',
    Default: 'admin',
    Required: true,
    Note: 'The REST API expects the admin account.',
  },
  {
    Key: 'Password',
    Label: 'Password',
    Type: 'string',
    Default: '',
    Required: true,
    Sensitive: true,
  },
  {
    Key: 'CheckPorts',
    Label: 'Check port links',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a Monitored port has no link, or links below the minimum speed.',
  },
  {
    Key: 'MonitoredPorts',
    Label: 'Monitored ports',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckPorts', Equals: true },
    Note: 'Port numbers as the switch’s API numbers them (1, 2, 3 …). Ranges work too, e.g. 1-8.',
  },
  {
    Key: 'MinimumSpeed',
    Label: 'Minimum link speed',
    Type: 'select',
    Default: '',
    Options: [
      { value: '', label: 'Any speed' },
      { value: '100', label: '100 Mb/s' },
      { value: '1000', label: '1 Gb/s' },
      { value: '2500', label: '2.5 Gb/s' },
      { value: '10000', label: '10 Gb/s' },
      { value: '25000', label: '25 Gb/s' },
    ],
    VisibleWhen: { Key: 'CheckPorts', Equals: true },
    Note: 'Catches a link that has fallen back to a lower speed, often a damaged cable.',
  },
  {
    Key: 'CheckPoe',
    Label: 'Check PoE',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a Monitored PoE port is not delivering power, or reports a fault or overload.',
  },
  {
    Key: 'MonitoredPoePorts',
    Label: 'Monitored PoE ports',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckPoe', Equals: true },
    Note: 'Port numbers as the switch’s API numbers them. Ranges work too, e.g. 1-8.',
  },
  {
    Key: 'CheckPoeBudget',
    Label: 'Check PoE budget',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when PoE is switched off for the whole switch, or the power drawn passes a share of the budget.',
  },
  {
    Key: 'PoeBudgetPercent',
    Label: 'PoE budget alert (%)',
    Type: 'number',
    Default: 90,
    Min: 1,
    Max: 100,
    VisibleWhen: { Key: 'CheckPoeBudget', Equals: true },
    Note: 'Degraded above this share of the PoE budget set on the switch.',
  },
  {
    Key: 'CheckTemperature',
    Label: 'Check temperature',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a temperature sensor reports Warning, Critical, Shutdown or Not Operational.',
  },
  {
    Key: 'CheckQuerier',
    Label: 'Check IGMP querier',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when no IGMP querier is active on a listed VLAN. Without a querier, multicast such as Dante or AES67 can stop after a few minutes.',
  },
  {
    Key: 'QuerierVlans',
    Label: 'Querier VLANs',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    VisibleWhen: { Key: 'CheckQuerier', Equals: true },
    Note: `VLAN IDs, e.g. 1 and 20. Up to ${MAX_QUERIER_VLANS}; each one is a request.`,
  },
  {
    Key: 'Port',
    Label: 'API port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Advanced: true,
    Note: 'The REST API listens on HTTPS port 8443.',
  },
  {
    Key: 'IgnoreTlsErrors',
    Label: 'Ignore TLS Errors',
    Type: 'boolean',
    Default: true,
    Advanced: true,
    Note: 'On by default so the switch’s self-signed certificate is not treated as an outage.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 1000,
    Max: 60000,
    Advanced: true,
    Note: 'Budget for the whole check, login included. Larger switches can take several seconds to answer.',
  },
];

// --- Config -------------------------------------------------------------------------

interface HealthOptions {
  CheckPorts: boolean;
  Ports: number[];
  MinimumSpeedMbps: number;
  CheckPoe: boolean;
  PoePorts: number[];
  CheckPoeBudget: boolean;
  PoeBudgetPercent: number;
  CheckTemperature: boolean;
  CheckQuerier: boolean;
  QuerierVlans: number[];
  Invalid: string[];
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const CheckPorts = Cfg.CheckPorts === true;
  const CheckPoe = Cfg.CheckPoe === true;
  const CheckQuerier = Cfg.CheckQuerier === true;
  const Ports = CheckPorts ? ParsePortList(Cfg.MonitoredPorts) : { Ports: [], Invalid: [] };
  const PoePorts = CheckPoe ? ParsePortList(Cfg.MonitoredPoePorts) : { Ports: [], Invalid: [] };
  const Invalid = [...Ports.Invalid, ...PoePorts.Invalid];

  const Vlans: number[] = [];
  if (CheckQuerier) {
    const Raw = Array.isArray(Cfg.QuerierVlans) ? Cfg.QuerierVlans : [];
    for (const Entry of Raw) {
      const Text = String(Entry == null ? '' : Entry).trim();
      if (!Text) continue;
      const Vlan = /^\d{1,4}$/.test(Text) ? Number(Text) : NaN;
      if (Vlan >= 1 && Vlan <= 4094) {
        if (!Vlans.includes(Vlan)) Vlans.push(Vlan);
      } else Invalid.push(`VLAN ${Text}`);
    }
  }
  if (Vlans.length > MAX_QUERIER_VLANS) {
    Invalid.push(`more than ${MAX_QUERIER_VLANS} querier VLANs`);
    Vlans.length = MAX_QUERIER_VLANS;
  }

  const Speed = Number(Cfg.MinimumSpeed);
  const Percent = Number(Cfg.PoeBudgetPercent);
  return {
    CheckPorts,
    Ports: Ports.Ports,
    MinimumSpeedMbps: Number.isFinite(Speed) && Speed > 0 ? Speed : 0,
    CheckPoe,
    PoePorts: PoePorts.Ports,
    CheckPoeBudget: Cfg.CheckPoeBudget === true,
    PoeBudgetPercent: Number.isFinite(Percent) && Percent > 0 ? Math.min(100, Percent) : 90,
    CheckTemperature: Cfg.CheckTemperature === true,
    CheckQuerier,
    QuerierVlans: Vlans,
    Invalid,
  };
}

// --- Run ------------------------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Base = BuildSwitchUrl(Config.Address, 'https', Config.Port);
  if (!Base) return { Success: false, Error: 'Invalid address' };
  if (!Config.Password) {
    return { Success: false, Error: 'No password configured' };
  }
  const Options = ParseHealthOptions(Target);
  const Session = new ApiSession(Config, Base, Date.now() + Config.TimeoutMs);

  const InfoReply = await Session.Request('device_info');
  if (!InfoReply.Ok) {
    if (InfoReply.AuthFailed) {
      return { Success: true, Degraded: true, DegradedReason: InfoReply.Error, AuthFailed: true };
    }
    return { Success: false, Error: InfoReply.Error };
  }
  const Device = ParseDeviceInfo(InfoReply.Json);
  if (!Device) {
    return { Success: false, Error: 'The device did not answer as a Netgear AV Line switch' };
  }

  const Out: MonitoringResult = {
    Success: true,
    LatencyMs: InfoReply.LatencyMs,
    Name: Device.Name,
    Model: Device.Model,
    Serial: Device.Serial,
    Firmware: Device.Firmware,
    Uptime: Device.Uptime,
    PortCount: Device.PortCount,
    ActivePorts: Device.ActivePorts,
    FanState: Device.FanState,
    PoeBudgetMw: Device.PoeBudgetMw,
    Sensors: Device.Sensors,
  };
  const Reasons: string[] = Options.Invalid.map((Entry) => `'${Entry}' is not a valid entry`);

  if (Options.CheckPorts && Options.Ports.length) {
    const Reply = await Session.Request('sw_portstats?portid=ALL');
    const Stats = Reply.Ok ? ParsePortStats(Reply.Json) : null;
    if (Stats) {
      const States = EvaluatePorts(Options.Ports, Stats, Options.MinimumSpeedMbps);
      Out.PortStates = States;
      for (const S of States) if (S.Problem) Reasons.push(S.Problem);
    } else {
      Reasons.push(`Failed to read ports: ${Reply.Ok ? 'unreadable reply' : Reply.Error}`);
    }
  }

  if (Options.CheckPoe && Options.PoePorts.length) {
    const Reply = await Session.Request('swcfg_poe?portid=ALL');
    const Ports = Reply.Ok ? ParsePoePorts(Reply.Json) : null;
    if (Ports) {
      const States = EvaluatePoe(Options.PoePorts, Ports);
      Out.PoeStates = States;
      for (const S of States) if (S.Problem) Reasons.push(S.Problem);
    } else {
      Reasons.push(`Failed to read PoE: ${Reply.Ok ? 'unreadable reply' : Reply.Error}`);
    }
  }

  if (Options.CheckPoeBudget) {
    const Reply = await Session.Request('poe_config');
    const Poe = Reply.Ok && IsRecord(Reply.Json.poe_config) ? Reply.Json.poe_config : null;
    if (!Poe) {
      Reasons.push(`Failed to read the PoE budget: ${Reply.Ok ? 'unreadable reply' : Reply.Error}`);
    } else {
      const Main = StrOrNull(Poe.pseMainOperationStatus);
      const UsedW = NumOrNull(Poe.totalPowerConsumedWatts);
      Out.PoeMainStatus = Main;
      Out.PoeUsedWatts = UsedW;
      if (Main && Main.toUpperCase() === 'OFF') Reasons.push('PoE is off for the whole switch');
      const BudgetW =
        Device.PoeBudgetMw != null && Device.PoeBudgetMw > 0 ? Device.PoeBudgetMw / 1000 : null;
      if (UsedW == null || BudgetW == null) {
        Reasons.push('The switch did not report its PoE budget and draw');
      } else {
        const Percent = (UsedW / BudgetW) * 100;
        Out.PoeUsedPercent = Math.round(Percent * 10) / 10;
        if (Percent > Options.PoeBudgetPercent) {
          Reasons.push(
            `PoE draw ${UsedW} W is ${Math.round(Percent)}% of the ${BudgetW} W budget (alert above ${Options.PoeBudgetPercent}%)`
          );
        }
      }
    }
  }

  if (Options.CheckTemperature) {
    if (!Device.Sensors.length) Reasons.push('The switch reported no temperature sensors');
    else Reasons.push(...EvaluateTemperature(Device.Sensors));
  }

  if (Options.CheckQuerier && Options.QuerierVlans.length) {
    const Queriers: QuerierState[] = [];
    for (const Vlan of Options.QuerierVlans) {
      const Reply = await Session.Request(`snooping_queriers?family=igmp&vlanid=${Vlan}`);
      const State: QuerierState = Reply.Ok
        ? ParseQuerier(Vlan, Reply.Json)
        : {
            Vlan,
            OperState: null,
            LastQuerier: null,
            AdminMode: null,
            Active: false,
            Error: Reply.Error,
          };
      Queriers.push(State);
      if (State.Error) Reasons.push(`Failed to read the querier on VLAN ${Vlan}: ${State.Error}`);
      else if (!State.Active) Reasons.push(`No IGMP querier on VLAN ${Vlan}`);
      // A timed-out probe will not answer the remaining VLANs either.
      if (!Reply.Ok && !Reply.Answered) break;
    }
    Out.Queriers = Queriers;
  }

  if (Reasons.length) {
    Out.Degraded = true;
    Out.DegradedReason = JoinReasons(Reasons);
  }
  return Out;
}

// --- Actions ---------------------------------------------------------------------------

const Actions: MonitoringActionDef[] = [
  {
    ID: 'poe.cycle',
    Label: 'Power Cycle PoE',
    Icon: 'lightning-charge',
    Group: 'PoE',
    Destructive: true,
    Params: [
      {
        Key: 'Port',
        Label: 'Port',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The port number as the switch’s API numbers it.',
      },
    ],
    Note: 'Power cycles PoE on one port, restarting the device it powers. Refused on ports whose PoE is off.',
  },
];

async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  if (ActionID !== 'poe.cycle') {
    return { Success: false, Error: `Unknown Netgear action "${ActionID}"` };
  }
  const Config = ParseConfig(Target);
  if (!Config.Address) return { Success: false, Error: 'No address configured' };
  const Base = BuildSwitchUrl(Config.Address, 'https', Config.Port);
  if (!Base) return { Success: false, Error: 'Invalid address' };
  if (!Config.Password) return { Success: false, Error: 'No password configured' };
  const Port = ParseActionPort(Params && Params.Port);
  if (Port == null) return { Success: false, Error: 'Enter a port number, e.g. 7.' };

  const Session = new ApiSession(Config, Base, Date.now() + Config.TimeoutMs);
  // Read through portid=ALL, as the Companion module does: the documented
  // single-port reply is not shown to carry the port id.
  const Read = await Session.Request('swcfg_poe?portid=ALL');
  if (!Read.Ok)
    return { Success: false, Error: `Failed to read PoE on port ${Port}: ${Read.Error}` };
  const Ports = ParsePoePorts(Read.Json);
  const Row = Ports ? Ports.find((P) => P.Port === Port) : undefined;
  if (!Row)
    return { Success: false, Error: `Port ${Port} has no PoE, or does not exist on this switch.` };
  if (Row.Enabled !== true) {
    return { Success: false, Error: `PoE is off on port ${Port}, so there is nothing to cycle.` };
  }

  // The switch wants the whole entry back, without its port id (Companion module).
  const Body: Record<string, unknown> = { ...Row.Raw, reset: true };
  delete Body.portid;
  const Write = await Session.Request(`swcfg_poe?portid=${Port}`, 'POST', { poePortConfig: Body });
  if (!Write.Ok)
    return { Success: false, Error: `Failed to power cycle port ${Port}: ${Write.Error}` };
  return { Success: true, Detail: `PoE power cycled on port ${Port}` };
}

function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID === 'poe.cycle') {
    const Port = ParseActionPort(Params && Params.Port);
    return Port == null ? null : `Power Cycle PoE - Port ${Port}`;
  }
  return null;
}

// --- Debug panel -----------------------------------------------------------------------

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const State = HealthPill(Result, 'Healthy');

  const Head = [
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Row('Status', State),
    Reachable && Result.LatencyMs != null
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : !Reachable
        ? TextRow('Error', (Result && Result.Error) || 'Failed to reach the switch')
        : null,
  ];
  if (!Reachable) {
    return (
      Rows(Head) +
      '<div class="mt-2">' +
      Note(
        `Failed to reach the REST API on HTTPS port ${Config.Port}. It must be enabled on the switch.`
      ) +
      '</div>'
    );
  }
  if (Result.AuthFailed) return Rows(Head);

  const Sensors = Array.isArray(Result.Sensors)
    ? (Result.Sensors as NetgearTemperatureSensor[])
    : [];
  const Body = [
    ...Head,
    Result.Model ? TextRow('Model', String(Result.Model)) : null,
    Result.Name ? TextRow('Name', String(Result.Name)) : null,
    Result.Serial ? TextRow('Serial', String(Result.Serial)) : null,
    Result.Firmware ? TextRow('Firmware', String(Result.Firmware)) : null,
    Result.Uptime ? TextRow('Uptime', String(Result.Uptime)) : null,
    Result.PortCount != null
      ? TextRow('Active ports', `${Number(Result.ActivePorts ?? 0)} of ${Number(Result.PortCount)}`)
      : null,
    Result.FanState ? TextRow('Fans', String(Result.FanState)) : null,
    ...Sensors.map((S) => {
      const StateText = S.State == null ? 'Unknown' : SENSOR_STATES[S.State] || `State ${S.State}`;
      const Bad = S.State != null && BAD_SENSOR_STATES.has(S.State);
      return Row(
        S.Description || `Sensor ${S.Number}`,
        Pill(
          Bad ? 'warning' : 'success',
          `${S.Celsius != null ? `${S.Celsius} °C · ` : ''}${StateText}`
        )
      );
    }),
    Result.PoeUsedWatts != null
      ? TextRow(
          'PoE draw',
          `${Number(Result.PoeUsedWatts)} W` +
            (Result.PoeBudgetMw != null ? ` of ${Number(Result.PoeBudgetMw) / 1000} W` : '') +
            (Result.PoeUsedPercent != null ? ` (${Number(Result.PoeUsedPercent)}%)` : '')
        )
      : null,
    Result.PoeMainStatus ? TextRow('PoE', String(Result.PoeMainStatus)) : null,
  ];

  const PortCards = Array.isArray(Result.PortStates)
    ? (Result.PortStates as PortState[]).map((S) =>
        PortCard(
          `Port ${S.Port}`,
          PortVerdictOf(S),
          !S.Found ? 'Not found' : S.LinkUp ? FormatSpeed(S.SpeedMbps) : 'No link',
          null
        )
      )
    : [];
  const PoeCards = Array.isArray(Result.PoeStates)
    ? (Result.PoeStates as PoeState[]).map((S) =>
        PortCard(
          `Port ${S.Port}`,
          PortVerdictOf(S),
          !S.Found ? 'No PoE' : S.StatusText || 'Unknown',
          S.PowerMw != null ? `Drawing ${Math.round(S.PowerMw / 100) / 10} W` : null
        )
      )
    : [];
  const QuerierCards = Array.isArray(Result.Queriers)
    ? (Result.Queriers as QuerierState[]).map((Q) =>
        PortCard(
          `VLAN ${Q.Vlan}`,
          Q.Error ? 'danger' : Q.Active ? 'ok' : 'warning',
          Q.Error ? 'Not read' : Q.Active ? 'Querier active' : 'No querier',
          Q.Error
            ? Q.Error
            : [
                Q.OperState ? `State: ${Q.OperState}` : null,
                Q.LastQuerier ? `Last querier: ${Q.LastQuerier}` : null,
              ]
                .filter(Boolean)
                .join(' · ') || null
        )
      )
    : [];

  let Extra = EmptyPortListNotes(Options);
  if (Options.CheckQuerier && !Options.QuerierVlans.length) {
    Extra += `<div class="mt-2">${Note('Check IGMP querier is on, but no VLANs are listed.')}</div>`;
  }

  return (
    Rows(Body) +
    MonitoredPortLists(Options.Ports, PortCards, Options.PoePorts, PoeCards) +
    CardList('IGMP queriers', QuerierCards) +
    Extra
  );
}

export const Name = 'Netgear AV Line Switch';
export const Description =
  'Reads a Netgear AV Line switch (M4250, M4300, M4350) over its REST API on HTTPS port 8443 (read-only): model, firmware, port links and speed, PoE per port and budget, temperatures and IGMP querier state, reporting Degraded when an enabled check fails. Includes a per-port PoE power cycle.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseDeviceInfo,
  ParsePortStats,
  ParsePoePorts,
  ParseQuerier,
  EvaluatePorts,
  EvaluatePoe,
  EvaluateTemperature,
  EnvelopeFailure,
  TokenIsStale,
  Tokens,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
