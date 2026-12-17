// Biamp Tesira health over the Tesira Text Protocol (TTP) on Telnet, TCP 23.
// Covers Tesira SERVER / SERVER-IO, TesiraFORTÉ and TesiraLUX: anything that
// runs a TTP server. One short-lived session per probe:
//
//   1. Telnet option negotiation. Tesira opens by offering options (IAC WILL /
//      IAC DO ...) and, per Biamp's Telnet page, "if the Control System does not
//      respond to the Telnet session options negotiations, the session will not
//      go ahead". Every offer is refused, exactly as Biamp prescribes for a raw
//      client: WILL → DON'T, DO → WON'T, option byte returned as received.
//   2. Login, only if the device prompts for it. Biamp's TTP Security page says
//      a Telnet session "results in a login prompt"; an unprotected system
//      accepts default / default. The prompt TEXT is not documented: it is
//      recognised by its trailing "login:" / "username:" / "password:", the
//      same rule the Bitfocus Companion Tesira module uses (inferred, not
//      Biamp-documented). A second prompt of the same kind means the
//      credentials were refused.
//   3. The banner "Welcome to the Tesira Text Protocol Server" marks the
//      session as ready (documented).
//   4. Reads, one at a time, each answered by a single "+OK ..." or "-ERR ..." line:
//        DEVICE get deviceInfo        model, revision, serial, firmware
//          (falls back to DEVICE get serialNumber + DEVICE get version when a
//           firmware answers -ERR; deviceInfo's response shape is documented
//           only as a field list, so its "value" wrapper is inferred from the
//           other DEVICE gets)
//        DEVICE get networkStatus     hostname, per-interface link / IP / MAC
//        DEVICE get activeFaultList   the active fault list
//        DEVICE get networkPortInfo   only when port checks are enabled
//        <InstanceTag> get <attribute> [index ...]   only when attribute
//          assertions are enabled
//
// TTP values are JSON-like but not JSON: members are separated by spaces, not
// commas, and enumerations are bare words (LINK_1_GB, INDICATOR_NONE_IN_DEVICE),
// so they go through a tolerant parser of their own (ParseTtpValue).
//
// Everything the check sends is a `get`; nothing in Run() changes the device.
// The operator actions (preset recall, mute) are separate presses, each on its
// own session; see Controllable actions below. SSH (TCP 22) is
// not supported: it would need an SSH client library, and this probe uses Node
// built-ins only. Telnet must be enabled on the device (it is off by default
// since 2016-era firmware).
import { Card, Esc, Note, Pill, Row, Rows, TextRow } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import { DebugHead, HeadAndNote, ReachedResult, UnreachableResult } from './_dsp-console-shared';
import {
  AttributeCommand,
  CheckCredentials,
  ParseAttributeAssertions,
  ParseConfig,
  ParseHealthOptions,
  Settings,
  type HealthOptions,
} from './_biamp-tesira-settings';
import {
  DescribeValue,
  ParseDeviceInfo,
  ParseFaultList,
  ParseNetworkStatus,
  ParsePortInfo,
  ParseReplyLine,
  ParseTtpValue,
  ReplyValue,
  ValueMatches,
  type AttributeReading,
  type Fault,
  type InterfaceStatus,
  type PortStatus,
} from './_biamp-tesira-protocol';
import {
  DetectLoginPrompt,
  QueryTesira,
  TakeReply,
  type LoginState,
  type TesiraSnapshot,
} from './_biamp-tesira-session';
import { Actions, BuildActionCommand, DescribeAction, RunAction } from './_biamp-tesira-actions';

export type { AttributeAssertion } from './_biamp-tesira-settings';
export {
  TelnetNegotiator,
  type AttributeReading,
  type DeviceInfo,
  type Fault,
  type FaultSeverity,
  type InterfaceStatus,
  type PortStatus,
  type TtpReply,
  type TtpValue,
} from './_biamp-tesira-protocol';
export type { LoginState, TesiraProbe, TesiraSnapshot } from './_biamp-tesira-session';

const ID = 'biamp-tesira';

// --- Evaluation --------------------------------------------------------------------

function DescribeFault(Fault: Fault): string {
  return Fault.SerialNumber ? `${Fault.Name} (${Fault.SerialNumber})` : Fault.Name;
}

// The faults that count under the chosen severity, deduplicated by text (a
// server can report an expander's fault both on its own entry and rolled up).
function CountedFaults(Faults: Fault[] | null, MajorOnly: boolean): Fault[] {
  const Seen = new Set<string>();
  const Out: Fault[] = [];
  for (const F of Faults || []) {
    if (MajorOnly && F.Severity !== 'major') continue;
    const Key = `${F.Severity}|${DescribeFault(F)}`;
    if (Seen.has(Key)) continue;
    Seen.add(Key);
    Out.push(F);
  }
  return Out;
}

// The reasons a reachable device is unhealthy, per the enabled options. Pure:
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: TesiraSnapshot, Options: HealthOptions): string[] {
  if (Snapshot.LoginState === 'rejected') {
    return ['Login rejected (check the username and password)'];
  }
  if (!Snapshot.IsTesira) {
    return [Snapshot.Incomplete || 'Responded, but not as a Tesira Text Protocol server'];
  }

  const Reasons: string[] = [];
  if (Snapshot.Incomplete) Reasons.push(Snapshot.Incomplete);

  if (Options.CheckFaults) {
    if (Snapshot.FaultError) {
      Reasons.push(`Fault list unavailable: ${Snapshot.FaultError}`);
    } else if (Snapshot.Faults) {
      const Counted = CountedFaults(Snapshot.Faults, Options.MajorOnly);
      if (Counted.length) {
        const Major = Counted.filter((F) => F.Severity === 'major').length;
        const Head =
          Counted.length === 1
            ? `${Major ? 'Major' : 'Minor'} fault`
            : `${Counted.length} active faults`;
        const Shown = Counted.slice(0, 3).map(DescribeFault).join('; ');
        const More = Counted.length > 3 ? `; +${Counted.length - 3} more` : '';
        Reasons.push(`${Head}: ${Shown}${More}`);
      }
    }
  }

  if (Options.CheckPorts && Options.RequiredPorts.length) {
    if (Snapshot.PortError) {
      Reasons.push(`Port status unavailable: ${Snapshot.PortError}`);
    } else if (Snapshot.Ports) {
      for (const Wanted of Options.RequiredPorts) {
        const Port = Snapshot.Ports.find((P) => P.Name.toLowerCase() === Wanted.toLowerCase());
        if (!Port) Reasons.push(`Port ${Wanted} not found`);
        else if (Port.LinkUp !== true) Reasons.push(`Port ${Port.Name} has no link`);
      }
    }
  }

  if (Options.CheckAttributes) {
    for (const Entry of Options.InvalidAssertions) {
      Reasons.push(
        `Invalid attribute assertion "${Entry}" (use InstanceTag attribute index=value)`
      );
    }
    for (const Reading of Snapshot.Attributes || []) {
      const Assertion = Options.Assertions.find((A) => A.Label === Reading.Label);
      if (!Assertion) continue;
      if (!Reading.Found) {
        Reasons.push(
          `Attribute "${Reading.Label}" not read${Reading.Error ? ` (${Reading.Error})` : ''}`
        );
      } else if (!ValueMatches(Assertion.Expected, Reading.Value)) {
        Reasons.push(
          `Attribute "${Reading.Label}" is ${DescribeValue(Reading.Value)} (expected ${Assertion.Expected})`
        );
      }
    }
  }
  return Reasons;
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const CredentialError = CheckCredentials(Config);
  if (CredentialError) return { Success: false, Error: CredentialError };
  const Options = ParseHealthOptions(Target);

  const Probe = await QueryTesira(Config, Options);
  if (!Probe.Reachable) return UnreachableResult(Probe);

  const { Snapshot } = Probe;
  const Reasons = EvaluateHealth(Snapshot, Options);
  const Device = Snapshot.Device;
  return {
    ...ReachedResult(Reasons, Probe.LatencyMs),
    IsTesira: Snapshot.IsTesira,
    LoginState: Snapshot.LoginState,
    Model: Device ? Device.Model : null,
    Revision: Device ? Device.Revision : null,
    SerialNumber: Device ? Device.SerialNumber : null,
    Firmware: Device ? Device.Firmware : null,
    DeviceError: Snapshot.DeviceError,
    Hostname: Snapshot.Hostname,
    Interfaces: Snapshot.Interfaces,
    NetworkError: Snapshot.NetworkError,
    Faults: Snapshot.Faults,
    FaultError: Snapshot.FaultError,
    Ports: Snapshot.Ports,
    PortError: Snapshot.PortError,
    Attributes: Snapshot.Attributes,
  };
}

// --- Debug panel ---------------------------------------------------------------------

const LOGIN_LABELS: Record<LoginState, string> = {
  'not-asked': 'Not asked',
  ok: 'Logged in',
  rejected: 'Rejected',
};

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Head = DebugHead(Result, Config, 'Failed to reach the Tesira');
  if (!Reachable) {
    return HeadAndNote(
      Head,
      `Failed to reach the Tesira Text Protocol server on TCP ${Config.Port}. Check that Telnet is enabled on the device.`
    );
  }
  if (Result.IsTesira === false) {
    return HeadAndNote(
      Head,
      Result.LoginState === 'rejected'
        ? 'The device refused the username and password'
        : 'The device answered, but not as a Tesira Text Protocol server'
    );
  }

  const Interfaces = Array.isArray(Result.Interfaces)
    ? (Result.Interfaces as InterfaceStatus[])
    : [];
  const Body = [
    ...Head,
    Result.Model ? TextRow('Model', String(Result.Model)) : null,
    Result.SerialNumber ? TextRow('Serial number', String(Result.SerialNumber)) : null,
    Result.Firmware ? TextRow('Firmware', String(Result.Firmware)) : null,
    Result.Hostname ? TextRow('Hostname', String(Result.Hostname)) : null,
    ...Interfaces.map((I) =>
      TextRow(
        `Interface ${I.Name}`,
        [I.Ip, I.Link, I.Mac].filter((Part) => Part != null && Part !== '').join(' · ') || '-'
      )
    ),
    Result.LoginState && Result.LoginState !== 'not-asked'
      ? TextRow('Login', LOGIN_LABELS[Result.LoginState as LoginState] || String(Result.LoginState))
      : null,
    Result.DeviceError ? TextRow('Device info', String(Result.DeviceError)) : null,
    Result.NetworkError ? TextRow('Network status', String(Result.NetworkError)) : null,
  ];

  return (
    Rows(Body) +
    FaultsDebug(Result, Options) +
    PortsDebug(Result, Options) +
    AttributesDebug(Result, Options)
  );
}

// Faults are always shown, whether or not they count towards the status.
function FaultsDebug(Result: MonitoringResult, Options: HealthOptions): string {
  let FaultsHtml = '';
  const Faults = Array.isArray(Result.Faults) ? (Result.Faults as Fault[]) : null;
  if (Result.FaultError) {
    FaultsHtml = Note(`Fault list not read: ${String(Result.FaultError)}`);
  } else if (Faults && !Faults.length) {
    FaultsHtml = Rows([Row('Active faults', Pill('success', 'None'))]);
  } else if (Faults) {
    // A minor fault that does not count (major-only mode) is shown muted.
    FaultsHtml =
      `<div class="text-muted small mt-2 mb-1">Active faults (${Faults.length})</div>` +
      Faults.map((F) =>
        Card({
          Title: F.Name,
          Badge: Pill(
            F.Severity === 'major' ? 'danger' : Options.MajorOnly ? 'muted' : 'warning',
            F.Severity === 'major' ? 'Major' : 'Minor'
          ),
          BodyHtml:
            F.Id || F.SerialNumber
              ? `<div class="text-muted small text-break">${Esc(
                  [F.Id, F.SerialNumber ? `Serial ${F.SerialNumber}` : null]
                    .filter(Boolean)
                    .join(' · ')
                )}</div>`
              : '',
        })
      ).join('');
  }
  if (FaultsHtml) FaultsHtml = `<div class="mt-2 d-grid gap-1">${FaultsHtml}</div>`;
  return FaultsHtml;
}

function PortsDebug(Result: MonitoringResult, Options: HealthOptions): string {
  let PortsHtml = '';
  if (Options.CheckPorts && Options.RequiredPorts.length) {
    const Ports = Array.isArray(Result.Ports) ? (Result.Ports as PortStatus[]) : null;
    if (!Ports) {
      PortsHtml = Note(
        Result.PortError ? `Ports not read: ${String(Result.PortError)}` : 'Ports not read'
      );
    } else {
      PortsHtml = Options.RequiredPorts.map((Wanted) => {
        const Port = Ports.find((P) => P.Name.toLowerCase() === Wanted.toLowerCase());
        const Up = !!Port && Port.LinkUp === true;
        return Card({
          Title: Port ? Port.Name : Wanted,
          TitleClass: 'font-monospace',
          Badge: !Port
            ? Pill('danger', 'Not found')
            : Up
              ? Pill('success', Port.SpeedMbps ? `Link ${Port.SpeedMbps} Mb/s` : 'Link')
              : Pill('warning', 'No link'),
          Highlight: Up,
        });
      }).join('');
    }
    PortsHtml = `<div class="mt-2 d-grid gap-1">${PortsHtml}</div>`;
  }
  return PortsHtml;
}

function AttributesDebug(Result: MonitoringResult, Options: HealthOptions): string {
  let AttributesHtml = '';
  if (Options.CheckAttributes && Options.Assertions.length) {
    const Readings = Array.isArray(Result.Attributes)
      ? (Result.Attributes as AttributeReading[])
      : null;
    if (!Readings) {
      AttributesHtml = Note('Attributes not read');
    } else {
      AttributesHtml = Readings.map((Reading) => {
        const Assertion = Options.Assertions.find((A) => A.Label === Reading.Label);
        const Ok = !!Assertion && Reading.Found && ValueMatches(Assertion.Expected, Reading.Value);
        const Badge = !Reading.Found
          ? Pill('danger', 'Not read')
          : Pill(Ok ? 'success' : 'warning', DescribeValue(Reading.Value));
        const Detail = Reading.Found
          ? `Expected ${Assertion ? Assertion.Expected : '-'}`
          : Reading.Error || 'Not read';
        return Card({
          Title: Reading.Label,
          TitleClass: 'font-monospace',
          Badge,
          Highlight: Ok,
          BodyHtml: `<div class="text-muted small text-break">${Esc(Detail)}</div>`,
        });
      }).join('');
    }
    AttributesHtml = `<div class="mt-2 d-grid gap-1">${AttributesHtml}</div>`;
  }
  return AttributesHtml;
}

export const Name = 'Biamp Tesira';
export const Description =
  'Connects to a Biamp Tesira server, TesiraFORTÉ or TesiraLUX over the Tesira Text Protocol on Telnet (TCP 23) and reads its model, serial number, firmware, hostname, network status and active fault list (read-only). Reports Degraded while the device has an active fault, and optionally when a listed network port has no link or a listed block attribute is not as expected.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseAttributeAssertions,
  AttributeCommand,
  ParseTtpValue,
  ParseReplyLine,
  ReplyValue,
  ParseDeviceInfo,
  ParseNetworkStatus,
  ParseFaultList,
  ParsePortInfo,
  ValueMatches,
  DetectLoginPrompt,
  TakeReply,
  CountedFaults,
  EvaluateHealth,
  QueryTesira,
  BuildActionCommand,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
