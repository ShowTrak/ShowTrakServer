// Where paired ShowTrak Remote devices are kept: a file of this installation
// (Storage/remote-devices.json), not the show, so opening or creating a show does
// not turn a paired phone away.
//
// They were kept in the show file up to 3.38.1-beta08. The first start without the
// file takes them over from the show that is open; the rows in the show are left
// as they are, because an older server still reads those.
//
// Tokens are only ever seen here as their SHA-256 hash.
import path from 'path';
import { ReplaceFileSync } from '@showtrak/protocol/runtime';
import { Manager as AppDataManager } from '../AppData';
import { Manager as DB } from '../DB';
import type { RemoteDeviceRow } from '../DB/rows';
import { CreateLogger } from '../Logger';
import { CreateStoredFileReader } from '../Shared/stored-file';
import { ReadRemoteDevices } from './device-rows';

const Logger = CreateLogger('RemoteDeviceManager');

const FilePath = () => path.join(AppDataManager.GetStorageDirectory(), 'remote-devices.json');
const ReadFile = CreateStoredFileReader(FilePath, (File, Err) =>
  Logger.error(`The paired ShowTrak Remote devices cannot be read: ${File}`, Err)
);

// A damaged file reads as no devices, and the next one that pairs replaces it.
function ReadStored(): RemoteDeviceRow[] {
  const Text = ReadFile();
  try {
    return Text === null ? [] : ReadRemoteDevices(JSON.parse(Text));
  } catch {
    return [];
  }
}

function Write(Rows: RemoteDeviceRow[]): void {
  ReplaceFileSync(FilePath(), JSON.stringify(Rows, null, 2));
}

let Adopting: Promise<void> | null = null;

async function AdoptFromShow(): Promise<void> {
  if (ReadFile() !== null) return;
  if (typeof DB.Ready === 'function') await DB.Ready();
  const [Err, Rows] = await DB.All<RemoteDeviceRow>('SELECT * FROM RemoteDevices');
  if (Err) throw Err instanceof Error ? Err : new Error(String(Err));
  if (ReadFile() === null) Write(Rows || []);
}

export const RemoteDeviceStore = {
  /** Every paired device. Throws while they cannot be read. */
  async Read(): Promise<RemoteDeviceRow[]> {
    Adopting ??= AdoptFromShow();
    try {
      await Adopting;
    } catch (Err) {
      Adopting = null; // tried again the next time
      throw Err;
    }
    return ReadStored();
  },

  /** Change the list. Nothing else runs between reading and writing it. */
  async Change(Next: (Rows: RemoteDeviceRow[]) => RemoteDeviceRow[]): Promise<void> {
    await RemoteDeviceStore.Read();
    Write(Next(ReadStored()));
  },
};
