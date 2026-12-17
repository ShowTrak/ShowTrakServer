// Payload fields that more than one domain's validators normalize the same way.
import { fail, normalizeNonEmptyString } from './primitives';
import type { IPCValidationManager } from './index';

// The optional Nickname, Interval and GroupID of a dummy client or monitoring
// target edit, each normalized onto `out` (in that order) only when the payload
// carries it. NicknameLabel is the name a bad Nickname is reported under.
export function normalizeNicknameIntervalGroup(
  Manager: IPCValidationManager,
  value: Record<string, unknown>,
  out: Record<string, unknown>,
  NicknameLabel: string
): void {
  if (Object.prototype.hasOwnProperty.call(value, 'Nickname')) {
    out.Nickname = normalizeNonEmptyString(value.Nickname, NicknameLabel, {
      minLength: 1,
      maxLength: 64,
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, 'Interval')) {
    const Interval = Number(value.Interval);
    if (!Number.isFinite(Interval)) fail('Interval must be a number');
    out.Interval = Interval;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'GroupID')) {
    out.GroupID = Manager.GroupID(value.GroupID);
  }
}
