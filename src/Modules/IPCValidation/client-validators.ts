// Client / group / script identifier validators, and the client edit payload.
// The validators for a client's monitored conditions (USB devices,
// applications, displays, audio, network, storage, system checks) are in
// client-condition-validators.ts; registerClientValidators registers them all.
import { fail, isPlainObject, normalizeNonEmptyString } from './primitives';
import {
  MIN_OFFLINE_GRACE_SECONDS,
  MAX_OFFLINE_GRACE_SECONDS,
} from '../ClientManager/offline-grace';
import {
  registerAudioConditionValidators,
  registerDeviceConditionValidators,
  registerNetworkConditionValidators,
  registerServiceConditionValidators,
  registerStorageConditionValidators,
  registerSystemCheckValidators,
} from './client-condition-validators';
import { REMOTE_DESKTOP_MAX_SCREEN } from '../../common/remote-desktop';
import type { IPCValidationManager } from './index';

// Minimum delay (seconds) enforced before a run-on-launch script fires. The
// delay doubles as the abort-window countdown shown on the client, so it must
// stay long enough for an operator to cancel a destructive launch action.
const MIN_LAUNCH_DELAY_SECONDS = 10;

// Upper bound on how many reserved slots one request may create. Generous for
// the intended use (pre-building a rig's worth of slots) while keeping a
// malformed or hostile count from flooding the client list.
const MAX_UNASSIGNED_CLIENTS_PER_REQUEST = 64;

function registerClientIdentifierValidators(Manager: IPCValidationManager): void {
  Manager.UUID = (value: unknown, fieldName = 'UUID') => {
    return normalizeNonEmptyString(value, fieldName, { minLength: 2, maxLength: 128 });
  };

  Manager.UUIDList = (value: unknown, fieldName = 'Targets') => {
    if (!Array.isArray(value)) {
      fail(`${fieldName} must be an array`);
    }
    if (value.length === 0) {
      fail(`${fieldName} cannot be empty`);
    }

    const normalized: string[] = [];
    for (const item of value) {
      normalized.push(Manager.UUID(item, `${fieldName} item`));
    }

    return Array.from(new Set(normalized));
  };

  Manager.UnassignedClientCreatePayload = (value: unknown) => {
    if (!isPlainObject(value)) {
      fail('Unassigned client payload must be an object');
    }

    const Name = normalizeNonEmptyString(value.Name, 'Name', { minLength: 1, maxLength: 64 });

    const Count = Number(value.Count);
    if (!Number.isInteger(Count) || Count < 1) {
      fail('Count must be a positive integer');
    }
    if (Count > MAX_UNASSIGNED_CLIENTS_PER_REQUEST) {
      fail(`Count cannot exceed ${MAX_UNASSIGNED_CLIENTS_PER_REQUEST}`);
    }

    return { Name, Count };
  };

  Manager.GroupID = (value: unknown, fieldName = 'GroupID') => {
    if (value === null || value === undefined || value === 'null') return null;

    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 0) {
        fail(`${fieldName} must be a positive integer`);
      }
      return value;
    }

    if (typeof value === 'string') {
      const normalized = value.trim();
      if (!/^\d+$/.test(normalized)) {
        fail(`${fieldName} must be numeric`);
      }
      return parseInt(normalized, 10);
    }

    fail(`${fieldName} is invalid`);
  };

  Manager.GroupTitle = (value: unknown) => {
    return normalizeNonEmptyString(value, 'Group title', { minLength: 3, maxLength: 32 });
  };

  // Selection-toggle keybind: keyboard number row (Digit0-9) or numpad numbers
  // (Numpad0-9). null/empty clears the keybind.
  Manager.GroupKeyBind = (value: unknown, fieldName = 'KeyBind') => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string') fail(`${fieldName} is invalid`);
    const normalized = value.trim();
    if (!normalized) return null;
    if (!/^(Digit|Numpad)[0-9]$/.test(normalized)) {
      fail(`${fieldName} must be a keyboard or numpad number`);
    }
    return normalized;
  };

  // Columns a non-full-width group spans: 1 up to the largest column count the
  // layout setting allows (UI_GROUP_COLUMN_COUNT max).
  Manager.GroupColumnSpan = (value: unknown, fieldName = 'ColumnSpan') => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 6) {
      fail(`${fieldName} must be a whole number from 1 to 6`);
    }
    return value as number;
  };

  // Group background tint: an index into the 8-entry shared colour palette
  // (SCRIPT_COLOURS), or null to clear the tint.
  Manager.GroupColour = (value: unknown, fieldName = 'Colour') => {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 7) {
      fail(`${fieldName} must be a palette index from 0 to 7, or null`);
    }
    return value as number;
  };

  // Human-friendly OSC/API identifier. Enforces the slug charset (letters,
  // digits, `-`, `_`; no spaces) so a manually-entered slug is always route-safe.
  // Auto-generated slugs (derived from a name) are slugified server-side; this
  // guards the manual-entry path.
  Manager.Slug = (value: unknown, fieldName = 'Slug') => {
    const normalized = normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 64 });
    if (!/^[A-Za-z0-9_-]+$/.test(normalized)) {
      fail(`${fieldName} may only contain letters, numbers, - and _`);
    }
    return normalized;
  };

  Manager.ScriptID = (value: unknown) => {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail('Script ID is invalid');
      return String(value);
    }
    return normalizeNonEmptyString(value, 'Script ID', { minLength: 1, maxLength: 128 });
  };

  // Integrated client event identifier (declared by the client via the SDK).
  Manager.IntegratedEventID = (value: unknown) => {
    const normalized = normalizeNonEmptyString(value, 'Event ID', { minLength: 1, maxLength: 128 });
    if (!/^[A-Za-z0-9_.-]+$/.test(normalized)) {
      fail('Event ID contains invalid characters');
    }
    return normalized;
  };

  Manager.Boolean = (value: unknown, fieldName?: string) => {
    if (typeof value !== 'boolean') {
      fail(`${fieldName} must be a boolean`);
    }
    return value;
  };
}

function registerClientUpdateValidator(Manager: IPCValidationManager): void {
  Manager.ClientUpdatePayload = (value: unknown) => {
    if (!isPlainObject(value)) {
      fail('Client update payload must be an object');
    }

    const normalized: Record<string, unknown> = {};
    let hasAnyField = false;

    if (Object.prototype.hasOwnProperty.call(value, 'Nickname')) {
      hasAnyField = true;
      normalized.Nickname = normalizeNonEmptyString(value.Nickname, 'Nickname', {
        minLength: 1,
        maxLength: 64,
      });
    }

    if (Object.prototype.hasOwnProperty.call(value, 'GroupID')) {
      hasAnyField = true;
      normalized.GroupID = Manager.GroupID(value.GroupID);
    }

    if (Object.prototype.hasOwnProperty.call(value, 'Slug')) {
      hasAnyField = true;
      normalized.Slug = Manager.Slug(value.Slug);
    }

    // Run-on-launch script id: null/empty clears it ("None"); otherwise it must
    // be a script-folder-safe id. Existence is not checked here (the client
    // gracefully skips an unknown/removed script at launch).
    let LaunchScriptSelected = false;
    if (Object.prototype.hasOwnProperty.call(value, 'RunOnLaunchScriptID')) {
      hasAnyField = true;
      const raw = value.RunOnLaunchScriptID;
      if (raw === null || raw === undefined || raw === '') {
        normalized.RunOnLaunchScriptID = null;
      } else {
        const id = normalizeNonEmptyString(raw, 'Run-on-launch script', {
          minLength: 1,
          maxLength: 128,
        });
        if (!/^[A-Za-z0-9_-]+$/.test(id)) {
          fail('Run-on-launch script id contains invalid characters');
        }
        normalized.RunOnLaunchScriptID = id;
        LaunchScriptSelected = true;
      }
    }

    if (Object.prototype.hasOwnProperty.call(value, 'RunOnLaunchDelaySeconds')) {
      hasAnyField = true;
      const raw = value.RunOnLaunchDelaySeconds;
      if (raw === null || raw === undefined || raw === '') {
        normalized.RunOnLaunchDelaySeconds = null;
      } else {
        const num = Number(raw);
        if (!Number.isInteger(num) || num < 0) {
          fail('Run-on-launch delay must be a non-negative integer');
        }
        // Enforce the abort-window minimum only when a script is actually set.
        if (LaunchScriptSelected && num < MIN_LAUNCH_DELAY_SECONDS) {
          fail(`Run-on-launch delay must be at least ${MIN_LAUNCH_DELAY_SECONDS} seconds`);
        }
        normalized.RunOnLaunchDelaySeconds = num;
      }
    }

    // Disconnect grace period: null/empty inherits the server-wide setting.
    if (Object.prototype.hasOwnProperty.call(value, 'OfflineGraceSeconds')) {
      hasAnyField = true;
      const raw = value.OfflineGraceSeconds;
      if (raw === null || raw === undefined || raw === '') {
        normalized.OfflineGraceSeconds = null;
      } else {
        const num = Number(raw);
        if (
          !Number.isInteger(num) ||
          num < MIN_OFFLINE_GRACE_SECONDS ||
          num > MAX_OFFLINE_GRACE_SECONDS
        ) {
          fail(
            `Offline grace period must be a whole number of seconds from ${MIN_OFFLINE_GRACE_SECONDS} to ${MAX_OFFLINE_GRACE_SECONDS}`
          );
        }
        normalized.OfflineGraceSeconds = num;
      }
    }

    // Which screen Multiview shows and Remote Desktop opens: null/empty is the primary
    // one. It need not be connected at the moment.
    for (const Field of ['MultiviewScreen', 'RemoteDesktopScreen']) {
      if (!Object.prototype.hasOwnProperty.call(value, Field)) continue;
      hasAnyField = true;
      const raw = value[Field];
      const num = raw === null || raw === undefined || raw === '' ? null : Number(raw);
      if (num !== null && (!Number.isInteger(num) || num < 1 || num > REMOTE_DESKTOP_MAX_SCREEN)) {
        fail(`${Field} must be a whole number from 1 to ${REMOTE_DESKTOP_MAX_SCREEN}`);
      }
      normalized[Field] = num;
    }

    // Show variable overrides: VariableID -> value, null to go back to
    // inheriting the default. Only the shape is checked here; VariableManager
    // owns value sanitization and silently skips IDs it does not recognise, so
    // an editor left open while a variable was deleted elsewhere still saves.
    if (Object.prototype.hasOwnProperty.call(value, 'Variables')) {
      hasAnyField = true;
      normalized.Variables = Manager.ClientVariableMap(value.Variables);
    }

    if (!hasAnyField) {
      fail('Client update payload does not include supported fields');
    }

    return normalized;
  };
}

export = function registerClientValidators(Manager: IPCValidationManager): void {
  registerClientIdentifierValidators(Manager);
  registerDeviceConditionValidators(Manager);
  registerAudioConditionValidators(Manager);
  registerNetworkConditionValidators(Manager);
  registerStorageConditionValidators(Manager);
  registerServiceConditionValidators(Manager);
  registerSystemCheckValidators(Manager);
  registerClientUpdateValidator(Manager);
};
