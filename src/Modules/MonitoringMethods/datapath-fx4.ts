// Datapath Fx4 multi-display controller check (Fx4, Fx4-SDI, Fx4-HDR) over the
// Fx4 REST API.
//
// Protocol (Datapath "Fx4 API" reference, FX4 REST API.html in the public SDK
// download "Fx4-HDR, Fx4-SDI and Fx4 REST API v3.0.1" on datapathsoftware.com):
//   - Plain HTTP. GET reads, POST writes; every body is JSON. The HTTP status is
//     ALWAYS 200, even on error: an error is {"Success": false, "ErrorMessage",
//     "ErrorCode"} in the body, so every reply is parsed for that shape.
//   - A device password, when set, guards POST requests only (a "Password"
//     member in the body). GETs need nothing, so the check never sends it.
//   - Inputs are numbered 0–2 and outputs 0–3 in the API. Every Fx4 model has
//     three inputs and four outputs (user guides, Specifications chapter).
//
// Reads, in order, one request at a time (the Fx4 is a small embedded web
// server; nothing in the doc says it takes concurrent connections):
//   GET /SerialNumber.cgx                     {"SerialNumber"}          identity
//   GET /SystemInfo.cgx                       firmware/config/hardware/FPGA versions
//   GET /FriendlyName.cgx                     {"FriendlyName"}
//   GET /SystemHealth.cgx                     {"PowerSupply": {rail: bool}, "Temperature": {Average, Maximum, Minimum}}
//   GET /PreferredInput.cgx                   {"Input": n | null}
//   GET /ActiveInput.cgx                      {"Input": n | null}   null = no input has a signal
//   GET /InputCurrentTimings.cgx?input=n      the active input's format (only when one is active)
//   GET /InputHDCPStatus.cgx?input=n          (only when the HDCP check is on)
//   per watched output n:
//   GET /OutputEnable.cgx?output=n            {"Enable"}
//   GET /OutputImageSource.cgx?output=n       {"Source": "InputCapture" | a test pattern}
//   GET /OutputCurrentTimings.cgx?output=n    the output's current format
//   GET /OutputHDCPStatus.cgx?output=n        (only when the HDCP check is on)
//
// INFERRED (not stated in the doc):
//   - Refresh rate: the doc's 1080p example gives VerFrequency 59939 next to
//     HorFrequency 67432, so VerFrequency is read as millihertz (59.939 Hz).
//   - Resolution is HorAddrTime x VerAddrTime; the Flags bitfield (interlace?)
//     is undocumented and ignored.
//   - That API input 0/1/2 and output 0/1/2/3 are the connectors labelled
//     1/2/3 and 1/2/3/4. Shown to the operator as Input 1–3 and Output 1–4.
//   - Some example bodies in the doc carry trailing commas (invalid JSON);
//     replies are parsed leniently in case firmware really sends them.
//   - The doc lists no model field, so the model (Fx4 / SDI / HDR) is not shown.
//
// Not read: genlock (the status call's output parameter is documented
// inconsistently), EDID, network settings, link training.
//
// Actions (documented POSTs, same reference). The check itself only reads.
//   POST /PreferredInput.cgx     {"Input": 0–2 | null}             input.preferred
//   POST /OutputImageSource.cgx  {"Output", "Source": <pattern>}   output.pattern
//   POST /OutputImageSource.cgx  {"Output", "Source": "InputCapture"} output.live
//   POST /OutputEnable.cgx       {"Output", "Enable": false|true}  output.disable / output.enable
// None of them calls SaveSettings.cgx (flash has limited write cycles, and a
// show-time change should not become the power-on default), so a reboot
// returns the controller to its saved settings. Skipped: RebootDevice,
// ResetSettings, network, password, EDID, timings, crop and transform writes
// (configuration, or a reboot into an unknown state).
//
// Result semantics:
//   - No HTTP answer, or a reply without a serial number -> offline.
//   - Any enabled assertion breached                     -> degraded.
import {
  StrOrNull,
  NumOrNull,
  BoolOrNull,
  TimeoutOf,
  ParseResolution,
  PushInputFormatReasons,
} from './_videoproc-http-shared';
import { Card, Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import {
  BaseOf,
  Call,
  DEFAULT_TIMEOUT_MS,
  INPUT_COUNT,
  LIVE_SOURCE,
  OneBased,
  OUTPUT_COUNT,
  OutputsOf,
  ParseBody,
  ParseFormat,
  ParseHealth,
  SourceLabel,
  type Fx4Format,
  type Fx4Output,
  type Fx4Snapshot,
} from './_datapath-fx4-api';
import {
  Actions,
  DescribeAction,
  ParseInputParam,
  ParseOutputParam,
  ParsePatternParam,
  RunAction,
} from './_datapath-fx4-actions';

export type { Fx4Format, Fx4Output, Fx4Snapshot } from './_datapath-fx4-api';

const ID = 'datapath-fx4';

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Port',
    Type: 'number',
    Default: 80,
    Min: 1,
    Max: 65535,
    Advanced: true,
    Note: 'The Fx4 serves its REST API on the normal web port, 80.',
  },
  {
    Key: 'Password',
    Label: 'Device password',
    Type: 'string',
    Default: '',
    Sensitive: true,
    Note: 'Only needed for the actions, and only if a password has been set on the Fx4. The check itself works without it.',
  },
  {
    Key: 'Outputs',
    Label: 'Outputs in use',
    Type: 'number',
    Default: OUTPUT_COUNT,
    Min: 1,
    Max: OUTPUT_COUNT,
    Note: 'How many outputs to read and check, counting from output 1. Outputs above this number are ignored.',
  },
  {
    Key: 'CheckSignal',
    Label: 'Check input signal',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when none of the inputs has a signal.',
  },
  {
    Key: 'CheckPreferredInput',
    Label: 'Check preferred input',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the controller has fallen back from its preferred input to another one, which means the preferred source has lost its signal.',
  },
  {
    Key: 'CheckInputFormat',
    Label: 'Check input format',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the active input is not the expected resolution or refresh rate.',
  },
  {
    Key: 'ExpectedResolution',
    Label: 'Expected resolution',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckInputFormat', Equals: true },
    Note: 'Width x height, e.g. 3840x2160. Leave blank to accept any resolution.',
  },
  {
    Key: 'ExpectedRefreshRate',
    Label: 'Expected refresh rate (Hz)',
    Type: 'number',
    Default: 0,
    Min: 0,
    Max: 250,
    VisibleWhen: { Key: 'CheckInputFormat', Equals: true },
    Note: 'e.g. 50 or 59.94. Leave at 0 to accept any rate. Matched to within 0.1 Hz.',
  },
  {
    Key: 'CheckPower',
    Label: 'Check power supply',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when the controller reports a fault on one of its internal power rails.',
  },
  {
    Key: 'CheckHdcp',
    Label: 'Check HDCP',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when HDCP fails on the active input or on an output in use. The screens turn red when this happens.',
  },
  {
    Key: 'CheckOutputsEnabled',
    Label: 'Check outputs enabled',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when an output in use has been switched off.',
  },
  {
    Key: 'CheckTestPattern',
    Label: 'Check test pattern',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when an output in use is showing a test pattern instead of the input.',
  },
  {
    Key: 'CheckTemperature',
    Label: 'Check temperature',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the hottest internal temperature reading is above the limit. Datapath does not publish a limit, so set one from what the controller normally reads.',
  },
  {
    Key: 'MaxTemperature',
    Label: 'Maximum temperature (°C)',
    Type: 'number',
    Default: 70,
    Min: 0,
    Max: 150,
    VisibleWhen: { Key: 'CheckTemperature', Equals: true },
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'The time allowed for the whole check, which makes up to 24 small requests.',
  },
];

// --- Verdict ----------------------------------------------------------------

function IsHdcpFailure(Status: string | null): boolean {
  return Status === 'Error' || Status === 'Failure';
}

// The reasons a reachable controller is unhealthy, per the enabled toggles.
// A reading the controller did not report is skipped, never failed, except
// where the reading is the thing asserted (the input format). Pure.
function EvaluateHealth(Snap: Fx4Snapshot, Cfg: Record<string, unknown>): string[] {
  const Reasons: string[] = [];

  if (Cfg.CheckSignal !== false && Snap.ActiveInput == null) {
    Reasons.push('No input has a signal');
  }

  if (
    Cfg.CheckPreferredInput &&
    Snap.PreferredInput != null &&
    Snap.ActiveInput != null &&
    Snap.ActiveInput !== Snap.PreferredInput
  ) {
    Reasons.push(
      `Running on input ${Snap.ActiveInput}, not the preferred input ${Snap.PreferredInput}`
    );
  }

  if (Cfg.CheckInputFormat && Snap.ActiveInput != null) {
    const F = Snap.InputFormat;
    if (!F || F.Width == null || F.Height == null) {
      Reasons.push('Input format not reported');
    } else {
      PushInputFormatReasons(Reasons, Cfg, F.Width, F.Height, F.RefreshHz);
    }
  }

  if (Cfg.CheckPower !== false) {
    const Bad = Snap.PowerRails.filter((R) => !R.Ok).map((R) => R.Name);
    if (Bad.length) Reasons.push(`Power supply fault on ${Bad.join(', ')}`);
  }

  if (Cfg.CheckHdcp !== false) {
    if (Snap.ActiveInput != null && IsHdcpFailure(Snap.InputHdcp)) {
      Reasons.push(`HDCP ${String(Snap.InputHdcp).toLowerCase()} on input ${Snap.ActiveInput}`);
    }
    for (const O of Snap.Outputs) {
      if (IsHdcpFailure(O.Hdcp)) {
        Reasons.push(`HDCP ${String(O.Hdcp).toLowerCase()} on output ${O.Output}`);
      }
    }
  }

  if (Cfg.CheckOutputsEnabled) {
    const Off = Snap.Outputs.filter((O) => O.Enabled === false).map((O) => O.Output);
    if (Off.length)
      Reasons.push(`${Off.length === 1 ? 'Output' : 'Outputs'} ${Off.join(', ')} off`);
  }

  if (Cfg.CheckTestPattern) {
    for (const O of Snap.Outputs) {
      if (O.ImageSource && O.ImageSource !== LIVE_SOURCE) {
        Reasons.push(`Output ${O.Output} showing ${SourceLabel(O.ImageSource).toLowerCase()}`);
      }
    }
  }

  if (Cfg.CheckTemperature && Snap.TemperatureMaximum != null) {
    const Limit = Number.isFinite(Number(Cfg.MaxTemperature)) ? Number(Cfg.MaxTemperature) : 70;
    if (Snap.TemperatureMaximum > Limit) {
      Reasons.push(`Temperature ${Snap.TemperatureMaximum} °C (limit ${Limit} °C)`);
    }
  }

  return Reasons;
}

// --- Run --------------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Cfg = (Target && Target.Settings) || {};
  const Base = BaseOf(Target);
  if (!Base) return { Success: false, Error: 'No address configured' };

  const Started = Date.now();
  const DeadlineAt = Started + TimeoutOf(Cfg, DEFAULT_TIMEOUT_MS);
  const Get = (Path: string) => Call(Base, Path, DeadlineAt);

  // Identity first: anything that does not return a serial number is not an Fx4.
  const SerialRes = await Get('/SerialNumber.cgx');
  if (!SerialRes.Ok) {
    if (SerialRes.Transport && /^HTTP |not JSON/.test(SerialRes.Error)) {
      return { Success: false, Error: `${SerialRes.Error}: not the Datapath Fx4 REST API` };
    }
    return { Success: false, Error: SerialRes.Error };
  }
  const Serial = StrOrNull(SerialRes.Value.SerialNumber);
  if (!Serial) return { Success: false, Error: 'Answered, but not as a Datapath Fx4' };

  // Every later read is best effort: a call the firmware does not support
  // leaves its reading empty. Running out of time, though, is offline: a
  // half-read controller must not look healthy.
  let TimedOut = false;
  const Read = async (Path: string): Promise<Record<string, unknown> | null> => {
    if (TimedOut) return null;
    const Res = await Get(Path);
    if (Res.Ok) return Res.Value;
    if (Res.TimedOut) TimedOut = true;
    return null;
  };

  const Info = (await Read('/SystemInfo.cgx')) || {};
  const Name = (await Read('/FriendlyName.cgx')) || {};
  const Health = ParseHealth((await Read('/SystemHealth.cgx')) || {});
  const Preferred = await Read('/PreferredInput.cgx');
  const Active = await Read('/ActiveInput.cgx');
  if (!TimedOut && !Active) {
    return { Success: false, Error: 'The controller did not report its active input' };
  }
  const ActiveInput = Active ? OneBased(Active.Input, INPUT_COUNT) : null;
  const CheckHdcp = Cfg.CheckHdcp !== false;

  let InputFormat: Fx4Format | null = null;
  let InputHdcp: string | null = null;
  if (ActiveInput != null) {
    const Timings = await Read(`/InputCurrentTimings.cgx?input=${ActiveInput - 1}`);
    InputFormat = Timings ? ParseFormat(Timings) : null;
    if (CheckHdcp) {
      const Hdcp = await Read(`/InputHDCPStatus.cgx?input=${ActiveInput - 1}`);
      InputHdcp = Hdcp ? StrOrNull(Hdcp.Status) : null;
    }
  }

  const Outputs: Fx4Output[] = [];
  for (let N = 0; N < OutputsOf(Cfg); N++) {
    const Enable = await Read(`/OutputEnable.cgx?output=${N}`);
    const Source = await Read(`/OutputImageSource.cgx?output=${N}`);
    const Timings = await Read(`/OutputCurrentTimings.cgx?output=${N}`);
    const Hdcp = CheckHdcp ? await Read(`/OutputHDCPStatus.cgx?output=${N}`) : null;
    Outputs.push({
      Output: N + 1,
      Enabled: Enable ? BoolOrNull(Enable.Enable) : null,
      ImageSource: Source ? StrOrNull(Source.Source) : null,
      Format: Timings ? ParseFormat(Timings) : null,
      Hdcp: Hdcp ? StrOrNull(Hdcp.Status) : null,
    });
  }

  if (TimedOut) {
    return { Success: false, Error: 'The controller stopped answering before the check finished' };
  }

  const BuildDate = [StrOrNull(Info.ApplicationBuildDate), StrOrNull(Info.ApplicationBuildTime)]
    .filter(Boolean)
    .join(' ');
  const Snap: Fx4Snapshot = {
    Serial,
    FriendlyName: StrOrNull(Name.FriendlyName),
    FirmwareVersion: NumOrNull(Info.FirmwareVersion),
    ConfigVersion: NumOrNull(Info.ConfigVersion),
    HardwareVersion: NumOrNull(Info.HardwareVersion),
    FpgaVersion: NumOrNull(Info.FPGAVersion),
    BuildDate: BuildDate || null,
    PowerRails: Health.PowerRails,
    TemperatureAverage: Health.Average,
    TemperatureMaximum: Health.Maximum,
    TemperatureMinimum: Health.Minimum,
    PreferredInput: Preferred ? OneBased(Preferred.Input, INPUT_COUNT) : null,
    ActiveInput,
    InputFormat,
    InputHdcp,
    Outputs,
  };

  const Reasons = EvaluateHealth(Snap, Cfg);
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Date.now() - Started,
    ...Snap,
  };
}

// --- Debug ------------------------------------------------------------------

function Mono(Value: unknown): string {
  return `<span class="font-monospace">${Esc(Value)}</span>`;
}

function FormatText(F: Fx4Format | null | undefined): string | null {
  if (!F || F.Width == null || F.Height == null) return null;
  const Rate = F.RefreshHz != null ? ` @ ${F.RefreshHz} Hz` : '';
  const Extra = [F.ColourSpace, F.Subsampling, F.SdiLevel ? `SDI level ${F.SdiLevel}` : null]
    .filter(Boolean)
    .join(', ');
  return `${F.Width}x${F.Height}${Rate}${Extra ? ` (${Extra})` : ''}`;
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Address = Target && Target.Address ? String(Target.Address).trim() : '';
  const Reachable = !!(Result && Result.Success === true);
  const R = (Result || {}) as Partial<Fx4Snapshot> & MonitoringResult;

  const Versions = [
    R.FirmwareVersion != null ? `firmware ${R.FirmwareVersion}` : null,
    R.FpgaVersion != null ? `FPGA ${R.FpgaVersion}` : null,
    R.HardwareVersion != null ? `hardware ${R.HardwareVersion}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const Rails = Array.isArray(R.PowerRails) ? R.PowerRails : [];
  const BadRails = Rails.filter((P) => !P.Ok).map((P) => P.Name);
  const Input =
    R.ActiveInput != null
      ? `Input ${R.ActiveInput}: ${FormatText(R.InputFormat) || 'format not reported'}`
      : 'No signal';

  const Head = Rows([
    TextRow('Controller', `${Address || '-'}${R.FriendlyName ? ` (${R.FriendlyName})` : ''}`),
    Row('Status', HealthPill(Result, 'Healthy')),
    Reachable
      ? Row('Reply time', Mono(FormatLatency(R.LatencyMs)))
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the controller'),
    Reachable && R.Serial ? Row('Serial', Mono(R.Serial)) : null,
    Reachable && Versions ? TextRow('Versions', Versions) : null,
    Reachable && R.BuildDate ? TextRow('Firmware built', R.BuildDate) : null,
    Reachable ? TextRow('Active input', Input) : null,
    Reachable
      ? TextRow(
          'Preferred input',
          R.PreferredInput != null ? `Input ${R.PreferredInput}` : 'None (automatic)'
        )
      : null,
    Reachable && R.InputHdcp ? TextRow('Input HDCP', R.InputHdcp) : null,
    Reachable && Rails.length
      ? Row(
          'Power supply',
          BadRails.length
            ? Pill('danger', `Fault: ${BadRails.join(', ')}`)
            : Pill('success', 'All rails good')
        )
      : null,
    Reachable && R.TemperatureMaximum != null
      ? TextRow(
          'Temperature',
          `${R.TemperatureMaximum} °C hottest` +
            (R.TemperatureAverage != null ? `, ${R.TemperatureAverage} °C average` : '')
        )
      : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        'Failed to read the Fx4 REST API. Check the address and that the LAN port is connected.'
      ) +
      '</div>'
    );
  }

  const Cards: string[] = [];
  for (const O of Array.isArray(R.Outputs) ? R.Outputs : []) {
    const Badge =
      O.Enabled === false
        ? Pill('warning', 'Off')
        : O.ImageSource && O.ImageSource !== LIVE_SOURCE
          ? Pill('warning', SourceLabel(O.ImageSource))
          : IsHdcpFailure(O.Hdcp)
            ? Pill('danger', `HDCP ${O.Hdcp}`)
            : O.Enabled === true
              ? Pill('success', 'On')
              : Pill('muted', 'Unknown');
    const Format = FormatText(O.Format);
    Cards.push(
      Card({
        Title: `Output ${O.Output}`,
        Badge,
        BodyHtml: Format ? `<div class="text-muted small">${Esc(Format)}</div>` : '',
      })
    );
  }
  return Cards.length ? Head + `<div class="d-grid gap-1 mt-2">${Cards.join('')}</div>` : Head;
}

export const Name = 'Datapath Fx4';
export const Description =
  'Reads a Datapath Fx4, Fx4-SDI or Fx4-HDR video wall controller over its REST API: serial, firmware, active and preferred input, input format, power supply, temperature, HDCP and the state of each output. Flags no input signal, a power fault and HDCP failures by default; optional toggles also flag a fallback from the preferred input, an unexpected input format, outputs switched off, test patterns and a high temperature. The check only reads; preferred input, test pattern and output on/off are offered as actions.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseBody,
  ParseFormat,
  ParseHealth,
  EvaluateHealth,
  ParseResolution,
  ParseInputParam,
  ParseOutputParam,
  ParsePatternParam,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
