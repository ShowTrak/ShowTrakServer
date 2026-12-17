// FOG IPC validators. Normalizes the identifiers used by the FOG Manager handlers
// (Fog:*).
//
// These validate shape only. Whether a task type is actually permitted, and whether
// the client is linked to a host, is re-checked inside FogManager.ScheduleTask; the
// renderer is never the authority on what may be scheduled.
import { fail, normalizeNumericID } from './primitives';
import type { IPCValidationManager } from './index';

// A row ID that must be positive: normalizeNumericID, which reads a string of
// zeros as 0, plus refusing that 0.
function toPositiveInt(value: unknown, fieldName: string): number {
  const Parsed = normalizeNumericID(value, fieldName);
  if (Parsed <= 0) fail(`${fieldName} must be a positive integer`);
  return Parsed;
}

export = function registerFogValidators(Manager: IPCValidationManager): void {
  Manager.FogHostID = (value: unknown, fieldName = 'FogHostID') => toPositiveInt(value, fieldName);

  // Null/0/empty means "unlink", which is a legitimate value here rather than an
  // error, hence a separate validator from FogHostID.
  Manager.FogHostIDOrNull = (value: unknown, fieldName = 'FogHostID') => {
    if (value == null || value === '' || value === 0 || value === '0') return null;
    return toPositiveInt(value, fieldName);
  };

  Manager.FogTaskTypeID = (value: unknown, fieldName = 'TaskTypeID') =>
    toPositiveInt(value, fieldName);

  Manager.FogTaskRecordID = (value: unknown, fieldName = 'FogTaskRecordID') =>
    toPositiveInt(value, fieldName);

  // Only Single Snapin (type 13) supplies this; everything else omits it.
  Manager.FogSnapinID = (value: unknown, fieldName = 'SnapinID') => {
    if (value == null || value === '') return null;
    return toPositiveInt(value, fieldName);
  };
};
