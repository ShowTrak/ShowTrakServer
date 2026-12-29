// What a client is asked for (./index): which of its monitors, and the asking itself.
import type { RemoteDesktopDisplay, Result } from '@showtrak/protocol';
import type { Client } from '../ClientManager/client';
import { Fail, Ok } from '../Utils';

/** The monitor asked for, or the primary one. */
export function ResolveDisplay(
  Client: Client,
  ScreenNumber: number | null
): Result<RemoteDesktopDisplay> {
  const Connected = (Array.isArray(Client.DisplayList) ? Client.DisplayList : [])
    .filter((Display) => !Display.Missing && typeof Display.ScreenNumber === 'number')
    .map((Display) => ({
      ScreenNumber: Display.ScreenNumber as number,
      SessionID: typeof Display.SessionID === 'string' ? Display.SessionID : null,
      Primary: Display.Primary === true,
    }));
  // A client that has not reported its monitors (yet) still has one.
  if (!Connected.length) return Ok({ ScreenNumber: ScreenNumber ?? 1, SessionID: null });
  const Found =
    ScreenNumber === null
      ? Connected.find((Display) => Display.Primary) || Connected[0]
      : Connected.find((Display) => Display.ScreenNumber === ScreenNumber);
  if (!Found) return Fail(`Screen ${ScreenNumber} is not connected to this client.`);
  return Ok({ ScreenNumber: Found.ScreenNumber, SessionID: Found.SessionID });
}

/** Ask a client something with an answer. Resolves to `Late` when none came in time. */
export function AskClient<T>(
  Send: (Callback: (Err: Error | null, Reply: T) => void) => unknown,
  Late: T
) {
  return new Promise<T>((Resolve) => {
    try {
      Send((Err, Reply) => Resolve(Err ? Late : Reply));
    } catch {
      Resolve(Late);
    }
  });
}
