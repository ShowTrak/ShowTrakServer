// Q-SYS design devices: which Named Components are device status components
// (by their Type), how a device's Component.Get / Component.GetControls reply
// reads, and how its status is described. The sources behind these choices are
// under "Design devices" at the top of qsys-core.ts; the reads themselves are
// in _qsys-core-session.ts.
import type { DeviceCategory } from './_qsys-core-settings';
import {
  DescribeError,
  ERR_UNKNOWN_COMPONENT,
  ERR_UNKNOWN_CONTROL,
  PrimNumber,
  PrimString,
  type QrcError,
} from './_qsys-core-protocol';

// --- Design devices ------------------------------------------------------------

// Device status labels on the Status topic's 0–5 scale. Code 3 is "Not
// Present" there but "Unknown" on older device topics, and 4 is "Updating" on
// amplifiers, so the device's own status text is preferred wherever it is
// given (see DescribeDeviceStatus).
const DEVICE_STATUS_LABELS: Record<number, string> = {
  0: 'OK',
  1: 'Compromised',
  2: 'Fault',
  3: 'Unknown',
  4: 'Missing',
  5: 'Initializing',
};

const NOT_PRESENT_RE = /not\s*present/i;

// Code 3 reads as Not Present only when the device says so in its text.
function IsNotPresent(Code: number | null, Text: string | null): boolean {
  return Code === 3 && NOT_PRESENT_RE.test(Text || '');
}

export function DeviceStatusLabel(Code: number | null, Text: string | null = null): string {
  if (Code == null) return 'Unknown';
  if (IsNotPresent(Code, Text)) return 'Not Present';
  return DEVICE_STATUS_LABELS[Code] || `Code ${Code}`;
}

export const CATEGORY_LABELS: Record<DeviceCategory, string> = {
  amp: 'Amplifier',
  io: 'I/O',
  camera: 'Camera',
  bridge: 'Bridge',
  touch: 'Touch panel',
  other: 'Device',
};

// Device status component Types, from QSC's developer-community component
// reference list (see the header). Anything listed here is read in discovery.
const DEVICE_TYPES: Record<string, DeviceCategory> = {
  amplifier_cxq_status: 'amp',
  amplifier_dpa_status: 'amp',
  spaq_status: 'amp',
  io_status: 'io',
  io_22_status: 'io',
  io_510i_status: 'io',
  io_core_110f_status: 'io',
  io_core_8_flex_status: 'io',
  io_core_nano_status: 'io',
  io_dcio_status: 'io',
  lcqln_status: 'io',
  onvif_camera_operative: 'camera',
  io_usb_bridge: 'bridge',
  usb_uvc: 'bridge',
  touch_screen_status: 'touch',
  page_station_hardware_status: 'other',
  vstreamer_status: 'other',
  vstreamer_nv1smb_status: 'other',
};

// Amp Output components: they carry a Status pin AND the channel fault LEDs.
const AMP_OUTPUT_TYPES = new Set(['cxq_amplifier', 'spaq_amplifier', 'amplifier_dataport']);

// Status-named components that are not inventory devices: the Core itself
// (StatusGet already covers it), the status-combining logic block, and the
// POTS line controllers (a phone line, not a piece of hardware).
const NOT_DEVICE_RE = /^(core_status|status_combiner|pots_control_status)/;

// Keyword fallback for a `*_status` Type not in the list (newer hardware),
// first match wins: the specific words first so a USB video bridge is a
// bridge, not a camera.
const CATEGORY_PATTERNS: Array<[DeviceCategory, RegExp]> = [
  ['touch', /touch|tsc/],
  ['bridge', /usb|bridge|ptz[-_ ]?ip/],
  ['camera', /camera|onvif|(^|_)nc[-_ ]?\d/],
  ['amp', /amplifier|cxq|cxd|dpa|spa|mpa/],
  ['io', /qio|lcqln|dcio|(^|_)io(_|$)|flex/],
];

export function IsAmpOutputType(Type: string | null): boolean {
  const Lower = (Type || '').toLowerCase();
  return AMP_OUTPUT_TYPES.has(Lower) || /^[a-z0-9]+_amplifier$/.test(Lower);
}

// Component Type → device category, or null when the component is not a
// device status component at all (a DSP block, an I/O card, a script...).
export function CategorizeType(Type: string | null): DeviceCategory | null {
  const Lower = (Type || '').toLowerCase();
  if (!Lower) return null;
  if (DEVICE_TYPES[Lower]) return DEVICE_TYPES[Lower];
  if (IsAmpOutputType(Lower)) return 'amp';
  if (NOT_DEVICE_RE.test(Lower)) return null;
  // Plugins and extensions: QSC's list types them %PLUGIN%_<id> / %EXT%_<id>.
  if (/^%(plugin|ext)%/.test(Lower)) return 'other';
  if (!/_status$/.test(Lower)) return null;
  for (const [Category, Pattern] of CATEGORY_PATTERNS) {
    if (Pattern.test(Lower)) return Category;
  }
  return 'other';
}

export interface DesignComponent {
  Name: string;
  Type: string | null;
}

// Read a Component.GetComponents result: every entry with a string Name.
export function ParseComponentList(Result: unknown): DesignComponent[] {
  if (!Array.isArray(Result)) return [];
  const Out: DesignComponent[] = [];
  for (const Entry of Result) {
    if (!Entry || typeof Entry !== 'object') continue;
    const Obj = Entry as Record<string, unknown>;
    const Name = typeof Obj.Name === 'string' && Obj.Name ? Obj.Name : PrimString(Obj.ID);
    if (!Name) continue;
    Out.push({ Name, Type: PrimString(Obj.Type) });
  }
  return Out;
}

export interface DeviceReading {
  Name: string;
  Type: string | null;
  Category: DeviceCategory;
  // false until its reply arrives; a probe that ran out of time leaves it false.
  Read: boolean;
  // The Core knows the component (false: error 7, wrong Code Name or Script
  // Access None).
  Found: boolean;
  HasStatus: boolean;
  StatusCode: number | null;
  StatusString: string | null;
  // Amplifier fault controls that are lit, by control name.
  Faults: string[];
  // Whether fault controls were looked for (GetControls was used).
  FaultsChecked: boolean;
  Error: string | null;
}

export function NewDeviceReading(
  Component: DesignComponent,
  Category: DeviceCategory
): DeviceReading {
  return {
    Name: Component.Name,
    Type: Component.Type,
    Category,
    Read: false,
    Found: false,
    HasStatus: false,
    StatusCode: null,
    StatusString: null,
    Faults: [],
    FaultsChecked: false,
    Error: null,
  };
}

// Channel fault indicators from the Amp Output topics: Protect, Over Current
// and Short. Matched on the control's script name, which is INFERRED to
// contain those words; settings next to them (suppress, reset, lockout,
// enable) never count. DAC Output Limit and Limit are deliberately absent:
// they light whenever the signal is driven into the limiter, which is a level
// matter during a loud show, not an amplifier fault.
const FAULT_NAME_RE = /protect|short|over[\s._-]?current/i;
const NOT_FAULT_NAME_RE = /suppress|reset|lock|enable|threshold|select/i;
const BOOLEAN_TYPES = new Set(['boolean', 'led', 'indicator', 'button']);

export function IsLitFault(Control: Record<string, unknown>): boolean {
  const Name = typeof Control.Name === 'string' ? Control.Name : '';
  if (!FAULT_NAME_RE.test(Name) || NOT_FAULT_NAME_RE.test(Name)) return false;
  const Type = typeof Control.Type === 'string' ? Control.Type.toLowerCase() : '';
  const Value = Control.Value;
  // Only on/off controls: a float named "clip" (a meter) is not a fault LED.
  if (typeof Value === 'boolean') return Value;
  if (!BOOLEAN_TYPES.has(Type)) return false;
  const Num = PrimNumber(Value);
  return Num != null && Num !== 0;
}

// Fill a reading from a Component.Get / Component.GetControls result
// ({ Name, Controls: [...] }). The status control is matched without regard
// to case; faults are only looked for when every control was returned.
export function ApplyDeviceResult(
  Reading: DeviceReading,
  Result: unknown,
  StatusControl: string,
  AllControls: boolean
): void {
  Reading.Read = true;
  Reading.Found = true;
  const Obj = Result && typeof Result === 'object' ? (Result as Record<string, unknown>) : {};
  const Controls = Array.isArray(Obj.Controls) ? Obj.Controls : [];
  const Want = StatusControl.toLowerCase();
  for (const Entry of Controls) {
    if (!Entry || typeof Entry !== 'object') continue;
    const Control = Entry as Record<string, unknown>;
    const Name = typeof Control.Name === 'string' ? Control.Name : '';
    if (Name.toLowerCase() === Want && !Reading.HasStatus) {
      Reading.HasStatus = true;
      Reading.StatusCode = PrimNumber(Control.Value);
      Reading.StatusString = typeof Control.String === 'string' ? Control.String : null;
    } else if (AllControls && IsLitFault(Control)) {
      Reading.Faults.push(Name);
    }
  }
  Reading.FaultsChecked = AllControls;
}

export function ApplyDeviceError(Reading: DeviceReading, Err: QrcError): void {
  Reading.Read = true;
  if (Err.Code === ERR_UNKNOWN_COMPONENT) {
    Reading.Found = false;
    return;
  }
  Reading.Found = true;
  // Unknown control: the component exists but has no control by that name.
  if (Err.Code === ERR_UNKNOWN_CONTROL) return;
  Reading.Error = DescribeError(Err);
}

// Is this status a problem? Not Present is not an error in Q-SYS's own terms
// unless the user asked for it to be.
export function DeviceStatusBad(Reading: DeviceReading, FlagNotPresent: boolean): boolean {
  const Code = Reading.StatusCode;
  if (Code == null || Code === 0) return false;
  if (IsNotPresent(Code, Reading.StatusString) && !FlagNotPresent) return false;
  return true;
}

// Words a Q-SYS status text starts with when it already names its state
// ("Fault - PSU over temperature", "Updating firmware").
const STATUS_WORD_RE =
  /^(ok|compromised|fault|unknown|not\s*present|missing|initializing|updating)\b/i;

// The device's own status text when it names the state; otherwise the label
// for its code, with the text after it.
export function DescribeDeviceStatus(Reading: DeviceReading): string {
  const Text = (Reading.StatusString || '').trim();
  if (Text && STATUS_WORD_RE.test(Text)) return Text;
  const Label = DeviceStatusLabel(Reading.StatusCode, Reading.StatusString);
  return Text ? `${Label}: ${Text}` : Label;
}
