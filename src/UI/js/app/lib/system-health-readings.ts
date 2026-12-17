// The readings behind the system checks, in an operator's words: uptime, the
// resource alarms a client raises, and the power and temperature sections
// (whether there is anything to show, and the rows when there is). Pure, like
// ./system-health, which builds the monitored-check cards from these and
// exports them too.
import type {
  ClientResourceAlarm,
  ClientResourceAlarmKey,
  ClientSystemCheckKey,
  ClientView,
  PowerStatusSnapshot,
  TemperatureSensor,
  TemperaturesSnapshot,
  ThermalState,
} from '@showtrak/protocol';
import { AudioPlatformLabel, IsVersionAtLeast } from './audio-devices';
import { MINIMUM_SYSTEM_HEALTH_VERSION } from '../../../../common/client-version';

/**
 * The first ShowTrak Client release that reports battery/mains, sleep and
 * resume, temperatures, hung applications and the foreground application.
 */
export { MINIMUM_SYSTEM_HEALTH_VERSION };
export const MINIMUM_SYSTEM_HEALTH_VERSION_LABEL = MINIMUM_SYSTEM_HEALTH_VERSION.join('.');

// --- Uptime ---------------------------------------------------------------------

/** "3d 4h", "4h 12m", "12m 5s", "40s". Two units are plenty to read at a glance. */
export function FormatDuration(Seconds: number | null | undefined): string {
  if (Seconds === null || Seconds === undefined || !Number.isFinite(Seconds) || Seconds < 0) {
    return '';
  }
  const Whole = Math.floor(Seconds);
  const Days = Math.floor(Whole / 86400);
  const Hours = Math.floor((Whole % 86400) / 3600);
  const Minutes = Math.floor((Whole % 3600) / 60);
  const Secs = Whole % 60;
  if (Days > 0) return `${Days}d ${Hours}h`;
  if (Hours > 0) return `${Hours}h ${Minutes}m`;
  if (Minutes > 0) return `${Minutes}m ${Secs}s`;
  return `${Secs}s`;
}

/** Uptime in seconds from the vitals: `Seconds` where sent, else the `HH:mm:ss` string. */
export function UptimeSecondsOf(Client: ClientView): number | null {
  const Uptime = Client.Vitals && Client.Vitals.Uptime;
  if (!Uptime) return null;
  if (typeof Uptime.Seconds === 'number' && Number.isFinite(Uptime.Seconds)) {
    return Math.max(0, Math.floor(Uptime.Seconds));
  }
  const Match =
    typeof Uptime.Formatted === 'string'
      ? /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(Uptime.Formatted.trim())
      : null;
  if (!Match) return null;
  return Number(Match[1]) * 3600 + Number(Match[2]) * 60 + Number(Match[3]);
}

function FormatTimestamp(Ms: number): string {
  try {
    return new Date(Ms).toLocaleString([], {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/**
 * The Usage tab's uptime line. Live while online; once offline the last reading
 * would freeze and mislead, so only the last known boot is shown.
 */
export function UptimeText(Client: ClientView): string {
  const Boot =
    typeof Client.BootTime === 'number' && Client.BootTime > 0
      ? `booted ${FormatTimestamp(Client.BootTime)}`
      : '';
  if (!Client.Online) return Boot ? `Offline - last ${Boot}` : 'Unknown (offline)';
  const Seconds = UptimeSecondsOf(Client);
  if (Seconds === null) return 'Waiting for the client';
  return Boot ? `${FormatDuration(Seconds)} (${Boot})` : FormatDuration(Seconds);
}

// --- Alarms ------------------------------------------------------------------------

const ALARM_LABELS: Record<ClientResourceAlarmKey, string> = {
  cpu: 'High CPU usage',
  ram: 'High memory usage',
  uptime: 'Restart overdue',
  power: 'Running on battery',
  battery: 'Battery low',
  charging: 'Battery not charging',
  temperature: 'High temperature',
  thermal: 'Throttling to cool down',
};

/** The check each alarm belongs to (mirrors ALARM_CHECK in ClientManager/system-checks). */
export const ALARM_CHECK: Record<ClientResourceAlarmKey, ClientSystemCheckKey> = {
  cpu: 'cpu',
  ram: 'ram',
  uptime: 'uptime',
  power: 'power',
  battery: 'power',
  charging: 'power',
  temperature: 'thermal',
  thermal: 'thermal',
};

function AlarmValue(Key: ClientResourceAlarmKey, Value: number | string | null): string {
  if (Value === null || Value === undefined) return 'unknown';
  if (Key === 'thermal') return ThermalStateLabel(String(Value));
  if (Key === 'uptime') return FormatDuration(Number(Value) * 86400);
  return `${Value}${Key === 'temperature' ? '°C' : '%'}`;
}

function AlarmLimit(Key: ClientResourceAlarmKey, Threshold: number | string | null): string {
  if (Threshold === null || Threshold === undefined) return '';
  switch (Key) {
    case 'uptime':
      return `limit ${Threshold} ${Number(Threshold) === 1 ? 'day' : 'days'}`;
    case 'thermal':
      return `allowed up to ${ThermalStateLabel(String(Threshold)).toLowerCase()}`;
    case 'battery':
      return `minimum ${Threshold}%`;
    case 'charging':
      return `must charge below ${Threshold}%`;
    case 'temperature':
      return `limit ${Threshold}°C`;
    default:
      return `limit ${Threshold}%`;
  }
}

/** "High CPU usage - 97% (limit 90%) for 4m 10s". */
export function ResourceAlarmText(Alarm: ClientResourceAlarm, Now: number = Date.now()): string {
  const Label = ALARM_LABELS[Alarm.Key] || 'Alarm';
  const Limit = AlarmLimit(Alarm.Key, Alarm.Threshold);
  const Since = Number.isFinite(Alarm.Since) ? FormatDuration((Now - Alarm.Since) / 1000) : '';
  const Value = Alarm.Key === 'power' ? '' : ` - ${AlarmValue(Alarm.Key, Alarm.Value)}`;
  return `${Label}${Value}${Limit ? ` (${Limit})` : ''}${Since ? ` for ${Since}` : ''}`;
}

/** Whether one alarm is standing, for colouring its chart. */
export function IsAlarmActive(Client: ClientView, Key: ClientResourceAlarmKey): boolean {
  return Client.Online === true && (Client.ResourceAlarms || []).some((A) => A.Key === Key);
}

// --- Power and temperatures --------------------------------------------------------

/**
 * Which overall message a power or temperature section shows, on the audio
 * section's rules: `outdated` (client predates it), `waiting`, `offline`,
 * `unsupported` / `error` (the client tried and its platform said no), `ok`.
 */
export type HealthSectionState =
  'outdated' | 'waiting' | 'offline' | 'unsupported' | 'error' | 'ok';

function SectionState(
  Client: ClientView,
  Snapshot: PowerStatusSnapshot | TemperaturesSnapshot | null | undefined
): HealthSectionState {
  if (!IsVersionAtLeast(Client.Version, MINIMUM_SYSTEM_HEALTH_VERSION)) return 'outdated';
  if (!Client.Online) return 'offline';
  if (!Snapshot) return 'waiting';
  if (Snapshot.Status.State === 'unsupported') return 'unsupported';
  if (Snapshot.Status.State === 'error') return 'error';
  if (Snapshot.Status.State === 'ok') return 'ok';
  return 'waiting';
}

export function GetPowerSectionState(Client: ClientView): HealthSectionState {
  return SectionState(Client, Client.PowerStatus);
}

export function GetTemperatureSectionState(Client: ClientView): HealthSectionState {
  return SectionState(Client, Client.Temperatures);
}

export function HealthSectionMessage(
  State: Exclude<HealthSectionState, 'ok'>,
  Client: ClientView,
  Domain: 'power' | 'temperature'
): { Title: string; Body: string } {
  const Snapshot = Domain === 'power' ? Client.PowerStatus : Client.Temperatures;
  const Platform = AudioPlatformLabel(Snapshot?.Status?.Platform, Client.OperatingSystem);
  const Noun = Domain === 'power' ? 'Power' : 'Temperatures';
  const What = Domain === 'power' ? 'battery, mains power and sleep' : 'temperatures';
  switch (State) {
    case 'outdated':
      return {
        Title: `${Noun} Unsupported`,
        Body: `Monitoring ${What} needs ShowTrak Client ${MINIMUM_SYSTEM_HEALTH_VERSION_LABEL} or later${
          Client.Version ? ` (this client runs ${Client.Version})` : ''
        }. Update the client to monitor it.`,
      };
    case 'waiting':
      return {
        Title: `Waiting for ${Noun}`,
        Body: `This client has not reported its ${What} yet.`,
      };
    case 'offline':
      return {
        Title: 'Client Offline',
        Body: `${Noun} are reported while the client is connected.`,
      };
    case 'unsupported':
      return {
        Title: `${Noun} Not Available`,
        Body: Snapshot?.Status?.Message || `Monitoring ${What} is not available on ${Platform}.`,
      };
    case 'error':
    default:
      return {
        Title: `${Noun} Warning`,
        Body: Snapshot?.Status?.Message || `The client failed to read its ${What}.`,
      };
  }
}

export interface HealthRow {
  Label: string;
  Value: string;
  // 'bad' draws the row as a fault; 'good' as healthy; '' plain.
  Tone: 'bad' | 'good' | '';
}

/**
 * The power card's readings beyond what its conditions show: time remaining on
 * battery, and when the machine last slept and woke.
 */
export function PowerDetailRows(Power: PowerStatusSnapshot, Now: number = Date.now()): HealthRow[] {
  const Rows: HealthRow[] = [];
  if (Power.Battery && Power.Battery.TimeRemainingMinutes !== null && Power.OnBattery) {
    Rows.push({
      Label: 'Time Remaining',
      Value: FormatDuration(Power.Battery.TimeRemainingMinutes * 60),
      Tone: '',
    });
  }
  const Ago = (At: number) => `${FormatTimestamp(At)} (${FormatDuration((Now - At) / 1000)} ago)`;
  Rows.push({
    Label: 'Last Sleep',
    Value: Power.LastSuspendAt ? Ago(Power.LastSuspendAt) : 'Not since the client started',
    Tone: '',
  });
  Rows.push({
    Label: 'Last Wake',
    Value: Power.LastResumeAt ? Ago(Power.LastResumeAt) : 'Not since the client started',
    Tone: '',
  });
  return Rows;
}

const THERMAL_STATE_LABELS: Record<ThermalState, string> = {
  nominal: 'Normal',
  fair: 'Fair',
  serious: 'Serious - throttling',
  critical: 'Critical - throttling hard',
};

/** What the operating system's thermal state means, in an operator's words. */
export function ThermalStateLabel(State: string | null | undefined): string {
  return (State && THERMAL_STATE_LABELS[State as ThermalState]) || 'Unknown';
}

const SENSOR_KIND_ORDER: Record<TemperatureSensor['Kind'], number> = {
  cpu: 0,
  gpu: 1,
  system: 2,
  storage: 3,
  battery: 4,
  other: 5,
};

/** Each sensor, CPU first and hottest of a kind first; over the limit reads as a fault. */
export function TemperatureRows(
  Snapshot: TemperaturesSnapshot,
  Threshold: number | null | undefined
): HealthRow[] {
  const Rows: HealthRow[] = [];
  const Sensors = Snapshot.Sensors.slice().sort(
    (A, B) => SENSOR_KIND_ORDER[A.Kind] - SENSOR_KIND_ORDER[B.Kind] || B.Celsius - A.Celsius
  );
  for (const Sensor of Sensors) {
    const Hot = typeof Threshold === 'number' && Sensor.Celsius > Threshold;
    Rows.push({
      Label: Sensor.Name,
      Value: `${Sensor.Celsius.toFixed(Number.isInteger(Sensor.Celsius) ? 0 : 1)}°C`,
      Tone: Hot ? 'bad' : '',
    });
  }
  return Rows;
}
