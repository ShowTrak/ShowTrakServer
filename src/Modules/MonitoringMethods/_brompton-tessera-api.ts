// The Tessera IP control API as the Brompton Tessera check reads it (see
// brompton-tessera.ts for the field paths): the base URL and the parsing of the
// whole /api/ tree into a snapshot.
import { BuildBaseUrl, Dig, StrOrNull, NumOrNull, BoolOrNull } from './_videoproc-http-shared';
import { IsRecord } from '@showtrak/protocol/common';
import type { MonitoringTargetLike } from './types';

export const API_ROOT = '/api/';

export function BaseOf(Target: MonitoringTargetLike): URL | null {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number.isFinite(Number(Cfg.Port)) ? Number(Cfg.Port) | 0 : 80;
  return BuildBaseUrl(Target && Target.Address, 'http', Port > 0 ? Port : 80);
}

// --- Parsing ----------------------------------------------------------------

export interface TesseraTemperature {
  Name: string;
  Celsius: number;
}

export interface TesseraFan {
  Name: string;
  Status: string | null;
  Speed: number | null;
}

export interface TesseraSnapshot {
  ProcessorName: string | null;
  ProcessorType: string | null;
  Serial: string | null;
  SoftwareVersion: string | null;
  Uptime: string | null;
  PanelsOnline: number | null;
  PanelsWithErrors: number | null;
  PanelsAssociated: number | null;
  Blackout: boolean | null;
  Freeze: boolean | null;
  TestPattern: boolean | null;
  InputPortType: string | null;
  InputPortNumber: number | null;
  InputWidth: number | null;
  InputHeight: number | null;
  InputRefreshRate: number | null;
  PresetName: string | null;
  PresetNumber: string | null;
  Presets: Array<{ Number: number; Name: string | null }>;
  FailoverEnabled: boolean | null;
  FailoverRole: string | null;
  FailoverPartnerPresent: boolean | null;
  CableLoops: Array<{ Loop: string; State: string }>;
  Temperatures: TesseraTemperature[];
  Fans: TesseraFan[];
}

// Turn a nested key path into a readable sensor name: ethernet/sfp/a -> "Ethernet SFP A".
export function SensorName(Parts: string[]): string {
  return Parts.map((Part) =>
    /^(cpu|gpu|dsp|fpga|psu|sfp)$/i.test(Part) || Part.length === 1
      ? Part.toUpperCase()
      : Part.charAt(0).toUpperCase() + Part.slice(1).replace(/-/g, ' ')
  ).join(' ');
}

// Every numeric leaf under system/temperature, whatever its depth.
function CollectTemperatures(Node: unknown, Prefix: string[], Out: TesseraTemperature[]): void {
  if (IsRecord(Node)) {
    for (const [Key, Value] of Object.entries(Node)) {
      CollectTemperatures(Value, [...Prefix, Key], Out);
    }
    return;
  }
  const N = NumOrNull(Node);
  if (N != null && Prefix.length) Out.push({ Name: SensorName(Prefix), Celsius: N });
}

// Fans are objects carrying a status and/or speed leaf (system/fan/case/one/...).
function CollectFans(Node: unknown, Prefix: string[], Out: TesseraFan[]): void {
  if (!IsRecord(Node)) return;
  if ('status' in Node || 'speed' in Node) {
    Out.push({
      Name: SensorName(Prefix),
      Status: StrOrNull(Node.status),
      Speed: NumOrNull(Node.speed),
    });
    return;
  }
  for (const [Key, Value] of Object.entries(Node)) CollectFans(Value, [...Prefix, Key], Out);
}

// The tree below "api", or null when the body is not a Tessera API tree.
export function ApiTree(Json: unknown): Record<string, unknown> | null {
  if (!IsRecord(Json)) return null;
  const Tree = IsRecord(Json.api) ? Json.api : Json;
  // The system branch is present on every documented version; without it this
  // is some other web server.
  return IsRecord(Tree.system) ? Tree : null;
}

export function ParseSnapshot(Tree: Record<string, unknown>): TesseraSnapshot {
  const System = Tree.system as Record<string, unknown>;
  const Panels = IsRecord(Dig(Tree, ['panels', 'statistics']))
    ? Dig(Tree, ['panels', 'statistics'])
    : Dig(Tree, ['devices', 'statistics']);

  const PortType = StrOrNull(Dig(Tree, ['input', 'active', 'source', 'port-type']));
  const PortNumber = NumOrNull(Dig(Tree, ['input', 'active', 'source', 'port-number']));
  // 3.1 reports the active format directly; 3.4 moved it under the port itself.
  let Width = NumOrNull(Dig(Tree, ['input', 'active', 'resolution', 'width']));
  let Height = NumOrNull(Dig(Tree, ['input', 'active', 'resolution', 'height']));
  let Rate = NumOrNull(Dig(Tree, ['input', 'active', 'refresh-rate']));
  if (Width == null && PortType && PortNumber != null) {
    const Meta = Dig(Tree, [
      'input',
      'ports',
      PortType.toLowerCase(),
      String(PortNumber),
      'meta-data',
    ]);
    Width = NumOrNull(Dig(Meta, ['resolution', 'width']));
    Height = NumOrNull(Dig(Meta, ['resolution', 'height']));
    Rate = NumOrNull(Dig(Meta, ['refresh-rate']));
  }

  const Loops: Array<{ Loop: string; State: string }> = [];
  const LoopTree = Dig(Tree, ['output', 'network', 'cable-redundancy', 'loops']);
  if (IsRecord(LoopTree)) {
    for (const [Loop, Value] of Object.entries(LoopTree)) {
      const State = StrOrNull(Dig(Value, ['state']));
      if (State) Loops.push({ Loop, State });
    }
  }

  // The project's presets, numbered by their key under presets/items.
  const Presets: Array<{ Number: number; Name: string | null }> = [];
  const PresetTree = Dig(Tree, ['presets', 'items']);
  if (IsRecord(PresetTree)) {
    for (const [Key, Value] of Object.entries(PresetTree)) {
      const N = Number(Key);
      if (!Number.isInteger(N) || N < 1) continue;
      Presets.push({ Number: N, Name: StrOrNull(Dig(Value, ['name'])) });
    }
    Presets.sort((A, B) => A.Number - B.Number);
  }

  const Temperatures: TesseraTemperature[] = [];
  CollectTemperatures(System.temperature, [], Temperatures);
  const Fans: TesseraFan[] = [];
  CollectFans(System.fan, [], Fans);

  const Failover = ['output', 'network', 'failover'];
  return {
    ProcessorName: StrOrNull(System['processor-name']),
    ProcessorType: StrOrNull(System['processor-type']),
    Serial: StrOrNull(System['serial-number']),
    SoftwareVersion: StrOrNull(System['software-version']),
    Uptime: StrOrNull(System.uptime),
    PanelsOnline: NumOrNull(Dig(Panels, ['online-count'])),
    PanelsWithErrors: NumOrNull(Dig(Panels, ['error-count'])),
    PanelsAssociated: NumOrNull(Dig(Panels, ['associated-count'])),
    Blackout: BoolOrNull(Dig(Tree, ['override', 'blackout', 'enabled'])),
    Freeze: BoolOrNull(Dig(Tree, ['override', 'freeze', 'enabled'])),
    TestPattern: BoolOrNull(Dig(Tree, ['override', 'test-pattern', 'enabled'])),
    InputPortType: PortType,
    InputPortNumber: PortNumber,
    InputWidth: Width,
    InputHeight: Height,
    InputRefreshRate: Rate,
    PresetName: StrOrNull(Dig(Tree, ['presets', 'active', 'name'])),
    PresetNumber: StrOrNull(Dig(Tree, ['presets', 'active', 'number'])),
    Presets,
    FailoverEnabled: BoolOrNull(Dig(Tree, [...Failover, 'settings', 'enabled'])),
    FailoverRole: StrOrNull(Dig(Tree, [...Failover, 'settings', 'role'])),
    FailoverPartnerPresent: BoolOrNull(Dig(Tree, [...Failover, 'state', 'is-partner-present'])),
    CableLoops: Loops,
    Temperatures,
    Fans,
  };
}
