// Q-SYS Core health over QRC (Q-SYS Remote Control, the JSON-RPC 2.0 API on
// TCP 1710). One short-lived session per probe:
//
//   1. `Logon` { User, Password }: only when a user is supplied. Cores with
//      Access Control enabled refuse other methods without it (error 10,
//      "Logon required"); the password is the user's external-control PIN.
//   2. `StatusGet`: Platform, State (Active / Standby / Idle), DesignName,
//      DesignCode, IsRedundant, IsEmulator and Status { Code, String }.
//   3. `Control.Get` [names]: only when control assertions are enabled, and
//      only on an Active Core (QRC says commands sent to the inactive Core of a
//      redundant pair are ignored or refused with -32604, so asking would just
//      burn the timeout).
//   4. Design devices: only when Check design devices is on, and only on an
//      Active Core. `Component.GetComponents` lists the design's Named
//      Components (those whose Script Access is External or All; the default,
//      None, hides a component from QRC entirely), then each device is read with
//      `Component.Get` { Name, Controls: [status] }, or `Component.GetControls`
//      for an amplifier whose channel fault LEDs are wanted. Those reads are
//      sent together and matched by id, as Q-SYS's own QRWC library does.
//
// Framing: every message in both directions is one JSON object terminated by a
// NUL byte. Responses carry the request's numeric id; the Core also pushes an
// unsolicited `EngineStatus` notification (no id) as soon as a client connects
// and whenever its state changes. Replies are therefore matched by id, never by
// arrival order, and notifications are only ever used as a fallback snapshot.
//
// The check changes nothing on the Core: Logon / StatusGet / Control.Get /
// Component.GetComponents / Component.Get / Component.GetControls are all
// reads. The session closes as soon as the last answer arrives, well inside the
// Core's 60-second idle disconnect, so no NoOp keep-alive is needed.
//
// Actions (operator-pressed, separate session each): Snapshot.Load and
// Control.Set, exactly as QRC_Commands documents them. Both are sent only after
// StatusGet shows the Core is Active, since the inactive Core of a redundant
// pair refuses QRC commands (-32604).
//
// Status.Code: the QRC page only documents 0 = "OK". The Core's status uses the
// same 0–5 scale as every Q-SYS Status control (0 OK, 1 Compromised, 2 Fault,
// 3 Unknown / Not Present, 4 Missing, 5 Initializing), so a non-zero code is
// reported with that label AND the Core's own Status.String, which is the text
// an operator recognises from Core Manager.
//
// Design devices. Documented (help.qsys.com Schematic Library, Status topic):
// a device Status component's status pin uses the 0–5 scale above, where 3 is
// "Not Present" (a device whose Is Required property is No, or a dynamically
// paired one not yet paired), which Q-SYS itself does not treat as an error.
// Older device topics (CX-Q / DPA-Q / SPA-Q status and Amp Output, TSC status,
// I/O Frame status) still document 3 as "Unknown (red)" and 4 as "Updating",
// so code 3 only counts as Not Present when the status text says so.
//   - Component Type strings: QRC only says Type "identifies the component's
//     class". The exact strings come from QSC's developer-community reference
//     list (github.com/Q-SYS-Communities-for-Developers/reference-files,
//     Lua Modules/ComponentSelector), e.g. amplifier_cxq_status, cxq_amplifier,
//     lcqln_status, io_status, touch_screen_status, onvif_camera_operative,
//     io_usb_bridge; they are also the Schematic Library topic file names. Only
//     status components (and amplifier Amp Output components) are read, so a
//     design's DSP blocks and I/O cards cost nothing. A `*_status` Type not in
//     that list (newer hardware) is placed by keyword.
//   - The status control's script name `status`: the topics give display names
//     only ("Amplifier Status", "Touchscreen Status"). The Core's own Status
//     component is read as `status` by a published Q-SYS plugin
//     (github.com/llamafilm/qsys-plugin-prometheus-exporter); device Status
//     components are INFERRED to match, and it is a setting so an installer can
//     correct it from Designer's Tools → View Component Controls Info.
//   - Amplifier faults: the Amp Output topics document Protect, Over Current and
//     Short LEDs per channel (and a Status pin). Their script names are INFERRED
//     to contain those words; only boolean controls count. DAC Output Limit and
//     Limit light on a hard-driven signal, not a fault, so they never count.
import { Card, Esc, Note, Pill, Row, Rows, TextRow } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import { DebugHead, HeadAndNote, ReachedResult, UnreachableResult } from './_dsp-console-shared';
import {
  ParseConfig,
  ParseControlAssertions,
  ParseDevicePlan,
  ParseHealthOptions,
  Settings,
  type DevicePlan,
  type HealthOptions,
} from './_qsys-core-settings';
import {
  ControlMatches,
  DescribeReading,
  OneMatches,
  ParseControlResult,
  ParseCoreStatus,
  ParseError,
  SplitFrames,
  StatusLabel,
  type ControlReading,
} from './_qsys-core-protocol';
import {
  ApplyDeviceResult,
  CATEGORY_LABELS,
  CategorizeType,
  DescribeDeviceStatus,
  DeviceStatusBad,
  DeviceStatusLabel,
  IsLitFault,
  ParseComponentList,
  type DesignComponent,
  type DeviceReading,
} from './_qsys-core-devices';
import {
  DesignComponentsCache,
  MAX_DEVICES,
  QueryCore,
  type CoreSnapshot,
  type LogonState,
} from './_qsys-core-session';
import {
  Actions,
  DescribeAction,
  GetActionOptions,
  ParseControlValue,
  RunAction,
} from './_qsys-core-actions';

export type { ControlAssertion, DeviceCategory, DevicePlan } from './_qsys-core-settings';
export type { ControlReading, CoreStatus, QrcError } from './_qsys-core-protocol';
export type { DesignComponent, DeviceReading } from './_qsys-core-devices';
export type { CoreProbe, CoreSnapshot, LogonState } from './_qsys-core-session';

const ID = 'qsys-core';
// Device problems quoted in DegradedReason before the rest are summarised.
const MAX_DEVICE_REASONS = 5;

// --- Evaluation ----------------------------------------------------------------

// The reasons the design devices are unhealthy. Readings that never arrived
// are covered by the session's Incomplete reason, not repeated per device.
function EvaluateDevices(Snapshot: CoreSnapshot, Plan: DevicePlan): string[] {
  const Reasons: string[] = [];
  if (Snapshot.DevicesSkipped) return Reasons; // Standby / Idle: RequireActive speaks for it
  if (Snapshot.DiscoveryError) {
    Reasons.push(`Could not list design devices: ${Snapshot.DiscoveryError}`);
    return Reasons;
  }
  const Devices = Snapshot.Devices;
  if (!Devices) return Reasons;
  const Problems: string[] = [];
  for (const Reading of Devices) {
    if (!Reading.Read) continue;
    const Label = `${CATEGORY_LABELS[Reading.Category]} "${Reading.Name}"`;
    if (!Reading.Found) {
      Problems.push(
        `${Label} not found (check its Code Name and that Script Access is External or All)`
      );
      continue;
    }
    if (Reading.Error) {
      Problems.push(`${Label} could not be read (${Reading.Error})`);
      continue;
    }
    if (!Reading.HasStatus) {
      // A discovered component with no status control is quietly skipped; a
      // listed one was named on purpose. Lit faults count either way.
      if (Plan.Source === 'list') {
        Problems.push(`${Label} has no "${Plan.StatusControl}" control`);
      }
    } else if (DeviceStatusBad(Reading, Plan.FlagNotPresent)) {
      Problems.push(`${Label} ${DescribeDeviceStatus(Reading)}`);
    }
    if (Reading.Faults.length) {
      Problems.push(`${Label} channel fault: ${Reading.Faults.join(', ')}`);
    }
  }
  if (
    Plan.Source === 'discover' &&
    !Snapshot.Incomplete &&
    !Devices.some((Reading) => Reading.Read && (Reading.HasStatus || Reading.FaultsChecked))
  ) {
    Problems.push('No design devices found (set Script Access to External or All)');
  }
  Reasons.push(...Problems.slice(0, MAX_DEVICE_REASONS));
  if (Problems.length > MAX_DEVICE_REASONS) {
    Reasons.push(`${Problems.length - MAX_DEVICE_REASONS} more device problems`);
  }
  return Reasons;
}

// The reasons a reachable Core is unhealthy, per the enabled options. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: CoreSnapshot, Options: HealthOptions): string[] {
  if (!Snapshot.IsQsys) return ['Responded, but not as a Q-SYS Core (QRC)'];

  const Reasons: string[] = [];
  // A Core answers a bad PIN with error 10 "Logon required", the same code a
  // missing logon gets, so the two cases are told apart by whether one was sent.
  const LogonRejected = Snapshot.LogonState === 'rejected';
  if (LogonRejected) Reasons.push('Logon rejected (check the user and PIN)');
  if (Snapshot.StatusGetError) {
    const NeedsLogon = /logon required|\(10\)$/i.test(Snapshot.StatusGetError);
    if (!NeedsLogon) Reasons.push(`StatusGet failed: ${Snapshot.StatusGetError}`);
    else if (!LogonRejected) Reasons.push('Logon required: set a user and PIN');
  }
  if (Snapshot.Incomplete) Reasons.push(Snapshot.Incomplete);

  const Status = Snapshot.Status;
  if (Status) {
    // EngineStatus carries no Status object, so the code is only judged when
    // StatusGet itself answered.
    if (Options.CheckStatus && Status.StatusCode != null && Status.StatusCode !== 0) {
      const Label = StatusLabel(Status.StatusCode);
      const Text = (Status.StatusString || '').trim();
      Reasons.push(
        Text && Text.toLowerCase() !== Label.toLowerCase()
          ? `Core status ${Label}: ${Text}`
          : `Core status ${Label}`
      );
    }
    if (Options.RequireActive && Status.State != null && Status.State !== 'Active') {
      Reasons.push(
        Status.State === 'Idle'
          ? 'Core is Idle (no design running)'
          : `Core is ${Status.State} (not Active)`
      );
    }
    if (Options.CheckDesign) {
      const Design = (Status.DesignName || '').trim();
      if (!Design) {
        Reasons.push('No design running');
      } else if (
        Options.ExpectedDesign &&
        Design.toLowerCase() !== Options.ExpectedDesign.toLowerCase()
      ) {
        Reasons.push(`Design "${Design}" (expected "${Options.ExpectedDesign}")`);
      }
    }
  }

  if (Options.CheckControls) {
    for (const Entry of Options.InvalidAssertions) {
      Reasons.push(`Invalid control assertion "${Entry}" (use Name=Value)`);
    }
    for (const Reading of Snapshot.Controls || []) {
      const Assertion = Options.Assertions.find((A) => A.Name === Reading.Name);
      if (!Assertion) continue;
      if (!Reading.Found) {
        Reasons.push(
          `Control "${Reading.Name}" not found${Reading.Error ? ` (${Reading.Error})` : ''}`
        );
      } else if (!ControlMatches(Assertion.Expected, Reading)) {
        Reasons.push(
          `Control "${Reading.Name}" is ${DescribeReading(Reading)} (expected ${Assertion.Expected})`
        );
      }
    }
  }

  if (Options.CheckDevices) Reasons.push(...EvaluateDevices(Snapshot, Options.Devices));
  return Reasons;
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Options = ParseHealthOptions(Target);
  const Names = Array.from(new Set(Options.Assertions.map((A) => A.Name)));

  const Probe = await QueryCore(Config, Names, Options.CheckDevices ? Options.Devices : null);
  if (!Probe.Reachable) return UnreachableResult(Probe);

  const { Snapshot } = Probe;
  const Reasons = EvaluateHealth(Snapshot, Options);
  const Status = Snapshot.Status;
  return {
    ...ReachedResult(Reasons, Probe.LatencyMs),
    IsQsys: Snapshot.IsQsys,
    Platform: Status ? Status.Platform : null,
    State: Status ? Status.State : null,
    DesignName: Status ? Status.DesignName : null,
    DesignCode: Status ? Status.DesignCode : null,
    IsRedundant: Status ? Status.IsRedundant : null,
    IsEmulator: Status ? Status.IsEmulator : null,
    StatusCode: Status ? Status.StatusCode : null,
    StatusString: Status ? Status.StatusString : null,
    StatusSource: Snapshot.StatusSource,
    LogonState: Snapshot.LogonState,
    LogonError: Snapshot.LogonError,
    Controls: Snapshot.Controls,
    ControlsSkipped: Snapshot.ControlsSkipped,
    ...(Options.CheckDevices
      ? {
          Devices: Snapshot.Devices,
          DevicesSkipped: Snapshot.DevicesSkipped,
          DiscoveryError: Snapshot.DiscoveryError,
          DevicesUnmatched: Snapshot.DevicesUnmatched,
          DevicesOverLimit: Snapshot.DevicesOverLimit,
        }
      : {}),
  };
}

// --- Debug panel -----------------------------------------------------------------

const LOGON_LABELS: Record<LogonState, string> = {
  'not-attempted': 'Not attempted',
  ok: 'Logged on',
  rejected: 'Rejected',
};

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Head = DebugHead(Result, Config, 'Failed to reach the Core');
  if (!Reachable) {
    return HeadAndNote(Head, `Failed to reach Q-SYS Remote Control on TCP ${Config.Port}`);
  }
  if (Result.IsQsys === false) {
    return HeadAndNote(Head, 'The device answered, but not as a Q-SYS Core');
  }

  const Code = Result.StatusCode == null ? null : Number(Result.StatusCode);
  const StatusText =
    Code == null
      ? null
      : `${StatusLabel(Code)}${
          Result.StatusString &&
          String(Result.StatusString).trim().toLowerCase() !== StatusLabel(Code).toLowerCase()
            ? ` - ${String(Result.StatusString)}`
            : ''
        }`;
  const Flags: string[] = [];
  if (Result.IsRedundant === true) Flags.push('Redundant');
  if (Result.IsEmulator === true) Flags.push('Emulator');

  const Body = [
    ...Head,
    Result.Platform != null && Result.Platform !== ''
      ? TextRow('Platform', String(Result.Platform))
      : null,
    Result.State != null
      ? Row('State', Pill(Result.State === 'Active' ? 'success' : 'warning', String(Result.State)))
      : null,
    StatusText != null
      ? Row('Core status', Pill(Code === 0 ? 'success' : 'warning', StatusText))
      : null,
    Result.DesignName != null
      ? TextRow(
          'Design',
          (String(Result.DesignName) || '(none)') +
            (Options.CheckDesign && Options.ExpectedDesign
              ? ` (expected "${Options.ExpectedDesign}")`
              : '')
        )
      : null,
    Result.DesignCode ? TextRow('Design code', String(Result.DesignCode)) : null,
    Flags.length ? TextRow('Mode', Flags.join(' · ')) : null,
    Result.LogonState && Result.LogonState !== 'not-attempted'
      ? TextRow(
          'Logon',
          (LOGON_LABELS[Result.LogonState as LogonState] || String(Result.LogonState)) +
            (Result.LogonError ? ` - ${String(Result.LogonError)}` : '')
        )
      : null,
    Result.StatusSource === 'EngineStatus'
      ? TextRow('Source', 'EngineStatus notification (StatusGet not answered)')
      : null,
  ];

  let ControlsHtml = '';
  if (Options.CheckControls && Options.Assertions.length) {
    const Readings = Array.isArray(Result.Controls) ? (Result.Controls as ControlReading[]) : null;
    if (!Readings) {
      ControlsHtml = Note(
        Result.ControlsSkipped
          ? `Named Controls not read: ${String(Result.ControlsSkipped)}`
          : 'Named Controls not read'
      );
    } else {
      ControlsHtml = Readings.map((Reading) => {
        const Assertion = Options.Assertions.find((A) => A.Name === Reading.Name);
        const Ok = !!Assertion && ControlMatches(Assertion.Expected, Reading);
        const Badge = !Reading.Found
          ? Pill('danger', 'Not found')
          : Ok
            ? Pill('success', DescribeReading(Reading))
            : Pill('warning', DescribeReading(Reading));
        const Detail = Reading.Found
          ? `Expected ${Assertion ? Assertion.Expected : '-'} · value ${Reading.Value === undefined ? '-' : String(Reading.Value)}`
          : Reading.Error || 'Not found';
        return Card({
          Title: Reading.Name,
          TitleClass: 'font-monospace',
          Badge,
          Highlight: Ok,
          BodyHtml: `<div class="text-muted small text-break">${Esc(Detail)}</div>`,
        });
      }).join('');
    }
    ControlsHtml = `<div class="mt-2 d-grid gap-1">${ControlsHtml}</div>`;
  }

  return Rows(Body) + ControlsHtml + DevicesDebug(Result, Options);
}

// One card per design device: its status as the Core reports it, plus any lit
// amplifier fault, then notes for what was skipped or not matched.
function DevicesDebug(Result: MonitoringResult, Options: HealthOptions): string {
  if (!Options.CheckDevices) return '';
  const Plan = Options.Devices;
  const Parts: string[] = ['<div class="text-muted small mt-2">Design devices</div>'];
  if (Result.DevicesSkipped) {
    Parts.push(Note(`Devices not read: ${String(Result.DevicesSkipped)}`));
  } else if (Result.DiscoveryError) {
    Parts.push(Note(`Could not list design devices: ${String(Result.DiscoveryError)}`));
  } else if (!Array.isArray(Result.Devices)) {
    Parts.push(Note('Devices not read'));
  } else {
    const Readings = Result.Devices as DeviceReading[];
    if (!Readings.length) {
      Parts.push(
        Note(
          Plan.Source === 'list'
            ? 'No devices listed'
            : 'No devices found in the enabled categories. Each needs Script Access set to External or All.'
        )
      );
    }
    for (const Reading of Readings) {
      // Discovery reads every component in a category; ones with no status
      // control are not devices and are left out of the table.
      if (
        Plan.Source === 'discover' &&
        Reading.Read &&
        Reading.Found &&
        !Reading.HasStatus &&
        !Reading.Faults.length &&
        !Reading.Error
      ) {
        continue;
      }
      const Bad = DeviceStatusBad(Reading, Plan.FlagNotPresent) || Reading.Faults.length > 0;
      let Badge: string;
      if (!Reading.Read) Badge = Pill('muted', 'Not read in time');
      else if (!Reading.Found) Badge = Pill('danger', 'Not found');
      else if (Reading.Error) Badge = Pill('danger', 'Error');
      else if (!Reading.HasStatus)
        Badge = Pill('warning', Reading.Faults.length ? 'Channel fault' : 'No status control');
      else if (Reading.StatusCode == null) Badge = Pill('muted', Reading.StatusString || 'Unknown');
      else Badge = Pill(Bad ? 'warning' : 'success', DescribeDeviceStatus(Reading));
      const Detail = [
        CATEGORY_LABELS[Reading.Category] || 'Device',
        Reading.Type ? `type ${Reading.Type}` : null,
        Reading.Faults.length ? `faults: ${Reading.Faults.join(', ')}` : null,
        Reading.FaultsChecked && !Reading.Faults.length ? 'no channel faults' : null,
        Reading.Error,
      ]
        .filter(Boolean)
        .join(' · ');
      Parts.push(
        Card({
          Title: Reading.Name,
          TitleClass: 'font-monospace',
          Badge,
          Highlight: Reading.Read && Reading.HasStatus && !Bad,
          BodyHtml: `<div class="text-muted small text-break">${Esc(Detail)}</div>`,
        })
      );
    }
    const OverLimit = Number(Result.DevicesOverLimit) || 0;
    if (OverLimit > 0) {
      Parts.push(Note(`${OverLimit} more devices not read (limit ${MAX_DEVICES} per check)`));
    }
  }
  const Unmatched = Array.isArray(Result.DevicesUnmatched)
    ? (Result.DevicesUnmatched as DesignComponent[])
    : [];
  if (Unmatched.length) {
    const Shown = Unmatched.slice(0, 12)
      .map((Component) =>
        Component.Type ? `${Component.Name} (${Component.Type})` : Component.Name
      )
      .join(', ');
    const More = Unmatched.length > 12 ? ` and ${Unmatched.length - 12} more` : '';
    Parts.push(
      Note(
        `Not in a device category: ${Shown}${More}. Turn on Other devices, or list a device by its Code Name, to check it.`
      )
    );
  }
  return `<div class="mt-2 d-grid gap-1">${Parts.join('')}</div>`;
}

export const Name = 'Q-SYS Core';
export const Description =
  'Connects to a Q-SYS Core over Q-SYS Remote Control (QRC, TCP 1710) and reads its status, state, running design and redundancy flags without changing anything. Reports Degraded when the Core status is not OK or the Core is not Active, and optionally when the design or listed Named Controls are not as expected, or when an amplifier, I/O frame, camera, bridge or touch panel in the design is not OK. Its actions load a snapshot or set a Named Control on the Active Core.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
// After an action, or when the registry is told the device changed: list the
// design afresh on the next probe.
function InvalidateCaches(Target: MonitoringTargetLike): void {
  const Config = ParseConfig(Target);
  DesignComponentsCache.delete(`${Config.Address}:${Config.Port}`);
}

export const _internal = {
  DesignComponentsCache,
  ParseConfig,
  ParseHealthOptions,
  ParseControlAssertions,
  SplitFrames,
  ParseError,
  ParseCoreStatus,
  ParseControlResult,
  OneMatches,
  ControlMatches,
  StatusLabel,
  EvaluateHealth,
  QueryCore,
  ParseDevicePlan,
  CategorizeType,
  ParseComponentList,
  ApplyDeviceResult,
  IsLitFault,
  EvaluateDevices,
  DeviceStatusLabel,
  ParseControlValue,
};
export {
  ID,
  Settings,
  Actions,
  Run,
  RunAction,
  GetActionOptions,
  DescribeAction,
  Debug,
  InvalidateCaches,
};
