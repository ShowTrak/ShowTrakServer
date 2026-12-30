// Starting and stopping an application on a client: what both processes need to
// agree on. The server decides whether a request may be sent; the renderer asks
// the same question to say, before anybody presses anything, why it would not
// be. Compiled into both programs: no Node and no DOM here.

import {
  DescribeElevationBlock,
  GetElevationBlockReason,
  type ElevationSubject,
} from './elevation';

/** Why an application on this client cannot be started or stopped, or null when it can. */
export function GetApplicationControlBlock(
  Client: ElevationSubject,
  Application: { Administrator?: boolean }
): string | null {
  if (!Application.Administrator) return null;
  const Reason = GetElevationBlockReason(Client);
  return Reason ? DescribeElevationBlock(Reason, 'application') : null;
}
