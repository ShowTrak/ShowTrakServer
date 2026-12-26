import path from 'path';

import { Manager as AppDataManager } from '../AppData';
import { CreateLogger } from '../Logger';
import { CreateStoredFileReader } from '../Shared/stored-file';
import { Manager as UUIDManager } from '../UUID';
import { ReplaceFileSync } from '@showtrak/protocol/runtime';
import { IsObject } from '@showtrak/protocol/common';

const Logger = CreateLogger('ServerIdentity');

interface ServerIdentityRecord {
  Token: string;
  CreatedAt: number;
}

const IdentityFilePath = path.join(AppDataManager.GetStorageDirectory(), 'server-identity.json');

let cachedIdentity: ServerIdentityRecord | null = null;

// Every client this server has adopted knows it by the token in this file, and is
// told it is not theirs by a server with another. So a new one is only made when
// there is none, or when what is there is beyond use.
const ReadIdentityFile = CreateStoredFileReader(
  () => IdentityFilePath,
  (FilePath, Err) =>
    Logger.error(
      `This server's identity cannot be read, so clients cannot check that it is theirs until it can: ${FilePath}`,
      Err
    )
);

function loadIdentityFromDisk(): ServerIdentityRecord | null {
  const Text = ReadIdentityFile();
  if (Text === null) return null;
  try {
    const parsed: unknown = JSON.parse(Text);
    if (IsObject(parsed) && typeof parsed.Token === 'string' && parsed.Token.trim()) {
      return {
        Token: parsed.Token.trim(),
        CreatedAt: typeof parsed.CreatedAt === 'number' ? parsed.CreatedAt : Date.now(),
      };
    }
  } catch {
    /* intentional: not JSON, so beyond use like one without a token */
  }
  Logger.warn(
    `The stored server identity cannot be used; making a new one. It was: ${Text.slice(0, 200)}`
  );
  return null;
}

function writeIdentityToDisk(identity: ServerIdentityRecord): void {
  ReplaceFileSync(IdentityFilePath, JSON.stringify(identity, null, 2));
}

export const Manager = {
  /**
   * This server's identity, created on first use. Throws while the file it is in
   * is there but cannot be read.
   */
  GetIdentity(): ServerIdentityRecord {
    if (cachedIdentity) return cachedIdentity;

    AppDataManager.Initialize();

    const existing = loadIdentityFromDisk();
    if (existing) {
      cachedIdentity = existing;
      return cachedIdentity;
    }

    const created: ServerIdentityRecord = {
      Token: UUIDManager.Generate(),
      CreatedAt: Date.now(),
    };
    writeIdentityToDisk(created);
    cachedIdentity = created;
    return cachedIdentity;
  },

  /** The token alone, or '' while it is not known (see GetIdentity). */
  GetIdentityToken(): string {
    try {
      return Manager.GetIdentity().Token;
    } catch {
      // Said in the log where it failed.
      return '';
    }
  },
};
