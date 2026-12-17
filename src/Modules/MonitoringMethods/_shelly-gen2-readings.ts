// What the Shelly Gen2+ check reads from Shelly.GetStatus (see shelly-gen2.ts
// for the component fields) and the conditions it judges those readings
// against.

// Flags on the meter components that are not alarms.
const NON_FAULT_FLAGS = new Set(['count_disabled']);

// --- Readings ---------------------------------------------------------------------

export interface SwitchReading {
  Id: number;
  Output: boolean | null;
  Power: number | null;
  Voltage: number | null;
  Current: number | null;
  TempC: number | null;
}

export interface SensorReading {
  Id: number;
  Value: number | null;
}

export interface InputReading {
  Id: number;
  State: boolean | null;
  Percent: number | null;
}

export interface MeterReading {
  Key: string;
  Power: number | null;
  Voltage: number | null;
  Current: number | null;
}

export interface ComponentIssue {
  Key: string;
  Issues: string[];
}

export interface ShellyReadings {
  Switches: SwitchReading[];
  Temperatures: SensorReading[];
  Humidities: SensorReading[];
  Inputs: InputReading[];
  Meters: MeterReading[];
  Battery: number | null;
  ExternalPower: boolean | null;
  WifiStatus: string | null;
  WifiSsid: string | null;
  WifiRssi: number | null;
  WifiIp: string | null;
  CloudConnected: boolean | null;
  Issues: ComponentIssue[];
}

export const Num = (Value: unknown): number | null =>
  typeof Value === 'number' && Number.isFinite(Value) ? Value : null;
export const Bool = (Value: unknown): boolean | null => (typeof Value === 'boolean' ? Value : null);
export const Str = (Value: unknown): string | null =>
  typeof Value === 'string' && Value !== '' ? Value.slice(0, 200) : null;
const StrList = (Value: unknown): string[] =>
  Array.isArray(Value) ? Value.filter((V) => typeof V === 'string').map((V) => V.slice(0, 60)) : [];

// Split "switch:0" into its type and numeric id; null for a key without an id.
function SplitKey(Key: string): { Type: string; Id: number } | null {
  const Match = /^([a-z0-9_]+):(\d{1,5})$/i.exec(Key);
  if (!Match) return null;
  return { Type: (Match[1] as string).toLowerCase(), Id: Number(Match[2]) };
}

// Every error and alarm flag a component reports: `errors`, the EM per-phase
// `<a|b|c|n>_errors`, and the meters' `flags` / `<phase>_flags` (alarm flags,
// bar count_disabled).
function IssuesOf(Status: Record<string, unknown>): string[] {
  const Out: string[] = [];
  for (const [Field, Value] of Object.entries(Status)) {
    if (Field === 'errors') Out.push(...StrList(Value));
    else if (/^[abcn]_errors$/.test(Field)) {
      Out.push(...StrList(Value).map((E) => `${Field.charAt(0).toUpperCase()}: ${E}`));
    } else if (Field === 'flags' || /^[abc]_flags$/.test(Field)) {
      const Prefix = Field === 'flags' ? '' : `${Field.charAt(0).toUpperCase()}: `;
      Out.push(
        ...StrList(Value)
          .filter((F) => !NON_FAULT_FLAGS.has(F))
          .map((F) => `${Prefix}${F}`)
      );
    }
  }
  return Out;
}

// Pull the readings this check uses out of a Shelly.GetStatus result. Pure;
// never throws; unknown components are ignored except for their errors.
export function ReadStatus(Status: unknown): ShellyReadings {
  const Out: ShellyReadings = {
    Switches: [],
    Temperatures: [],
    Humidities: [],
    Inputs: [],
    Meters: [],
    Battery: null,
    ExternalPower: null,
    WifiStatus: null,
    WifiSsid: null,
    WifiRssi: null,
    WifiIp: null,
    CloudConnected: null,
    Issues: [],
  };
  if (!Status || typeof Status !== 'object' || Array.isArray(Status)) return Out;

  for (const [Key, Raw] of Object.entries(Status as Record<string, unknown>)) {
    if (!Raw || typeof Raw !== 'object' || Array.isArray(Raw)) continue;
    const C = Raw as Record<string, unknown>;
    const Issues = IssuesOf(C);
    if (Issues.length) Out.Issues.push({ Key: Key.slice(0, 40), Issues });

    if (Key === 'wifi') {
      Out.WifiStatus = Str(C.status);
      Out.WifiSsid = Str(C.ssid);
      Out.WifiRssi = Num(C.rssi);
      Out.WifiIp = Str(C.sta_ip);
      continue;
    }
    if (Key === 'cloud') {
      Out.CloudConnected = Bool(C.connected);
      continue;
    }
    const Split = SplitKey(Key);
    if (!Split) continue;
    const { Type, Id } = Split;
    if (Type === 'switch') {
      const Temp = (C.temperature || {}) as Record<string, unknown>;
      Out.Switches.push({
        Id,
        Output: Bool(C.output),
        Power: Num(C.apower),
        Voltage: Num(C.voltage),
        Current: Num(C.current),
        TempC: Num(Temp.tC),
      });
    } else if (Type === 'temperature') {
      Out.Temperatures.push({ Id, Value: Num(C.tC) });
    } else if (Type === 'humidity') {
      Out.Humidities.push({ Id, Value: Num(C.rh) });
    } else if (Type === 'input') {
      Out.Inputs.push({ Id, State: Bool(C.state), Percent: Num(C.percent) });
    } else if (Type === 'pm1') {
      Out.Meters.push({
        Key,
        Power: Num(C.apower),
        Voltage: Num(C.voltage),
        Current: Num(C.current),
      });
    } else if (Type === 'em1') {
      Out.Meters.push({
        Key,
        Power: Num(C.act_power),
        Voltage: Num(C.voltage),
        Current: Num(C.current),
      });
    } else if (Type === 'em') {
      Out.Meters.push({
        Key,
        Power: Num(C.total_act_power),
        Voltage: Num(C.a_voltage),
        Current: Num(C.total_current),
      });
    } else if (Type === 'devicepower' && Out.Battery == null) {
      const Battery = (C.battery || {}) as Record<string, unknown>;
      const External = (C.external || {}) as Record<string, unknown>;
      Out.Battery = Num(Battery.percent);
      Out.ExternalPower = Bool(External.present);
    }
  }
  const ById = (A: { Id: number }, B: { Id: number }) => A.Id - B.Id;
  Out.Switches.sort(ById);
  Out.Temperatures.sort(ById);
  Out.Humidities.sort(ById);
  Out.Inputs.sort(ById);
  Out.Meters.sort((A, B) => A.Key.localeCompare(B.Key));
  Out.Issues.sort((A, B) => A.Key.localeCompare(B.Key));
  return Out;
}

// --- Conditions -------------------------------------------------------------------

export interface ShellyConditions {
  SwitchesOn: number[];
  SwitchesOff: number[];
  CheckPower: boolean;
  MaxPower: number;
  CheckTemperature: boolean;
  MinTemperature: number;
  MaxTemperature: number;
  CheckHumidity: boolean;
  MinHumidity: number;
  MaxHumidity: number;
  CheckRssi: boolean;
  MinRssi: number;
  CheckErrors: boolean;
}

// A 'list' of switch numbers: integers 0..999, deduplicated, in order given.
function IdList(Value: unknown): number[] {
  const List = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Out: number[] = [];
  for (const Item of List) {
    const Text = String(Item).trim();
    if (!/^\d{1,3}$/.test(Text)) continue;
    const N = Number(Text);
    if (!Out.includes(N)) Out.push(N);
  }
  return Out;
}

export function ParseConditions(Cfg: Record<string, unknown>): ShellyConditions {
  const N = (Value: unknown, Fallback: number): number => {
    const V = Number(Value);
    return Value === '' || Value == null || !Number.isFinite(V) ? Fallback : V;
  };
  return {
    SwitchesOn: IdList(Cfg.SwitchesOn),
    SwitchesOff: IdList(Cfg.SwitchesOff),
    CheckPower: Cfg.CheckPower === true,
    MaxPower: N(Cfg.MaxPower, 2000),
    CheckTemperature: Cfg.CheckTemperature === true,
    MinTemperature: N(Cfg.MinTemperature, 5),
    MaxTemperature: N(Cfg.MaxTemperature, 35),
    CheckHumidity: Cfg.CheckHumidity === true,
    MinHumidity: N(Cfg.MinHumidity, 20),
    MaxHumidity: N(Cfg.MaxHumidity, 70),
    CheckRssi: Cfg.CheckRssi === true,
    MinRssi: N(Cfg.MinRssi, -75),
    // On unless explicitly turned off.
    CheckErrors: Cfg.CheckErrors !== false,
  };
}

export const Round = (Value: number, Places = 1): number => {
  const F = 10 ** Places;
  return Math.round(Value * F) / F;
};

// Judge the readings against the enabled conditions; returns the failing
// reasons (empty when healthy). Readings the device did not report are skipped.
export function EvaluateConditions(R: ShellyReadings, C: ShellyConditions): string[] {
  const Reasons: string[] = [];
  const SwitchById = new Map(R.Switches.map((S) => [S.Id, S]));

  for (const Id of C.SwitchesOn) {
    const S = SwitchById.get(Id);
    if (!S) Reasons.push(`Switch ${Id} not found`);
    else if (S.Output === false) Reasons.push(`Switch ${Id} is off (expected on)`);
  }
  for (const Id of C.SwitchesOff) {
    const S = SwitchById.get(Id);
    if (!S) Reasons.push(`Switch ${Id} not found`);
    else if (S.Output === true) Reasons.push(`Switch ${Id} is on (expected off)`);
  }

  if (C.CheckPower) {
    for (const S of R.Switches) {
      if (S.Power != null && S.Power > C.MaxPower) {
        Reasons.push(`Switch ${S.Id} drawing ${Round(S.Power)} W (max ${C.MaxPower} W)`);
      }
    }
  }

  if (C.CheckTemperature) {
    for (const T of R.Temperatures) {
      if (T.Value == null) continue;
      if (T.Value < C.MinTemperature) {
        Reasons.push(`Temperature ${T.Id} ${Round(T.Value)}°C (min ${C.MinTemperature}°C)`);
      } else if (T.Value > C.MaxTemperature) {
        Reasons.push(`Temperature ${T.Id} ${Round(T.Value)}°C (max ${C.MaxTemperature}°C)`);
      }
    }
  }

  if (C.CheckHumidity) {
    for (const H of R.Humidities) {
      if (H.Value == null) continue;
      if (H.Value < C.MinHumidity) {
        Reasons.push(`Humidity ${H.Id} ${Round(H.Value)}% (min ${C.MinHumidity}%)`);
      } else if (H.Value > C.MaxHumidity) {
        Reasons.push(`Humidity ${H.Id} ${Round(H.Value)}% (max ${C.MaxHumidity}%)`);
      }
    }
  }

  // RSSI only means something while associated; a Pro on Ethernet reports
  // Wi-Fi as disconnected.
  const OnWifi = R.WifiStatus === 'connected' || R.WifiStatus === 'got ip';
  if (C.CheckRssi && OnWifi && R.WifiRssi != null && R.WifiRssi < C.MinRssi) {
    Reasons.push(`Wi-Fi signal ${R.WifiRssi} dBm (min ${C.MinRssi} dBm)`);
  }

  if (C.CheckErrors) {
    for (const I of R.Issues) Reasons.push(`${I.Key}: ${I.Issues.join(', ')}`);
  }
  return Reasons;
}
