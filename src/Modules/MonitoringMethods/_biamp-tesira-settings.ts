// The Biamp Tesira check's settings: the editor's schema and how a check's
// settings are read into the session's credentials and the health options,
// with the guards that keep a setting from putting a second command on the line.
import type { MonitoringSettingField, MonitoringTargetLike } from './types';
import { ParseTcpConfig, type TcpConfig } from './_dsp-console-shared';

export const DEFAULT_PORT = 23;
export const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_USERNAME = 'default';

export const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Telnet port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'Tesira’s TTP server listens for Telnet on port 23. Telnet must be enabled in the device’s network settings.',
  },
  {
    Key: 'Username',
    Label: 'Username',
    Type: 'string',
    Default: DEFAULT_USERNAME,
    Note: 'Only sent when the device asks for a login. An unprotected system uses default. On a protected system an observer is enough for the check; the actions need a controller or higher.',
  },
  {
    Key: 'Password',
    Label: 'Password',
    Type: 'string',
    Default: 'default',
    Sensitive: true,
    Note: 'The password of the user above. Only sent when the device asks for one.',
  },
  {
    Key: 'CheckFaults',
    Label: 'Check active faults',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded while the device’s active fault list is not empty, quoting each fault. Faults on expanders that use this device as their proxy are included.',
  },
  {
    Key: 'FaultSeverity',
    Label: 'Faults that count',
    Type: 'select',
    Default: 'any',
    Options: [
      { value: 'any', label: 'Major and minor faults' },
      { value: 'major', label: 'Major faults only' },
    ],
    VisibleWhen: { Key: 'CheckFaults', Equals: true },
    Note: 'Minor faults include warnings such as a fan or temperature warning. Pick major faults only to ignore them.',
  },
  {
    Key: 'CheckPorts',
    Label: 'Check network port links',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a listed network port has no link.',
  },
  {
    Key: 'RequiredPorts',
    Label: 'Ports that must have link',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckPorts', Equals: true },
    Note: 'Port names as the device reports them, e.g. control, P1 or P2. Matched without regard to case.',
  },
  {
    Key: 'CheckAttributes',
    Label: 'Check block attributes',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a listed block attribute does not hold its expected value.',
  },
  {
    Key: 'AttributeAssertions',
    Label: 'Attribute assertions',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckAttributes', Equals: true },
    Note: 'One per entry: instance tag, attribute and any indexes, then =expected value. For example Level1 mute 1=false or Level1 level 1=-10. Instance tags are case sensitive. Numbers compare numerically and true/false match on/off.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole session: connect, Telnet negotiation, login and every read.',
  },
];

// --- Options -----------------------------------------------------------------

export interface AttributeAssertion {
  // The entry as written, for messages.
  Label: string;
  InstanceTag: string;
  Attribute: string;
  Indexes: string[];
  Expected: string;
}

export interface TesiraConfig extends TcpConfig {
  Username: string;
  Password: string;
}

export interface HealthOptions {
  CheckFaults: boolean;
  MajorOnly: boolean;
  CheckPorts: boolean;
  RequiredPorts: string[];
  CheckAttributes: boolean;
  Assertions: AttributeAssertion[];
  // Entries that could not be read as an assertion; reported, never sent.
  InvalidAssertions: string[];
}

export function ParseConfig(Target: MonitoringTargetLike): TesiraConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Username = Cfg.Username == null ? '' : String(Cfg.Username).trim();
  return {
    ...ParseTcpConfig(Target, DEFAULT_PORT, DEFAULT_TIMEOUT_MS),
    Username: Username || DEFAULT_USERNAME,
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
  };
}

// Split a command line into words. A "double-quoted" word may hold spaces (TTP
// quotes values that way; quoting an instance tag that contains spaces is the
// same rule applied to the first word, which Biamp does not spell out).
function SplitWords(Text: string): string[] | null {
  const Words: string[] = [];
  const Re = /"([^"]*)"|(\S+)/g;
  let Match: RegExpExecArray | null;
  while ((Match = Re.exec(Text))) {
    const Word = Match[1] ?? Match[2] ?? '';
    if (Match[2] != null && Match[2].includes('"')) return null; // stray quote
    Words.push(Word);
  }
  return Words;
}

// Any control character (CR/LF above all) in an entry could smuggle a second
// command onto the line, so such entries are refused outright.
export function HasControlChar(Text: string): boolean {
  for (let I = 0; I < Text.length; I++) {
    const Code = Text.charCodeAt(I);
    if (Code < 0x20 || Code === 0x7f) return true;
  }
  return false;
}

// The username and password are typed at the login prompt as a line each, so a
// line break in either would put a second line (a command) on the session.
export function CheckCredentials(Config: TesiraConfig): string | null {
  return HasControlChar(Config.Username) || HasControlChar(Config.Password)
    ? 'The username or password contains a line break or other control character.'
    : null;
}

// `InstanceTag attribute [index ...]=Expected`. The FIRST `=` separates them.
export function ParseAttributeAssertions(Input: unknown): {
  Assertions: AttributeAssertion[];
  Invalid: string[];
} {
  const Assertions: AttributeAssertion[] = [];
  const Invalid: string[] = [];
  const List = Array.isArray(Input) ? Input : [];
  for (const Raw of List) {
    const Entry = String(Raw == null ? '' : Raw).trim();
    if (!Entry) continue;
    const Eq = Entry.indexOf('=');
    if (Eq <= 0 || HasControlChar(Entry)) {
      Invalid.push(Entry);
      continue;
    }
    const Words = SplitWords(Entry.slice(0, Eq).trim());
    if (!Words || Words.length < 2 || Words.some((W) => !W)) {
      Invalid.push(Entry);
      continue;
    }
    Assertions.push({
      Label: Entry.slice(0, Eq).trim(),
      InstanceTag: Words[0] as string,
      Attribute: Words[1] as string,
      Indexes: Words.slice(2),
      Expected: Entry.slice(Eq + 1).trim(),
    });
  }
  return { Assertions, Invalid };
}

export function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const CheckPorts = Cfg.CheckPorts === true;
  const CheckAttributes = Cfg.CheckAttributes === true;
  const Parsed = CheckAttributes
    ? ParseAttributeAssertions(Cfg.AttributeAssertions)
    : { Assertions: [], Invalid: [] };
  const Ports = CheckPorts && Array.isArray(Cfg.RequiredPorts) ? Cfg.RequiredPorts : [];
  return {
    // Default ON: absent means enabled, so only an explicit false turns it off.
    CheckFaults: Cfg.CheckFaults !== false,
    MajorOnly: Cfg.FaultSeverity === 'major',
    CheckPorts,
    RequiredPorts: Array.from(
      new Set(Ports.map((P) => String(P == null ? '' : P).trim()).filter(Boolean))
    ),
    CheckAttributes,
    Assertions: Parsed.Assertions,
    InvalidAssertions: Parsed.Invalid,
  };
}

// Build the read for one assertion. Words with spaces are double-quoted.
export function AttributeCommand(Assertion: AttributeAssertion): string {
  const Quote = (Word: string) => (/\s/.test(Word) ? `"${Word}"` : Word);
  return [Quote(Assertion.InstanceTag), 'get', Quote(Assertion.Attribute)]
    .concat(Assertion.Indexes.map(Quote))
    .join(' ');
}
