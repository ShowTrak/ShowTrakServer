// The Q-SYS Core check's settings and the options read from them: the QRC
// connection, the health checks and which design devices to read. The protocol
// notes are at the top of qsys-core.ts.
import { ParseTcpConfig, type TcpConfig } from './_dsp-console-shared';
import type { MonitoringSettingField, MonitoringTargetLike } from './types';

const DEFAULT_PORT = 1710;
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_STATUS_CONTROL = 'status';

export const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'QRC port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
  },
  {
    Key: 'User',
    Label: 'User',
    Type: 'string',
    Default: '',
    Note: 'A Q-SYS Administrator user with an external-control PIN. Leave blank when Access Control is off on the Core.',
  },
  {
    Key: 'Password',
    Label: 'PIN',
    Type: 'string',
    Default: '',
    Sensitive: true,
    Note: 'The PIN of the user above. Only sent when a user is set.',
  },
  {
    Key: 'CheckStatus',
    Label: 'Check Core status',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded while the Core reports anything other than OK (Compromised, Fault, Missing, Initializing...), quoting the Core’s own status text.',
  },
  {
    Key: 'RequireActive',
    Label: 'Require Active state',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when the Core is Standby or Idle. For a redundant pair, turn this off on the check for the backup Core, which sits in Standby by design.',
  },
  {
    Key: 'CheckDesign',
    Label: 'Check running design',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the running design is not the expected one.',
  },
  {
    Key: 'ExpectedDesign',
    Label: 'Expected design name',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckDesign', Equals: true },
    Note: 'Matched without regard to case. Leave blank to confirm only that a design is running.',
  },
  {
    Key: 'CheckControls',
    Label: 'Check Named Controls',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a listed Named Control does not hold its expected value. Controls are only read while the Core is Active.',
  },
  {
    Key: 'ControlAssertions',
    Label: 'Control assertions',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckControls', Equals: true },
    Note: 'One Name=Value per entry, e.g. MainMute=unmuted, MainMute=false or MainGain=-6. Compared with the control’s string (e.g. "unmuted", "-6.0dB"), then its value; case is ignored, numbers compare numerically and true/false match a 1/0 value.',
  },
  {
    Key: 'CheckDevices',
    Label: 'Check design devices',
    Type: 'boolean',
    Default: false,
    Note: 'Also reads the status of the amplifiers, I/O frames, cameras, bridges and touch panels in the running design, and is Degraded when any of them is not OK. Each device needs Script Access set to External or All in Q-SYS Designer. Devices are only read while the Core is Active.',
  },
  {
    Key: 'DeviceSource',
    Label: 'Devices to check',
    Type: 'select',
    Default: 'discover',
    Options: [
      { value: 'discover', label: 'Find them in the design' },
      { value: 'list', label: 'Only the devices listed' },
    ],
    VisibleWhen: { Key: 'CheckDevices', Equals: true },
    Note: 'Find them in the design checks every device the Core exposes in the categories below. Only the devices listed checks exactly the Code Names you enter, and reports any it cannot find.',
  },
  {
    Key: 'DeviceNames',
    Label: 'Device Code Names',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'list' },
    ],
    Note: 'The Code Name of each device’s Status component, as shown in its Properties in Q-SYS Designer, e.g. Amp-Stage-L.',
  },
  {
    Key: 'DeviceAmps',
    Label: 'Amplifiers',
    Type: 'boolean',
    Default: true,
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'discover' },
    ],
    Note: 'CX-Q, CXD-Q, DPA-Q, SPA-Q and MPA-Q amplifiers.',
  },
  {
    Key: 'DeviceIo',
    Label: 'I/O frames and peripherals',
    Type: 'boolean',
    Default: true,
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'discover' },
    ],
    Note: 'QIO and I/O-Frame expanders, DCIO, Core Flex I/O, and NL / NM peripherals that share the QIO Status component.',
  },
  {
    Key: 'DeviceCameras',
    Label: 'Cameras',
    Type: 'boolean',
    Default: true,
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'discover' },
    ],
    Note: 'NC Series PTZ cameras.',
  },
  {
    Key: 'DeviceBridges',
    Label: 'Bridges',
    Type: 'boolean',
    Default: true,
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'discover' },
    ],
    Note: 'I/O-USB bridges, USB video bridges and PTZ-IP bridges.',
  },
  {
    Key: 'DeviceTouchPanels',
    Label: 'Touch panels',
    Type: 'boolean',
    Default: true,
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'discover' },
    ],
    Note: 'TSC Series touch screen controllers.',
  },
  {
    Key: 'DeviceOther',
    Label: 'Other devices',
    Type: 'boolean',
    Default: false,
    VisibleWhen: [
      { Key: 'CheckDevices', Equals: true },
      { Key: 'DeviceSource', Equals: 'discover' },
    ],
    Note: 'Any other exposed status component, such as NV Series video endpoints, page stations or plugins.',
  },
  {
    Key: 'CheckAmpFaults',
    Label: 'Check amplifier channel faults',
    Type: 'boolean',
    Default: true,
    VisibleWhen: { Key: 'CheckDevices', Equals: true },
    Note: 'Degraded when an amplifier channel shows Protect, Over Current or Short. These are on the amplifier’s Amp Output component, which needs Script Access too. Limiter lights are not faults and are ignored.',
  },
  {
    Key: 'FlagNotPresent',
    Label: 'Flag Not Present devices',
    Type: 'boolean',
    Default: false,
    VisibleWhen: { Key: 'CheckDevices', Equals: true },
    Note: 'Q-SYS reports a device that is not required, or not yet paired, as Not Present and does not treat that as an error. Turn this on to report it anyway.',
  },
  {
    Key: 'StatusControlName',
    Label: 'Status control name',
    Type: 'string',
    Default: DEFAULT_STATUS_CONTROL,
    Advanced: true,
    VisibleWhen: { Key: 'CheckDevices', Equals: true },
    Note: 'The name of the status control inside each device component. Leave it as status unless Tools → View Component Controls Info in Q-SYS Designer shows a different name.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole session: connect, logon, status, control and device reads.',
  },
];

// --- Options -----------------------------------------------------------------

export interface ControlAssertion {
  Name: string;
  Expected: string;
}

export interface QsysConfig extends TcpConfig {
  User: string;
  Password: string;
}

export interface HealthOptions {
  CheckStatus: boolean;
  RequireActive: boolean;
  CheckDesign: boolean;
  ExpectedDesign: string;
  CheckControls: boolean;
  Assertions: ControlAssertion[];
  // Entries that could not be read as Name=Value; reported, never sent.
  InvalidAssertions: string[];
  CheckDevices: boolean;
  Devices: DevicePlan;
}

export type DeviceCategory = 'amp' | 'io' | 'camera' | 'bridge' | 'touch' | 'other';

// What to read for design devices. Pure data, so EvaluateHealth and Debug see
// the same choices QueryCore acted on.
export interface DevicePlan {
  Source: 'discover' | 'list';
  // Code Names to read, for the 'list' source.
  Names: string[];
  // Categories read by the 'discover' source.
  Categories: DeviceCategory[];
  AmpFaults: boolean;
  FlagNotPresent: boolean;
  StatusControl: string;
}

export function ParseConfig(Target: MonitoringTargetLike): QsysConfig {
  const Cfg = (Target && Target.Settings) || {};
  return {
    ...ParseTcpConfig(Target, DEFAULT_PORT, DEFAULT_TIMEOUT_MS),
    User: Cfg.User == null ? '' : String(Cfg.User).trim(),
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
  };
}

// Split `Name=Value` entries. The FIRST `=` separates them: Named Control names
// are free text but an `=` in one is far less likely than in a string value.
export function ParseControlAssertions(Input: unknown): {
  Assertions: ControlAssertion[];
  Invalid: string[];
} {
  const Assertions: ControlAssertion[] = [];
  const Invalid: string[] = [];
  const List = Array.isArray(Input) ? Input : [];
  for (const Raw of List) {
    const Entry = String(Raw == null ? '' : Raw).trim();
    if (!Entry) continue;
    const Eq = Entry.indexOf('=');
    const Name = Eq > 0 ? Entry.slice(0, Eq).trim() : '';
    if (!Name) {
      Invalid.push(Entry);
      continue;
    }
    Assertions.push({ Name, Expected: Entry.slice(Eq + 1).trim() });
  }
  return { Assertions, Invalid };
}

function ParseDeviceNames(Input: unknown): string[] {
  const List = Array.isArray(Input) ? Input : [];
  const Names: string[] = [];
  for (const Raw of List) {
    const Name = String(Raw == null ? '' : Raw).trim();
    if (Name && !Names.includes(Name)) Names.push(Name);
  }
  return Names;
}

export function ParseDevicePlan(Cfg: Record<string, unknown>): DevicePlan {
  // Category toggles default ON except Other: absent means the default.
  const Categories: DeviceCategory[] = [];
  if (Cfg.DeviceAmps !== false) Categories.push('amp');
  if (Cfg.DeviceIo !== false) Categories.push('io');
  if (Cfg.DeviceCameras !== false) Categories.push('camera');
  if (Cfg.DeviceBridges !== false) Categories.push('bridge');
  if (Cfg.DeviceTouchPanels !== false) Categories.push('touch');
  if (Cfg.DeviceOther === true) Categories.push('other');
  const StatusControl =
    typeof Cfg.StatusControlName === 'string' && Cfg.StatusControlName.trim()
      ? Cfg.StatusControlName.trim()
      : DEFAULT_STATUS_CONTROL;
  return {
    Source: Cfg.DeviceSource === 'list' ? 'list' : 'discover',
    Names: ParseDeviceNames(Cfg.DeviceNames),
    Categories,
    AmpFaults: Cfg.CheckAmpFaults !== false,
    FlagNotPresent: Cfg.FlagNotPresent === true,
    StatusControl,
  };
}

export function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const CheckControls = Cfg.CheckControls === true;
  const Parsed = CheckControls
    ? ParseControlAssertions(Cfg.ControlAssertions)
    : { Assertions: [], Invalid: [] };
  return {
    // Default ON: absent means enabled, so only an explicit false turns it off.
    CheckStatus: Cfg.CheckStatus !== false,
    RequireActive: Cfg.RequireActive !== false,
    CheckDesign: Cfg.CheckDesign === true,
    ExpectedDesign: String(Cfg.ExpectedDesign == null ? '' : Cfg.ExpectedDesign).trim(),
    CheckControls,
    Assertions: Parsed.Assertions,
    InvalidAssertions: Parsed.Invalid,
    CheckDevices: Cfg.CheckDevices === true,
    Devices: ParseDevicePlan(Cfg),
  };
}
