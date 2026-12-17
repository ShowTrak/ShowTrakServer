// Reading the Netgear AV Line REST API's replies for the Netgear AV check
// (./netgear-av, which lists the endpoints and fields): device info, port
// stats, PoE ports and IGMP queriers, and the verdicts on the monitored ports,
// PoE and temperatures. Pure.
import { NumOrNull, StrOrNull } from './_switch-shared';
import { IsRecord } from '@showtrak/protocol/common';

// --- Parsing --------------------------------------------------------------------------

export interface NetgearTemperatureSensor {
  Number: number;
  Description: string | null;
  Celsius: number | null;
  State: number | null;
}

export interface NetgearDevice {
  Name: string | null;
  Model: string | null;
  Serial: string | null;
  Firmware: string | null;
  Uptime: string | null;
  PortCount: number | null;
  ActivePorts: number | null;
  FanState: string | null;
  PoeBudgetMw: number | null;
  Sensors: NetgearTemperatureSensor[];
}

// deviceInfo.temperatureSensorStates, from the spec.
export const SENSOR_STATES: Record<number, string> = {
  0: 'None',
  1: 'Normal',
  2: 'Warning',
  3: 'Critical',
  4: 'Shutdown',
  5: 'Not Present',
  6: 'Not Operational',
};
export const BAD_SENSOR_STATES = new Set([2, 3, 4, 6]);

// sw_portstats speed enum, from the spec, as Mb/s. Auto-negotiating (1), LAG
// (129), unknown (130) and ATM (14) have no speed and are never judged.
const SPEED_MBPS: Record<number, number> = {
  2: 100,
  3: 100,
  4: 10,
  5: 10,
  6: 100,
  7: 1000,
  8: 10000,
  9: 20000,
  10: 40000,
  11: 25000,
  12: 50000,
  13: 100000,
  15: 5000,
  128: 2500,
};

// swcfg_poe status enum, from the spec.
const POE_STATUS: Record<number, string> = {
  [-1]: 'Invalid',
  0: 'Disabled',
  1: 'Searching',
  2: 'Delivering Power',
  3: 'Test',
  4: 'Fault',
  5: 'Other Fault',
  6: 'Requesting Power',
  7: 'Overload',
};
const POE_DELIVERING = 2;

// fanState is documented as an array of objects of strings, but some firmware
// sends a bare string (Companion module); either way it is shown, not judged.
function DescribeFanState(Value: unknown): string | null {
  if (typeof Value === 'string') return StrOrNull(Value);
  if (!Array.isArray(Value)) return null;
  const Parts = Value.map((Fan) =>
    typeof Fan === 'string'
      ? Fan
      : IsRecord(Fan)
        ? Object.values(Fan)
            .map((V) => StrOrNull(V))
            .filter(Boolean)
            .join(' ')
        : ''
  ).filter(Boolean);
  return Parts.length ? Parts.join(', ') : null;
}

// deviceInfo, or null when the reply is not this API.
export function ParseDeviceInfo(Json: unknown): NetgearDevice | null {
  if (!IsRecord(Json) || !IsRecord(Json.deviceInfo)) return null;
  const Info = Json.deviceInfo;
  // Documented as an array, but firmware has been seen to send a single object.
  const RawSensors = Array.isArray(Info.temperatureSensors)
    ? Info.temperatureSensors
    : IsRecord(Info.temperatureSensors)
      ? [Info.temperatureSensors]
      : [];
  const Sensors: NetgearTemperatureSensor[] = [];
  for (const S of RawSensors) {
    if (!IsRecord(S)) continue;
    const Num = NumOrNull(S.sensorNum);
    if (Num == null) continue;
    Sensors.push({
      Number: Num,
      Description: StrOrNull(S.sensorDesc),
      Celsius: NumOrNull(S.sensorTemp),
      State: NumOrNull(S.sensorState),
    });
  }
  return {
    Name: StrOrNull(Info.name),
    Model: StrOrNull(Info.model),
    Serial: StrOrNull(Info.serialNumber),
    Firmware: StrOrNull(Info.swVer),
    Uptime: StrOrNull(Info.upTime),
    PortCount: NumOrNull(Info.numOfPorts),
    ActivePorts: NumOrNull(Info.numOfActivePorts),
    FanState: DescribeFanState(Info.fanState),
    PoeBudgetMw: NumOrNull(Info.adminPoePower),
    Sensors,
  };
}

export interface PortStat {
  Port: number;
  LinkUp: boolean | null;
  SpeedCode: number | null;
  SpeedMbps: number | null;
}

export function ParsePortStats(Json: Record<string, unknown>): PortStat[] | null {
  const List = Json.switchStatsPort;
  const Rows = Array.isArray(List) ? List : IsRecord(List) ? [List] : null;
  if (!Rows) return null;
  const Out: PortStat[] = [];
  for (const Row of Rows) {
    if (!IsRecord(Row)) continue;
    const Port = NumOrNull(Row.portId);
    if (Port == null) continue;
    const Status = NumOrNull(Row.status);
    const Speed = NumOrNull(Row.speed);
    Out.push({
      Port,
      LinkUp: Status === 0 ? true : Status === 1 ? false : null,
      SpeedCode: Speed,
      SpeedMbps: Speed == null ? null : (SPEED_MBPS[Speed] ?? null),
    });
  }
  return Out;
}

export interface PoePort {
  Port: number;
  Enabled: boolean | null;
  Status: number | null;
  PowerMw: number | null;
  // The whole entry as the switch sent it, for the power-cycle write.
  Raw: Record<string, unknown>;
}

export function ParsePoePorts(Json: Record<string, unknown>): PoePort[] | null {
  const List = Json.poePortConfig;
  const Rows = Array.isArray(List) ? List : IsRecord(List) ? [List] : null;
  if (!Rows) return null;
  const Out: PoePort[] = [];
  for (const Row of Rows) {
    if (!IsRecord(Row)) continue;
    const Port = NumOrNull(Row.portid);
    if (Port == null) continue;
    Out.push({
      Port,
      Enabled: typeof Row.enable === 'boolean' ? Row.enable : null,
      Status: NumOrNull(Row.status),
      PowerMw: NumOrNull(Row.currentPower),
      Raw: Row,
    });
  }
  return Out;
}

export interface QuerierState {
  Vlan: number;
  OperState: string | null;
  LastQuerier: string | null;
  AdminMode: string | null;
  Active: boolean;
  Error: string | null;
}

// A querier is active on the VLAN when this switch is the querier, or one has
// been detected (lastQuerierAddress is "Last IP address detected for querier").
export function ParseQuerier(Vlan: number, Json: Record<string, unknown>): QuerierState {
  const Q = IsRecord(Json.snooping_queriers) ? Json.snooping_queriers : null;
  if (!Q) {
    return {
      Vlan,
      OperState: null,
      LastQuerier: null,
      AdminMode: null,
      Active: false,
      Error: 'No querier details in the reply',
    };
  }
  const OperState = StrOrNull(Q.operState);
  const LastQuerier = StrOrNull(Q.lastQuerierAddress);
  const Detected = !!LastQuerier && LastQuerier !== '0.0.0.0' && LastQuerier !== '::';
  return {
    Vlan,
    OperState,
    LastQuerier,
    AdminMode: StrOrNull(Q.adminMode),
    Active: (OperState || '').toLowerCase() === 'querier' || Detected,
    Error: null,
  };
}

// --- Verdicts ---------------------------------------------------------------------------

export interface PortState {
  Port: number;
  Found: boolean;
  LinkUp: boolean | null;
  SpeedMbps: number | null;
  Problem: string | null;
}

export interface PoeState {
  Port: number;
  Found: boolean;
  Status: number | null;
  StatusText: string | null;
  PowerMw: number | null;
  Problem: string | null;
}

export function FormatSpeed(Mbps: number | null): string {
  if (Mbps == null) return 'Unknown speed';
  if (Mbps >= 1000) return `${Mbps / 1000} Gb/s`;
  return `${Mbps} Mb/s`;
}

export function EvaluatePorts(
  Wanted: number[],
  Stats: PortStat[],
  MinimumMbps: number
): PortState[] {
  return Wanted.map((Port) => {
    const Row = Stats.find((S) => S.Port === Port);
    if (!Row) {
      return {
        Port,
        Found: false,
        LinkUp: null,
        SpeedMbps: null,
        Problem: `Port ${Port} not found on the switch`,
      };
    }
    let Problem: string | null = null;
    if (Row.LinkUp !== true) Problem = `Port ${Port} has no link`;
    else if (MinimumMbps > 0 && Row.SpeedMbps != null && Row.SpeedMbps < MinimumMbps) {
      Problem = `Port ${Port} at ${FormatSpeed(Row.SpeedMbps)} (minimum ${FormatSpeed(MinimumMbps)})`;
    }
    return { Port, Found: true, LinkUp: Row.LinkUp, SpeedMbps: Row.SpeedMbps, Problem };
  });
}

export function EvaluatePoe(Wanted: number[], Ports: PoePort[]): PoeState[] {
  return Wanted.map((Port) => {
    const Row = Ports.find((P) => P.Port === Port);
    if (!Row) {
      return {
        Port,
        Found: false,
        Status: null,
        StatusText: null,
        PowerMw: null,
        Problem: `Port ${Port} has no PoE`,
      };
    }
    const StatusText =
      Row.Status == null ? null : (POE_STATUS[Row.Status] ?? `Status ${Row.Status}`);
    let Problem: string | null = null;
    if (Row.Enabled === false) Problem = `PoE off on port ${Port}`;
    else if (Row.Status !== POE_DELIVERING) {
      Problem = `Port ${Port} PoE ${StatusText ? StatusText.toLowerCase() : 'status unknown'}`;
    }
    return { Port, Found: true, Status: Row.Status, StatusText, PowerMw: Row.PowerMw, Problem };
  });
}

export function EvaluateTemperature(Sensors: NetgearTemperatureSensor[]): string[] {
  return Sensors.filter((S) => S.State != null && BAD_SENSOR_STATES.has(S.State)).map(
    (S) =>
      `${S.Description || `Sensor ${S.Number}`} ${(SENSOR_STATES[S.State as number] || '').toLowerCase()}` +
      (S.Celsius != null ? ` (${S.Celsius} °C)` : '')
  );
}
