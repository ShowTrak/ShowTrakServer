// The critical entities a client reports, each read into the online/degraded
// state its timeline in ./monitoring-history records: applications, USB
// devices, displays, audio endpoints, network interfaces, storage volumes and
// system checks. Pure functions of one client's telemetry.
import { IsArray, IsObject } from '@showtrak/protocol/common';

// Loose client telemetry shape read by the critical-entity extractors. Every
// field is narrowed where it is read.
interface ClientHardwareTelemetryLike {
  UUID?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  RunningApplications?: unknown;
  USBDeviceList?: unknown;
  DisplayList?: unknown;
  AudioDevices?: unknown;
  NetworkStatus?: unknown;
  StorageStatus?: unknown;
  ServiceStatus?: unknown;
  SystemChecks?: unknown;
  ResourceAlarms?: unknown;
  PowerStatus?: unknown;
  Temperatures?: unknown;
  UptimeSeconds?: unknown;
}

// Resolved critical-entity state produced by the per-domain extractors below and
// consumed by the shared NamedHistoryStore: an online/degraded reading for one
// named entity (application, USB device, or display) at sample time.
interface NamedEntityState {
  key: string;
  name: string;
  online: boolean;
  degraded: boolean;
  /** Still monitored, with nothing to say right now: its history stays and gets no sample. */
  unjudged?: boolean;
}

// Resolve the current running/not-running state for every critical application
// on a client, but only when the state can be trusted. Returns null (skip this
// sample, leaving an idle gap) when the client is offline or its application
// monitoring status is not 'ok' (e.g. permission denied / error / unknown) so
// we never paint "not running" red bars for data we could not actually read.
function extractCriticalApplicationStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const running = IsObject(client.RunningApplications) ? client.RunningApplications : null;
  if (!running) return null;
  const status: { State?: unknown } = IsObject(running.Status) ? running.Status : {};
  const state = String(status.State || 'unknown').toLowerCase();
  if (state !== 'ok') return null;
  const items = IsArray(running.Items) ? running.Items : [];
  const capabilities: { Foreground?: unknown } = IsObject(running.Capabilities)
    ? running.Capabilities
    : {};
  // Only a named owner is evidence that the application lost focus (see
  // Client._isOutOfForeground).
  const focusKnown =
    capabilities.Foreground === true &&
    typeof running.Foreground === 'string' &&
    !!running.Foreground;
  const states: NamedEntityState[] = [];
  for (const item of items) {
    if (!IsObject(item) || !item.IsCritical) continue;
    const name = typeof item.Name === 'string' && item.Name.trim() ? item.Name.trim() : null;
    const key = typeof item.Key === 'string' && item.Key.trim() ? item.Key.trim() : name;
    if (!key) continue;
    const isRunning = item.IsRunning !== false;
    // Running but breaking a condition (hung, or not holding the foreground it
    // must) is "online but degraded" (orange), as for a USB device.
    const hung = item.RequireResponding !== false && item.Responding === false;
    const unfocused = item.RequireForeground === true && focusKnown && !item.IsForeground;
    states.push({
      key,
      name: name || key,
      online: isRunning,
      degraded: isRunning && (hung || unfocused),
    });
  }
  return states;
}

// Serial-less critical USB devices are guarded by name + quantity rather than a
// serial number, so their history is keyed by NameKey. This prefix keeps those
// synthetic keys from colliding with real serials in the shared USB store; the
// renderer (monitoring.ts) builds the same key to join the samples back in.
const CRITICAL_USB_NAME_HISTORY_PREFIX = 'usbname:';

// Resolve the current state for every critical USB device on a client. Returns
// null (skip this sample, leaving an idle gap) when the client is offline so we
// never paint "disconnected" red bars for a device whose real state we could not
// observe. Devices with a serial are tracked per serial; serial-less devices
// marked critical-by-name are tracked once per name. Missing (or, by name, short
// of the expected quantity) is "offline" (red); connected but breaking another
// condition (port, firmware, a device error) is "online but degraded"
// (orange). A device absent but allowed to be leaves a gap.
function extractCriticalUSBStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const devices = IsArray(client.USBDeviceList) ? client.USBDeviceList : [];
  const states: NamedEntityState[] = [];
  const byNameKey = new Map<string, NamedEntityState>();
  for (const device of devices) {
    if (!IsObject(device) || !device.IsCritical) continue;
    const manufacturer =
      typeof device.ManufacturerName === 'string' ? device.ManufacturerName.trim() : '';
    const product = typeof device.ProductName === 'string' ? device.ProductName.trim() : '';
    const name = [manufacturer, product].filter(Boolean).join(' ') || 'USB Device';
    const issues = IsArray(device.Issues) ? device.Issues : [];
    // Any issue that is there at all and is not a missing one counts as another.
    const issueKind = (issue: unknown) => (IsObject(issue) ? issue.Kind : undefined);
    const missingIssue = issues.some((issue) => !!issue && issueKind(issue) === 'missing');
    const otherIssue = issues.some((issue) => !!issue && issueKind(issue) !== 'missing');
    const isConnected = device.IsConnected !== false;
    const serial =
      device.SerialNumber != null && String(device.SerialNumber).trim()
        ? String(device.SerialNumber).trim()
        : null;
    if (serial) {
      if (!isConnected && !device.Missing) continue;
      const online = isConnected && !device.Missing;
      states.push({ key: serial, name, online, degraded: online && otherIssue });
      continue;
    }
    // Serial-less, name-guarded: one series per distinct name, folding every
    // card of the name together. "Online" only when the expected quantity is met.
    if (!device.IsCriticalByName) continue;
    const nameKey =
      typeof device.NameKey === 'string' && device.NameKey.trim()
        ? device.NameKey.trim().toLowerCase()
        : '';
    if (!nameKey) continue;
    // Short of its quantity, unless its presence is not required.
    const presenceRequired =
      !device.Critical || !IsObject(device.Critical) || device.Critical.RequirePresent !== false;
    const short = missingIssue || !!device.Missing || (!!device.Shortfall && presenceRequired);
    if (!isConnected && !short) continue;
    const existing = byNameKey.get(nameKey);
    if (existing) {
      existing.online = existing.online && !short;
      existing.degraded = existing.online && (existing.degraded || otherIssue);
      continue;
    }
    const state: NamedEntityState = {
      key: `${CRITICAL_USB_NAME_HISTORY_PREFIX}${nameKey}`,
      name,
      online: !short,
      degraded: !short && otherIssue,
    };
    byNameKey.set(nameKey, state);
    states.push(state);
  }
  return states;
}

// Resolve the current state for every critical display on a client. Returns
// null (skip this sample, leaving an idle gap) when the client is offline so we
// never paint "missing" red bars for a display whose real state we could not
// observe. A connected display meeting its conditions is "online" (green); a
// connected one breaking any is "online but degraded" (orange); a missing one is
// "offline" (red). One that is absent but allowed to be, or not reported yet,
// leaves a gap. Keyed by the critical entry's id, which stays put when the
// display is recognised under another tier of identity.
function extractCriticalDisplayStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const displays = IsArray(client.DisplayList) ? client.DisplayList : [];
  const states: NamedEntityState[] = [];
  for (const display of displays) {
    if (!IsObject(display) || !display.IsCritical) continue;
    const critical = IsObject(display.Critical) ? display.Critical : null;
    const rawID = critical && critical.DisplayID != null ? critical.DisplayID : display.DisplayID;
    const id = rawID != null && String(rawID).trim() ? String(rawID).trim() : null;
    if (!id) continue;
    const label =
      typeof display.Label === 'string' && display.Label.trim() ? display.Label.trim() : null;
    const isConnected = display.IsConnected !== false && !display.Missing;
    if (!isConnected && !display.Missing) continue;
    const issues = IsArray(display.Issues) ? display.Issues : [];
    states.push({
      key: id,
      name: label || 'Display',
      online: isConnected,
      degraded: isConnected && (issues.length > 0 || !!display.Mismatch),
    });
  }
  return states;
}

// Resolve the current state for every critical audio endpoint on a client.
// Null (an idle gap) while the client is offline, for the reason the display
// extractor gives. Connected and healthy is "online"; connected but breaking one
// of its conditions (not default, muted, wrong format, level out of range) is
// "online but degraded"; not reported at all is "offline". An endpoint whose
// state is not yet judged (no trusted sample this connection) is skipped rather
// than painted, so a reconnect never draws a false red bar.
function extractCriticalAudioStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const listed = IsObject(client.AudioDevices) ? client.AudioDevices.Endpoints : undefined;
  const endpoints = IsArray(listed) ? listed : [];
  const states: NamedEntityState[] = [];
  for (const endpoint of endpoints) {
    if (!IsObject(endpoint) || !endpoint.IsCritical) continue;
    const id = typeof endpoint.EndpointID === 'string' ? endpoint.EndpointID.trim() : '';
    if (!id) continue;
    const isConnected = endpoint.IsConnected !== false;
    if (!isConnected && !endpoint.Missing) continue;
    const name =
      typeof endpoint.Name === 'string' && endpoint.Name.trim()
        ? endpoint.Name.trim()
        : 'Audio Device';
    const issues = IsArray(endpoint.Issues) ? endpoint.Issues : [];
    states.push({
      key: id,
      name,
      online: isConnected,
      degraded: isConnected && issues.length > 0,
    });
  }
  return states;
}

// Resolve the current state for every critical network interface on a client,
// on the audio extractor's rules: connected and meeting its conditions is
// "online", connected but not is "online but degraded", missing is "offline".
// An interface that is absent but allowed to be (presence not required), or not
// yet judged on this connection, is skipped: an idle gap, never a red bar.
function extractCriticalNetworkStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const listed = IsObject(client.NetworkStatus) ? client.NetworkStatus.Interfaces : undefined;
  const interfaces = IsArray(listed) ? listed : [];
  const states: NamedEntityState[] = [];
  for (const iface of interfaces) {
    if (!IsObject(iface) || !iface.IsCritical) continue;
    const name = typeof iface.Name === 'string' ? iface.Name.trim() : '';
    if (!name) continue;
    const isConnected = iface.IsConnected !== false;
    if (!isConnected && !iface.Missing) continue;
    const issues = IsArray(iface.Issues) ? iface.Issues : [];
    states.push({
      key: name,
      name,
      online: isConnected,
      degraded: isConnected && issues.length > 0,
    });
  }
  return states;
}

// Resolve the current state for every monitored storage volume on a client, on
// the network extractor's rules: mounted and meeting its conditions is "online",
// mounted but not (low on space, read-only, unhealthy) is "online but degraded",
// missing is "offline". A volume not yet judged on this connection is skipped.
function extractCriticalStorageStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const listed = IsObject(client.StorageStatus) ? client.StorageStatus.Volumes : undefined;
  const volumes = IsArray(listed) ? listed : [];
  const states: NamedEntityState[] = [];
  for (const volume of volumes) {
    if (!IsObject(volume) || !volume.IsCritical) continue;
    const mountPoint = typeof volume.MountPoint === 'string' ? volume.MountPoint.trim() : '';
    if (!mountPoint) continue;
    const isConnected = volume.IsConnected !== false;
    if (!isConnected && !volume.Missing) continue;
    const issues = IsArray(volume.Issues) ? volume.Issues : [];
    const name = typeof volume.Name === 'string' && volume.Name.trim() ? volume.Name.trim() : '';
    states.push({
      key: mountPoint,
      name: name || mountPoint,
      online: isConnected,
      degraded: isConnected && issues.length > 0,
    });
  }
  return states;
}

// Resolve the current state for every monitored service on a client: one that is
// as it should be is "online", one that should be running and is not is
// "offline", and one that should be stopped and is not is "online but degraded".
// While the services are not being read this leaves a gap, and so does a single
// one that cannot be.
function extractCriticalServiceStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const status = IsObject(client.ServiceStatus) ? client.ServiceStatus : null;
  if (!status || status.SampledAt === null || !collectorReporting(status)) return null;
  const states: NamedEntityState[] = [];
  for (const service of IsArray(status.Monitored) ? status.Monitored : []) {
    if (!IsObject(service) || typeof service.Key !== 'string' || !service.Key) continue;
    const faulty = IsArray(service.Issues) && service.Issues.length > 0;
    const shouldStop = service.Expected === 'stopped';
    states.push({
      key: service.Key,
      name: String(service.DisplayName || service.Name || service.Key),
      online: !faulty || shouldStop,
      degraded: faulty && shouldStop,
      unjudged: service.State === 'unknown' && !service.Missing,
    });
  }
  return states;
}

// Resolve each monitored system check (CPU, memory, uptime, power, thermal) to
// healthy or failing. A check with nothing to judge (the client offline, or a
// power/thermal collector that has not reported or cannot) leaves a gap, so a
// machine without the hardware never paints a verdict.
const SYSTEM_CHECKS: Array<{ key: string; field: string; name: string }> = [
  { key: 'cpu', field: 'Cpu', name: 'CPU' },
  { key: 'ram', field: 'Ram', name: 'Memory' },
  { key: 'uptime', field: 'Uptime', name: 'Uptime' },
  { key: 'power', field: 'Power', name: 'Power' },
  { key: 'thermal', field: 'Thermal', name: 'Thermal' },
];
const ALARM_CHECK: Record<string, string> = {
  cpu: 'cpu',
  ram: 'ram',
  uptime: 'uptime',
  power: 'power',
  battery: 'power',
  charging: 'power',
  temperature: 'thermal',
  thermal: 'thermal',
};

function collectorReporting(snapshot: unknown): boolean {
  const status =
    snapshot && typeof snapshot === 'object'
      ? (snapshot as { Status?: { State?: unknown } }).Status
      : null;
  return !!status && status.State === 'ok';
}

function extractSystemCheckStates(
  client: ClientHardwareTelemetryLike | null | undefined
): NamedEntityState[] | null {
  if (!client || !client.Online) return null;
  const checks: Record<string, unknown> = IsObject(client.SystemChecks) ? client.SystemChecks : {};
  const failing = new Set<string>();
  for (const alarm of IsArray(client.ResourceAlarms) ? client.ResourceAlarms : []) {
    const check = IsObject(alarm) ? ALARM_CHECK[String(alarm.Key)] : undefined;
    if (check) failing.add(check);
  }
  const states: NamedEntityState[] = [];
  for (const check of SYSTEM_CHECKS) {
    if (!checks[check.field]) continue;
    if (check.key === 'power' && !collectorReporting(client.PowerStatus)) continue;
    if (check.key === 'thermal' && !collectorReporting(client.Temperatures)) continue;
    if (check.key === 'uptime' && typeof client.UptimeSeconds !== 'number') continue;
    states.push({
      key: check.key,
      name: check.name,
      online: true,
      degraded: failing.has(check.key),
    });
  }
  return states;
}

export {
  extractCriticalApplicationStates,
  extractCriticalUSBStates,
  extractCriticalDisplayStates,
  extractCriticalAudioStates,
  extractCriticalNetworkStates,
  extractCriticalStorageStates,
  extractCriticalServiceStates,
  extractSystemCheckStates,
};
export type { ClientHardwareTelemetryLike, NamedEntityState };
