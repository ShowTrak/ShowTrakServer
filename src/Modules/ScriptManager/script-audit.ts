// How script edits read in the audit log. A save is reported field by field,
// as the Script Manager labels them.
import { ColourName, Seconds } from '../Shared/audit-names';
import type { ScriptCatalogEntry, ScriptEditable } from '@showtrak/protocol';
import type { PowerActionField } from '../../common/power-action';

const CONFIRMATION_NAMES: Record<string, string> = {
  None: 'No confirmation',
  Standard: 'Confirmation',
  Critical: 'Critical warning',
};

const POWER_ACTION_NAMES: Record<PowerActionField['powerAction'], string> = {
  None: 'Leaves it on',
  Restart: 'Restarts it',
  Shutdown: 'Shuts it down',
};

const SCRIPT_PLATFORMS = ['Windows', 'macOS', 'Linux'] as const;

export function ScriptAuditView(
  Script: ScriptEditable & PowerActionField
): Record<string, string | number | boolean | null> {
  const Filter = Script.consoleFilter;
  const View: Record<string, string | number | boolean | null> = {
    ID: Script.id,
    Name: Script.name,
    Description: Script.description,
    Colour: ColourName(Script.colour),
    Icon: Script.icon,
    'Before Running': CONFIRMATION_NAMES[Script.confirmation] || Script.confirmation,
    Enabled: Script.enabled,
    'Run as Administrator': Script.elevated === true,
    'Effect on the Computer': POWER_ACTION_NAMES[Script.powerAction],
    Timeout: Seconds(Script.timeoutMs / 1000),
    'Console Filter':
      Filter && Filter.Mode && Filter.Mode !== 'none'
        ? `${Filter.Mode}: ${Filter.Pattern}${Filter.Strip ? ' (remove match)' : ''}`
        : null,
  };
  for (const Platform of SCRIPT_PLATFORMS) {
    View[`${Platform} file`] = (Script.platforms || {})[Platform] || null;
    View[`${Platform} arguments`] = (Script.arguments || {})[Platform] || null;
  }
  return View;
}

export function ScriptAuditBase(ID: string, Name: string | null | undefined) {
  return { EntityType: 'script' as const, EntityID: ID, EntityName: Name || ID };
}

// The catalog's IDs in display order, one per line.
export function ScriptOrder(Scripts: ScriptCatalogEntry[]): string {
  return Scripts.slice()
    .sort((A, B) => (A.Weight || 0) - (B.Weight || 0))
    .map((Script) => Script.ID)
    .join('\n');
}
