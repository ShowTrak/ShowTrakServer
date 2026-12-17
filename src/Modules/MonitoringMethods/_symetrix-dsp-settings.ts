// The Symetrix DSP check's settings: the editor's schema and how a check's
// settings are read into the address, budget and health options.
import type { MonitoringSettingField, MonitoringTargetLike } from './types';
import { ParseTcpConfig, type TcpConfig } from './_dsp-console-shared';

export const DEFAULT_PORT = 48631;
export const DEFAULT_TIMEOUT_MS = 4000;
export const MAX_CONTROL_NUMBER = 10000;
export const MAX_CONTROL_VALUE = 65535;
export const MAX_PRESET = 1000;

export const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Control port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'Symetrix units accept control commands on TCP 48631.',
  },
  {
    Key: 'CheckPreset',
    Label: 'Check last preset',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the last preset loaded is not the expected one.',
  },
  {
    Key: 'ExpectedPreset',
    Label: 'Expected preset number',
    Type: 'number',
    Default: 1,
    Min: 1,
    Max: MAX_PRESET,
    VisibleWhen: { Key: 'CheckPreset', Equals: true },
    Note: 'The preset number as shown in Composer. A unit that has not loaded a preset since it started reports none.',
  },
  {
    Key: 'CheckControls',
    Label: 'Check control numbers',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a listed control number does not hold its expected value, or does not exist in the site file.',
  },
  {
    Key: 'ControlAssertions',
    Label: 'Control assertions',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckControls', Equals: true },
    Note: 'One per entry: control number, a comparison (=, <, >, <= or >=) and a value from 0 to 65535, e.g. 101=0 or 205>=30000. On and off also work with =, e.g. 12=off. Control values are always 0 to 65535: a button reads 0 or 65535.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole session: connect and every read.',
  },
];

// --- Options -----------------------------------------------------------------

export type Comparison = '=' | '<' | '>' | '<=' | '>=';

export interface ControlAssertion {
  // The entry as written, for messages.
  Label: string;
  Number: number;
  Op: Comparison;
  // 'on' / 'off' compare by state (non-zero / zero); otherwise a number.
  Expected: number | 'on' | 'off';
}

export interface HealthOptions {
  CheckPreset: boolean;
  ExpectedPreset: number;
  CheckControls: boolean;
  Assertions: ControlAssertion[];
  // Entries that could not be read as an assertion; reported, never sent.
  InvalidAssertions: string[];
}

export function ParseConfig(Target: MonitoringTargetLike): TcpConfig {
  return ParseTcpConfig(Target, DEFAULT_PORT, DEFAULT_TIMEOUT_MS);
}

const ASSERTION_RE = /^(\d+)\s*(<=|>=|=|<|>)\s*(\S+)$/;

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
    const Match = ASSERTION_RE.exec(Entry);
    const Number_ = Match ? Number(Match[1]) : NaN;
    const Op = (Match ? Match[2] : '=') as Comparison;
    const Word = Match ? (Match[3] as string).toLowerCase() : '';
    let Expected: ControlAssertion['Expected'] | null = null;
    if (Word === 'on' || Word === 'true') Expected = 'on';
    else if (Word === 'off' || Word === 'false') Expected = 'off';
    else if (/^\d+$/.test(Word) && Number(Word) <= MAX_CONTROL_VALUE) Expected = Number(Word);
    const Valid =
      Number_ >= 1 &&
      Number_ <= MAX_CONTROL_NUMBER &&
      Expected != null &&
      (typeof Expected === 'number' || Op === '=');
    if (!Valid || Expected == null) {
      Invalid.push(Entry);
      continue;
    }
    Assertions.push({ Label: Entry.replace(/\s+/g, ''), Number: Number_, Op, Expected });
  }
  return { Assertions, Invalid };
}

export function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const CheckControls = Cfg.CheckControls === true;
  const Parsed = CheckControls
    ? ParseControlAssertions(Cfg.ControlAssertions)
    : { Assertions: [], Invalid: [] };
  const Preset = Number(Cfg.ExpectedPreset);
  return {
    CheckPreset: Cfg.CheckPreset === true,
    ExpectedPreset:
      Number.isFinite(Preset) && Preset >= 1 && Preset <= MAX_PRESET ? Math.trunc(Preset) : 1,
    CheckControls,
    Assertions: Parsed.Assertions,
    InvalidAssertions: Parsed.Invalid,
  };
}
