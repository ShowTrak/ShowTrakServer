// The secrets of monitors and alert rules on a remote surface (the Web UI and
// ShowTrak Remote): device passwords, SNMP community strings, bot tokens and
// webhook addresses. The desktop window shows them; a remote surface only needs
// to know that one is stored.
//
// Which settings are secret is what their schema marks `Sensitive`, the same
// marks the HTTP read API goes by (../Utils/redact).
//
// A stored secret goes out as a placeholder, and a placeholder that comes back is
// turned into the secret it stands for. So a monitor or rule can be edited, saved,
// copied and put in another order without the secret being sent anywhere, also by
// a ShowTrak Remote that knows nothing of placeholders and only sends back what it
// was given. Anything else in the field is the new secret, and an empty field
// clears it.
import crypto from 'crypto';
import { IsArray, IsRecord } from '@showtrak/protocol/common';
import { Manager as AlertActions } from '../AlertActions';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import { IsSensitiveValuePresent, type SensitivityFlaggedField } from '../Utils/redact';

// Placeholders are made up at random and only known to this run of the server: one
// from before a restart is refused rather than taken for another secret.
const PlaceholderOf = new Map<string, string>();
const SecretOf = new Map<string, string>();
// Kept in step with StoredSecretField in src/UI/js/app/web-main.ts.
const PLACEHOLDER = /\[stored, not shown: [0-9a-f]{8}\]/;
const PLACEHOLDER_START = '[stored, not shown';

const UNKNOWN_PLACEHOLDER =
  'Not saved: ShowTrak Server was restarted since this was opened. Close it, open it again and repeat the change.';
const PART_OF_PLACEHOLDER =
  'Not saved: to change a stored password or address, clear the field first, then type the new one.';

function ToPlaceholder(Value: unknown): unknown {
  if (!IsSensitiveValuePresent(Value)) return Value;
  const Secret = String(Value);
  let Placeholder = PlaceholderOf.get(Secret);
  if (!Placeholder) {
    Placeholder = `[stored, not shown: ${crypto.randomBytes(4).toString('hex')}]`;
    PlaceholderOf.set(Secret, Placeholder);
    SecretOf.set(Placeholder, Secret);
  }
  return Placeholder;
}

function FromPlaceholder(Value: unknown): unknown {
  if (typeof Value !== 'string') return Value;
  const Match = PLACEHOLDER.exec(Value);
  if (!Match) {
    if (Value.includes(PLACEHOLDER_START)) throw new Error(PART_OF_PLACEHOLDER);
    return Value;
  }
  // Typed before or after it, in a field that shows only dots: what was typed is
  // the new secret.
  const Typed = Value.replace(PLACEHOLDER, '');
  if (Typed.trim()) return Typed;
  const Secret = SecretOf.get(Match[0]);
  if (Secret === undefined) throw new Error(UNKNOWN_PLACEHOLDER);
  return Secret;
}

// The settings schema of a check ({ Method, Settings }) or of an alert rule's
// action ({ Type, Settings }). Null for one this server does not know.
function SchemaOf(Entry: Record<string, unknown>): readonly SensitivityFlaggedField[] | null {
  if (typeof Entry.Method === 'string')
    return MonitoringMethods.Get(Entry.Method)?.Settings ?? null;
  if (typeof Entry.Type === 'string') return AlertActions.Get(Entry.Type)?.Settings ?? null;
  return null;
}

// Copy a monitor, a rule, a list of either or an `[Err, Result]` answer, with every
// secret setting put through `Change`.
function ChangeSecrets(Value: unknown, Change: (Secret: unknown) => unknown): unknown {
  if (IsArray(Value)) return (Value as unknown[]).map((Entry) => ChangeSecrets(Entry, Change));
  if (!IsRecord(Value)) return Value;
  const Out: Record<string, unknown> = { ...Value };
  if (IsRecord(Out.Settings)) {
    const Schema = SchemaOf(Out);
    // Without the schema there is no telling which settings are secret.
    const Settings: Record<string, unknown> = Schema ? { ...Out.Settings } : {};
    for (const Field of Schema || []) {
      if (Field.Sensitive && Field.Key in Settings) {
        Settings[Field.Key] = Change(Settings[Field.Key]);
      }
    }
    Out.Settings = Settings;
  }
  if (Out.Checks) Out.Checks = ChangeSecrets(Out.Checks, Change);
  if (Out.Actions) Out.Actions = ChangeSecrets(Out.Actions, Change);
  return Out;
}

// A secret in a check's debug panel, marked by the method that drew it (SecretHtml
// in ../MonitoringMethods/debug).
const DEBUG_SECRET = /(<span data-secret>)[^<]*(<\/span>)/g;

function MaskDebugPanel(Value: unknown): unknown {
  if (IsArray(Value)) return (Value as unknown[]).map(MaskDebugPanel);
  if (!IsRecord(Value) || typeof Value.Html !== 'string') return Value;
  return { ...Value, Html: Value.Html.replace(DEBUG_SECRET, '$1stored, not shown$2') };
}

// Every invoke channel and push that carries a monitor or an alert rule.
const SECRET_CHANNELS = new Set([
  'GetAllMonitoringTargets',
  'GetMonitoringTarget',
  'RunAllMonitoringChecksNow',
  'CreateMonitoringTarget',
  'UpdateMonitoringTarget',
  'MoveMonitoringCheck',
  'SetFullMonitoringTargetList',
  'MonitoringTargetUpdated',
  'GetAllAlertRules',
  'GetAlertRule',
  'CreateAlertRule',
  'UpdateAlertRule',
  'SetAlertRuleEnabled',
  'SetFullAlertRuleList',
]);
const DEBUG_CHANNELS = new Set(['GetMonitoringCheckDebug', 'RunMonitoringCheckNow']);

/** What a remote surface is sent on a channel, with placeholders for the secrets. */
export function MaskSecrets(Channel: string, Value: unknown): unknown {
  if (SECRET_CHANNELS.has(Channel)) return ChangeSecrets(Value, ToPlaceholder);
  if (DEBUG_CHANNELS.has(Channel)) return MaskDebugPanel(Value);
  return Value;
}

/**
 * What a remote surface sent on a channel, with the secrets back in place of their
 * placeholders. Throws, in words for the operator, for one that is not known.
 */
export function RestoreSecrets(Channel: string, Args: unknown[]): unknown[] {
  return SECRET_CHANNELS.has(Channel) ? (ChangeSecrets(Args, FromPlaceholder) as unknown[]) : Args;
}
