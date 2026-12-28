// The passcode of the Web UI, which ShowTrak Remote also asks for when it pairs:
// what the setting accepts, for the server and for the field in Preferences.
// Compiled into both programs: no Node and no DOM here.

const MIN_DIGITS = 4;
const MAX_DIGITS = 12;

export const PASSCODE_RULE = `Must be ${MIN_DIGITS} to ${MAX_DIGITS} digits (0-9).`;

/** The digits of what was entered, and whether they can be the passcode (or none). */
export function ReadPasscode(Input: unknown): { Passcode: string; Valid: boolean } {
  const Passcode = String(Input == null ? '' : Input)
    .replace(/\D/g, '')
    .slice(0, MAX_DIGITS);
  return { Passcode, Valid: Passcode === '' || Passcode.length >= MIN_DIGITS };
}
