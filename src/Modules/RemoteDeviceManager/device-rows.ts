// What a stored list of paired ShowTrak Remote devices holds, read from the file
// of this installation (./device-store) or from an identity file.
import { IsArray, IsRecord } from '@showtrak/protocol/common';
import type { RemoteDeviceRow } from '../DB/rows';

/** The devices in a list, without anything that is not one. */
export function ReadRemoteDevices(List: unknown): RemoteDeviceRow[] {
  if (!IsArray(List)) return [];
  return (List as unknown[]).flatMap((Row) => {
    if (!IsRecord(Row)) return [];
    const { DeviceID, TokenHash, DeviceName, Platform, PairedAt, LastSeenAt } = Row;
    if (typeof DeviceID !== 'string' || typeof TokenHash !== 'string') return [];
    return [
      {
        DeviceID,
        TokenHash,
        DeviceName: typeof DeviceName === 'string' ? DeviceName : null,
        Platform: typeof Platform === 'string' ? Platform : null,
        PairedAt: Number(PairedAt) || 0,
        LastSeenAt: Number(LastSeenAt) || null,
      },
    ];
  });
}
