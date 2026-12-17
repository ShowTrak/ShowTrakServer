// Shelly Gen2 / Gen3 / Gen4 device health via the documented RPC API over HTTP
// (shelly-api-docs.shelly.cloud/gen2/). Covers the Plus, Pro, Mini and Gen3/Gen4
// ranges: relays and plugs (switch:N), inputs (input:N), temperature and
// humidity sensors (temperature:N, humidity:N, including add-on probes), power
// meters (pm1:N, em:N, em1:N), battery state (devicepower:N) and Wi-Fi.
//
// Every poll makes two bodiless GETs (RPC Channels: "GET /rpc/<method>"; the
// device replies with the bare `result` object):
//   GET /rpc/Shelly.GetDeviceInfo  -> id, name, model, gen, app, ver, fw_id, auth_en
//   GET /rpc/Shelly.GetStatus      -> one status object per component, keyed
//                                     "<type>:<id>" ("switch:0") or "<type>" ("wifi")
//
// Component status fields read (each from that component's GetStatus page):
//   switch:N       output, apower (W), voltage (V), current (A),
//                  temperature.tC, errors[] (overtemp | overpower |
//                  overvoltage | undervoltage)
//   temperature:N  tC (null when unreadable), errors[] (out_of_range | read)
//   humidity:N     rh (null when unreadable), errors[] (out_of_range | read)
//   input:N        state (switch/button), percent (analog), errors[]
//   pm1:N          apower, voltage, current, errors[]
//   em1:N          act_power, voltage, current, errors[], flags[]
//   em:N           total_act_power, <a|b|c>_voltage, errors[], <a|b|c|n>_errors[],
//                  <a|b|c>_flags[]
//   devicepower:N  battery.percent, external.present
//   wifi           status, ssid, rssi (dBm), sta_ip
//   cloud          connected
// `errors` (and `<phase>_errors`) is "shown only if at least one error is
// present" on every component, so any non-empty one is a fault. The meters'
// `flags` carry alarm conditions (overpower, undervoltage, ...) beside one
// non-fault flag, `count_disabled`, which is ignored.
//
// Authentication (General / Authentication): when enabled, every request is
// challenged with HTTP 401 and `WWW-Authenticate: Digest qop="auth",
// realm="<device id>", nonce="...", algorithm=SHA-256`. The username is always
// `admin`; HA1 = SHA-256(admin:realm:password), HA2 = SHA-256(method:uri),
// response = SHA-256(HA1:nonce:nc:cnonce:auth:HA2). Every request here answers
// a fresh challenge, so nc is always 00000001 for that nonce. Repeated failures
// trip the device's brute-force protection, which answers HTTP 429.
//
// Battery-powered devices (Plus H&T, H&T Gen3) sleep between reports and do
// not answer HTTP most of the time; this check cannot monitor them. The
// mqtt-topic method can watch the status they publish when they wake.
//
// Actions: switch a listed relay on, off or toggle it (Switch.Set /
// Switch.Toggle), or power-cycle it: Switch.Set on=false with toggle_after, so
// the DEVICE turns it back on after the off time even if ShowTrak loses the
// connection mid-cycle. Off, toggle and power-cycle can cut power to show kit,
// so they are Destructive.
import { Card, Esc, Pill, Rows, Row, TextRow, Note, FormatLatency, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type {
  MonitoringActionDef,
  MonitoringActionOptions,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import { AddressPortError } from './_target-checks';
import {
  BuildShellyDigest,
  BuildUrl,
  CallRpc,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT_MS,
  ParseConfig,
  RpcPath,
  type RpcResponse,
} from './_shelly-gen2-rpc';
import {
  Bool,
  EvaluateConditions,
  Num,
  ParseConditions,
  ReadStatus,
  Round,
  Str,
  type ComponentIssue,
  type InputReading,
  type MeterReading,
  type SensorReading,
  type SwitchReading,
} from './_shelly-gen2-readings';

export type { ShellyConfig, RpcResponse } from './_shelly-gen2-rpc';
export type {
  SwitchReading,
  SensorReading,
  InputReading,
  MeterReading,
  ComponentIssue,
  ShellyReadings,
  ShellyConditions,
} from './_shelly-gen2-readings';
export {
  BuildUrl,
  BuildShellyDigest,
  RpcPath,
  CallRpc,
  ReadStatus,
  ParseConditions,
  EvaluateConditions,
};

const ID = 'shelly-gen2';

// Power-cycle off time bounds. Ours, not the device's: long enough for any
// piece of kit to drop out, short enough that a typo cannot leave a rack dark.
const MIN_CYCLE_SECONDS = 1;
const MAX_CYCLE_SECONDS = 3600;

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Advanced: true,
  },
  {
    Key: 'Password',
    Sensitive: true,
    Label: 'Password',
    Type: 'string',
    Default: '',
    Note: "Only needed when authentication is enabled on the device. The username is always 'admin'.",
  },
  {
    Key: 'SwitchesOn',
    Label: 'Switches expected on',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    Note: 'Switch numbers as the device counts them, from 0. Degraded when a listed switch is off or missing.',
  },
  {
    Key: 'SwitchesOff',
    Label: 'Switches expected off',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    Note: 'Switch numbers, from 0. Degraded when a listed switch is on or missing.',
  },
  {
    Key: 'CheckPower',
    Label: 'Monitor switch power',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when any switch draws more than the maximum. Only switches with a power meter report a reading.',
  },
  {
    Key: 'MaxPower',
    Label: 'Maximum power per switch (W)',
    Type: 'number',
    Default: 2000,
    Min: 0,
    Max: 100000,
    VisibleWhen: { Key: 'CheckPower', Equals: true },
  },
  {
    Key: 'CheckTemperature',
    Label: 'Monitor temperature sensors',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to threshold every temperature sensor the device reports (H&T, add-on probes). Switch internal temperature is covered by the overtemp error instead.',
  },
  {
    Key: 'MinTemperature',
    Label: 'Minimum temperature (°C)',
    Type: 'number',
    Default: 5,
    Min: -55,
    Max: 150,
    VisibleWhen: { Key: 'CheckTemperature', Equals: true },
  },
  {
    Key: 'MaxTemperature',
    Label: 'Maximum temperature (°C)',
    Type: 'number',
    Default: 35,
    Min: -55,
    Max: 150,
    VisibleWhen: { Key: 'CheckTemperature', Equals: true },
  },
  {
    Key: 'CheckHumidity',
    Label: 'Monitor humidity sensors',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to threshold every humidity sensor the device reports.',
  },
  {
    Key: 'MinHumidity',
    Label: 'Minimum humidity (%)',
    Type: 'number',
    Default: 20,
    Min: 0,
    Max: 100,
    VisibleWhen: { Key: 'CheckHumidity', Equals: true },
  },
  {
    Key: 'MaxHumidity',
    Label: 'Maximum humidity (%)',
    Type: 'number',
    Default: 70,
    Min: 0,
    Max: 100,
    VisibleWhen: { Key: 'CheckHumidity', Equals: true },
  },
  {
    Key: 'CheckRssi',
    Label: 'Monitor Wi-Fi signal',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when the Wi-Fi signal is weaker than the floor. Skipped while the device is not on Wi-Fi (Ethernet on Pro models).',
  },
  {
    Key: 'MinRssi',
    Label: 'Minimum Wi-Fi signal (dBm)',
    Type: 'number',
    Default: -75,
    Min: -100,
    Max: 0,
    VisibleWhen: { Key: 'CheckRssi', Equals: true },
  },
  {
    Key: 'CheckErrors',
    Label: 'Monitor component errors',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when any component reports an error (overtemp, overpower, sensor read failure, …) or a meter raises an alarm flag.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 60000,
    Advanced: true,
    Note: 'Budget for the whole check, authentication included.',
  },
];

// --- Run --------------------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Started = Date.now();
  const Deadline = Started + Config.TimeoutMs;

  const Info = await CallRpc(Config, RpcPath('Shelly.GetDeviceInfo'), Deadline);
  if (!Info.Ok) return { Success: false, Error: Info.Error || 'No reply from the device' };
  const Device = Info.Result as Record<string, unknown>;
  // Every Gen2+ device reports its id and generation; anything else is not one.
  if (typeof Device.id !== 'string' || !Number.isFinite(Number(Device.gen))) {
    return { Success: false, Error: 'The reply is not from a Gen2 or newer Shelly device' };
  }

  const Status = await CallRpc(Config, RpcPath('Shelly.GetStatus'), Deadline);
  if (!Status.Ok) return { Success: false, Error: Status.Error || 'No status from the device' };

  const Readings = ReadStatus(Status.Result);
  const Reasons = EvaluateConditions(Readings, ParseConditions((Target && Target.Settings) || {}));

  const Base: MonitoringResult = {
    Success: true,
    LatencyMs: Date.now() - Started,
    DeviceId: Str(Device.id),
    DeviceName: Str(Device.name),
    Model: Str(Device.model),
    App: Str(Device.app),
    Generation: Num(Device.gen),
    Firmware: Str(Device.ver),
    FirmwareId: Str(Device.fw_id),
    AuthEnabled: Bool(Device.auth_en),
    ...Readings,
  };
  if (Reasons.length) return { ...Base, Degraded: true, DegradedReason: Reasons.join('; ') };
  return Base;
}

// --- Actions ----------------------------------------------------------------------

const SwitchParam: MonitoringSettingField = {
  Key: 'Switch',
  Label: 'Switch',
  Type: 'string',
  Default: '',
  Required: true,
  Note: 'The switch number, from 0. The check lists the switches this device reports.',
};

const Actions: MonitoringActionDef[] = [
  {
    ID: 'switch.on',
    Label: 'Switch On',
    Icon: 'toggle-on',
    Group: 'Switches',
    Params: [SwitchParam],
    Note: 'Turns the switch on.',
  },
  {
    ID: 'switch.off',
    Label: 'Switch Off',
    Icon: 'toggle-off',
    Group: 'Switches',
    Destructive: true,
    Params: [SwitchParam],
    Note: 'Turns the switch off, cutting power to whatever it feeds.',
  },
  {
    ID: 'switch.toggle',
    Label: 'Toggle Switch',
    Icon: 'toggles',
    Group: 'Switches',
    Destructive: true,
    Params: [SwitchParam],
    Note: 'Flips the switch. If it is on, this cuts power to whatever it feeds.',
  },
  {
    ID: 'switch.cycle',
    Label: 'Power Cycle',
    Icon: 'arrow-repeat',
    Group: 'Switches',
    Destructive: true,
    Params: [
      SwitchParam,
      {
        Key: 'OffSeconds',
        Label: 'Off time (s)',
        Type: 'string',
        Default: '',
        Required: true,
        Note: `How long to stay off, from ${MIN_CYCLE_SECONDS} to ${MAX_CYCLE_SECONDS} seconds.`,
      },
    ],
    Note: 'Turns a switch that is on off, and the device turns it back on after the off time. Refused when the switch is already off.',
  },
];

function ParseSwitchId(Value: unknown): number | null {
  const Text = String(Value == null ? '' : Value).trim();
  return /^\d{1,3}$/.test(Text) ? Number(Text) : null;
}

function ParseOffSeconds(Value: unknown): number | null {
  const Text = String(Value == null ? '' : Value).trim();
  if (!/^\d{1,4}$/.test(Text)) return null;
  const N = Number(Text);
  return N >= MIN_CYCLE_SECONDS && N <= MAX_CYCLE_SECONDS ? N : null;
}

// The reason a Switch.Set / Switch.Toggle failed, worded for the operator.
function ActionError(Res: RpcResponse, Id: number): string {
  // -105 NOT FOUND is the documented "Bad id" error.
  if (Res.Code === -105) return `This device has no switch ${Id}`;
  return Res.Error || 'The device did not accept the command';
}

async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  if (!Actions.some((A) => A.ID === ActionID)) {
    return { Success: false, Error: `Unknown Shelly action "${ActionID}"` };
  }
  const Id = ParseSwitchId(Params && Params.Switch);
  if (Id == null) return { Success: false, Error: 'Switch must be a number from 0 to 999.' };
  const Deadline = Date.now() + Config.TimeoutMs;

  if (ActionID === 'switch.on' || ActionID === 'switch.off') {
    const On = ActionID === 'switch.on';
    const Res = await CallRpc(Config, RpcPath('Switch.Set', { id: Id, on: On }), Deadline);
    if (!Res.Ok) return { Success: false, Error: ActionError(Res, Id) };
    return { Success: true, Detail: `Switch ${Id} turned ${On ? 'on' : 'off'}` };
  }

  if (ActionID === 'switch.toggle') {
    const Res = await CallRpc(Config, RpcPath('Switch.Toggle', { id: Id }), Deadline);
    if (!Res.Ok) return { Success: false, Error: ActionError(Res, Id) };
    const WasOn = Bool((Res.Result as Record<string, unknown>).was_on);
    if (WasOn == null) return { Success: true, Detail: `Switch ${Id} toggled` };
    return { Success: true, Detail: `Switch ${Id} turned ${WasOn ? 'off' : 'on'}` };
  }

  // switch.cycle
  const OffSeconds = ParseOffSeconds(Params && Params.OffSeconds);
  if (OffSeconds == null) {
    return {
      Success: false,
      Error: `Off time must be a whole number of seconds from ${MIN_CYCLE_SECONDS} to ${MAX_CYCLE_SECONDS}.`,
    };
  }
  // Read first: toggle_after flips back whatever the starting state, so a
  // switch that is already off would be turned ON after the off time.
  const Now = await CallRpc(Config, RpcPath('Switch.GetStatus', { id: Id }), Deadline);
  if (!Now.Ok) return { Success: false, Error: ActionError(Now, Id) };
  const Output = Bool((Now.Result as Record<string, unknown>).output);
  if (Output !== true) {
    return {
      Success: false,
      Error: `Switch ${Id} is already off, so there is nothing to power-cycle.`,
    };
  }
  const Res = await CallRpc(
    Config,
    RpcPath('Switch.Set', { id: Id, on: false, toggle_after: OffSeconds }),
    Deadline
  );
  if (!Res.Ok) return { Success: false, Error: ActionError(Res, Id) };
  return {
    Success: true,
    Detail: `Switch ${Id} turned off; the device turns it back on in ${OffSeconds} s`,
  };
}

// Offer the switches this device reported, so the operator picks rather than types.
function GetActionOptions(Result: MonitoringResult): MonitoringActionOptions {
  const Switches = Array.isArray(Result && Result.Switches)
    ? (Result.Switches as SwitchReading[])
    : [];
  if (!Switches.length) return {};
  return {
    Switch: Switches.filter((S) => S && Number.isFinite(S.Id)).map((S) => ({
      value: String(S.Id),
      label: `Switch ${S.Id}`,
    })),
  };
}

function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  const Id = ParseSwitchId(Params && Params.Switch);
  if (Id == null) return null;
  if (ActionID === 'switch.on') return `Switch ${Id} On`;
  if (ActionID === 'switch.off') return `Switch ${Id} Off`;
  if (ActionID === 'switch.toggle') return `Toggle Switch ${Id}`;
  if (ActionID === 'switch.cycle') {
    const Seconds = ParseOffSeconds(Params && Params.OffSeconds);
    return Seconds == null ? `Power Cycle Switch ${Id}` : `Power Cycle Switch ${Id} (${Seconds} s)`;
  }
  return null;
}

// --- Debug ------------------------------------------------------------------------

function Mono(Value: unknown): string {
  return `<span class="font-monospace">${Esc(String(Value))}</span>`;
}

function Fmt(Value: unknown, Unit: string, Places = 1): string | null {
  return typeof Value === 'number' && Number.isFinite(Value)
    ? `${Round(Value, Places)}${Unit}`
    : null;
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Reachable = !!(Result && Result.Success === true);
  const StatePill = HealthPill(Result, 'Healthy', false);

  const Head = Rows([
    TextRow('Device', `http://${Config.Address || '-'}:${Config.Port}`),
    Row('Status', StatePill),
    Reachable
      ? Row('Reply time', Mono(FormatLatency(Result.LatencyMs)))
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the device'),
    Reachable && Result.DegradedReason ? TextRow('Reason', String(Result.DegradedReason)) : null,
    Reachable && Result.DeviceName ? TextRow('Name', String(Result.DeviceName)) : null,
    Reachable && (Result.App || Result.Model)
      ? Row(
          'Model',
          Mono([Result.App, Result.Model ? `(${Result.Model})` : null].filter(Boolean).join(' '))
        )
      : null,
    Reachable && Result.Generation != null
      ? Row('Generation', Mono(`Gen${Result.Generation}`))
      : null,
    Reachable && Result.Firmware ? Row('Firmware', Mono(Result.Firmware)) : null,
    Reachable && Result.WifiStatus
      ? Row(
          'Wi-Fi',
          Mono(
            [
              Result.WifiStatus,
              Result.WifiSsid,
              Result.WifiRssi != null ? `${Result.WifiRssi} dBm` : null,
            ]
              .filter((V) => V != null && V !== '')
              .join(' · ')
          )
        )
      : null,
    Reachable && Result.CloudConnected != null
      ? Row('Cloud', Mono(Result.CloudConnected ? 'Connected' : 'Not connected'))
      : null,
    Reachable && Result.Battery != null ? Row('Battery', Mono(`${Result.Battery}%`)) : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        'Failed to reach the Shelly RPC API. Battery-powered devices sleep between reports and cannot be polled.'
      ) +
      '</div>'
    );
  }

  const Cards: string[] = [];
  const Switches = Array.isArray(Result.Switches) ? (Result.Switches as SwitchReading[]) : [];
  for (const S of Switches) {
    const Details = [
      Fmt(S.Power, ' W'),
      Fmt(S.Voltage, ' V'),
      Fmt(S.Current, ' A', 2),
      Fmt(S.TempC, '°C'),
    ].filter(Boolean);
    Cards.push(
      Card({
        Title: `Switch ${S.Id}`,
        Badge:
          S.Output == null
            ? Pill('muted', 'Unknown')
            : Pill(S.Output ? 'success' : 'muted', S.Output ? 'On' : 'Off'),
        BodyHtml: Details.length
          ? `<div class="text-muted small font-monospace">${Esc(Details.join(' · '))}</div>`
          : '',
      })
    );
  }
  const Sensor = (Title: string, Value: string | null) =>
    Card({ Title, Badge: Pill('muted', Value == null ? 'No reading' : Value) });
  for (const T of Array.isArray(Result.Temperatures)
    ? (Result.Temperatures as SensorReading[])
    : []) {
    Cards.push(Sensor(`Temperature ${T.Id}`, Fmt(T.Value, '°C')));
  }
  for (const H of Array.isArray(Result.Humidities) ? (Result.Humidities as SensorReading[]) : []) {
    Cards.push(Sensor(`Humidity ${H.Id}`, Fmt(H.Value, '%')));
  }
  for (const I of Array.isArray(Result.Inputs) ? (Result.Inputs as InputReading[]) : []) {
    const Value =
      I.State != null
        ? I.State
          ? 'On'
          : 'Off'
        : I.Percent != null
          ? `${Round(I.Percent)}%`
          : null;
    Cards.push(Sensor(`Input ${I.Id}`, Value));
  }
  for (const M of Array.isArray(Result.Meters) ? (Result.Meters as MeterReading[]) : []) {
    const Details = [Fmt(M.Power, ' W'), Fmt(M.Voltage, ' V'), Fmt(M.Current, ' A', 2)].filter(
      Boolean
    );
    Cards.push(Sensor(String(M.Key), Details.length ? Details.join(' · ') : null));
  }
  for (const I of Array.isArray(Result.Issues) ? (Result.Issues as ComponentIssue[]) : []) {
    Cards.push(
      Card({
        Title: String(I.Key),
        TitleClass: 'font-monospace',
        Badge: Pill('warning', 'Error'),
        BodyHtml: `<div class="text-muted small font-monospace">${Esc(
          (Array.isArray(I.Issues) ? I.Issues : []).join(', ')
        )}</div>`,
      })
    );
  }
  return Cards.length ? `${Head}<div class="d-grid gap-1 mt-2">${Cards.join('')}</div>` : Head;
}

export const Name = 'Shelly (Gen2+)';
export const Description =
  'Reads a Shelly Gen2, Gen3 or Gen4 device over its local RPC API: switch states and power, temperature and humidity sensors, inputs, power meters, Wi-Fi signal and component errors. Can switch, toggle and power-cycle its relays.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  BuildUrl,
  BuildShellyDigest,
  RpcPath,
  ReadStatus,
  ParseConditions,
  EvaluateConditions,
};
export { ID, Settings, Actions, Run, RunAction, GetActionOptions, DescribeAction, Debug };
