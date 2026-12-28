// Guessing the workspace passcode, which the Web UI and pairing ShowTrak Remote
// both ask for: one count of wrong tries for every address and both of them
// together, so that more addresses do not buy more guesses at a four-digit code.
//
// Only somebody typing the passcode is ever held up, and only for a minute. A
// signed-in browser, a paired device, a scanned pairing code, an API key and the
// desktop window do not come past here.
import { CreateLogger } from '../Logger';
import { RecordAction } from '../AuditLog/edits';
import { Line, Value } from '../AuditLog/message';
import { RunWithAuditSource } from '../AuditLog/source';
import { NormaliseAddress } from '../SecureTransport/certificate-refusals';

const Logger = CreateLogger('Passcode');

const MAX_WRONG_PASSCODES = 10; // wrong codes within the window before the lockout
const WINDOW_MS = 5 * 60 * 1000;
const PASSCODE_LOCKOUT_MS = 60 * 1000;

// The wrong codes of the current window with the addresses they came from. A code
// counts once: after the passcode is changed, every browser that remembers the old
// one tries it again by itself, and that is not guessing.
const Wrong = new Map<string, Set<string>>();
let WindowStart = 0;
let LockedUntil = 0;

/** How long until the passcode can be tried again (0: now). */
function PasscodeRetryAfterMs(Now: number): number {
  return Math.max(0, LockedUntil - Now);
}

/** Count a wrong passcode and say so in the log and the audit log. */
function RecordWrongPasscode(
  Surface: string,
  Address: string,
  Passcode: string,
  Now: number
): void {
  const IP = NormaliseAddress(Address);
  if (Now - WindowStart > WINDOW_MS) {
    Wrong.clear();
    WindowStart = Now;
  }
  const From = Wrong.get(Passcode) || new Set<string>();
  if (From.has(IP)) return;
  From.add(IP);
  Wrong.set(Passcode, From);
  const Locked = Wrong.size >= MAX_WRONG_PASSCODES;
  Logger.warn(`Wrong passcode on ${Surface}`, { ip: IP });
  if (Locked) {
    Logger.warn('Too many wrong passcodes: none is accepted for a minute');
    LockedUntil = Now + PASSCODE_LOCKOUT_MS;
    Wrong.clear();
    WindowStart = Now;
  }
  RunWithAuditSource(`${Surface} (${IP})`, () =>
    RecordAction({
      EntityType: 'system',
      Severity: 'warning',
      Summary: Line('Wrong passcode from ', Value(IP)),
      ...(Locked
        ? { Details: [`${MAX_WRONG_PASSCODES} wrong passcodes: none is accepted for a minute.`] }
        : {}),
    })
  );
}

/** Forget the wrong tries: the passcode or the protection may have changed. */
function ForgetWrongPasscodes(): void {
  Wrong.clear();
  LockedUntil = 0;
}

export {
  ForgetWrongPasscodes,
  MAX_WRONG_PASSCODES,
  PASSCODE_LOCKOUT_MS,
  PasscodeRetryAfterMs,
  RecordWrongPasscode,
};
