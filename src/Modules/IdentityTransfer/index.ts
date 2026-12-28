// Moving a server's identity to another machine.
//
// Export: what this installation is to its clients (see ./format) is written
// to one file.
//
// Import: the identity in such a file replaces this installation's own. That
// cannot be done under a running server: the token, the certificate and the
// mDNS record were all read when it started, and clients are connected on
// them. So an import is only set aside here (Storage/server-identity-import.json)
// and takes effect the next time the app starts, before anything has read the
// old one. What it replaces is kept (Storage/identity-backups), so an import
// made by mistake can be put back by hand.
//
// The Client Encryption setting, the SDK API key and the SDK API switch travel
// with the identity and are put in place at the same moment, straight into the
// install settings file: the settings have not been loaded yet when an import
// is applied. So do the paired ShowTrak Remote devices, in their own file.
import path from 'path';
import fs from 'fs';

import { Manager as AppDataManager } from '../AppData';
import { Manager as ServerIdentityManager } from '../ServerIdentity';
import { Manager as SecureTransport } from '../SecureTransport';
import { CertificateFingerprint } from '../SecureTransport/certificate';
import { CreateLogger } from '../Logger';
import { CreateStoredFileReader } from '../Shared/stored-file';
import { ReplaceFileSync } from '@showtrak/protocol/runtime';
import { IsObject } from '@showtrak/protocol/common';
import type { RemoteDeviceRow } from '../DB/rows';
import { ReadRemoteDevices } from '../RemoteDeviceManager/device-rows';
import {
  ValidatePayload,
  type ClientEncryptionValue,
  type IdentityPayload,
  type SdkSettings,
} from './format';

const Logger = CreateLogger('IdentityTransfer');

const PENDING_FILE = 'server-identity-import.json';
const BACKUP_FOLDER = 'identity-backups';
// The files an identity is, as the modules that own them read them.
const IDENTITY_FILE = 'server-identity.json';
const TLS_FILE = 'server-tls.json';
const CLIENT_KEYS_FILE = 'client-keys.json';
// Where install-level settings are kept (see SettingsManager/install-settings).
const INSTALL_SETTINGS_FILE = 'install-settings.json';
const REMOTE_DEVICES_FILE = 'remote-devices.json';
const CLIENT_ENCRYPTION_SETTING = 'CLIENT_ENCRYPTION';
const SDK_KEY_SETTING = 'SDK_API_KEY';
const SDK_ENABLED_SETTING = 'SDK_API_ENABLED';

// Every file an import replaces or changes.
const REPLACED_FILES = [
  TLS_FILE,
  IDENTITY_FILE,
  CLIENT_KEYS_FILE,
  INSTALL_SETTINGS_FILE,
  REMOTE_DEVICES_FILE,
];

// The Client Encryption setting as stored, or null when it never was (the
// server is then on the default).
function StoredClientEncryption(): string | null {
  try {
    const Parsed: unknown = JSON.parse(fs.readFileSync(InStorage(INSTALL_SETTINGS_FILE), 'utf8'));
    const Value = IsObject(Parsed) ? Parsed[CLIENT_ENCRYPTION_SETTING] : null;
    return typeof Value === 'string' ? Value : null;
  } catch {
    return null;
  }
}

// The paired ShowTrak Remote devices as stored, or null when they are not (yet).
function StoredRemoteDevices(): RemoteDeviceRow[] | null {
  try {
    return ReadRemoteDevices(JSON.parse(fs.readFileSync(InStorage(REMOTE_DEVICES_FILE), 'utf8')));
  } catch {
    return null;
  }
}

const ReadInstallSettings = CreateStoredFileReader(
  () => InStorage(INSTALL_SETTINGS_FILE),
  () => {}
);

// The install settings an identity brings with it. One it does not have is not
// among them, and this installation's own then stays.
function ImportedSettings({ ClientEncryption, Sdk }: IdentityPayload): Record<string, unknown> {
  return {
    ...(ClientEncryption ? { [CLIENT_ENCRYPTION_SETTING]: ClientEncryption } : {}),
    ...(Sdk ? { [SDK_ENABLED_SETTING]: Sdk.Enabled } : {}),
    ...(Sdk && Sdk.ApiKey.trim() ? { [SDK_KEY_SETTING]: Sdk.ApiKey } : {}),
  };
}

// Every other install setting is left as it is. Throws when they cannot be read
// just now; a damaged file is treated as the settings store treats it, as empty.
function WriteInstallSettings(Values: Record<string, unknown>): void {
  if (Object.keys(Values).length === 0) return;
  const Text = ReadInstallSettings();
  let All: Record<string, unknown> = {};
  try {
    const Parsed: unknown = Text === null ? null : JSON.parse(Text);
    if (IsObject(Parsed) && !Array.isArray(Parsed)) All = Parsed;
  } catch {
    /* intentional: damaged, so there is nothing to keep */
  }
  ReplaceFileSync(InStorage(INSTALL_SETTINGS_FILE), JSON.stringify({ ...All, ...Values }, null, 2));
}

function InStorage(Name: string): string {
  return path.join(AppDataManager.GetStorageDirectory(), Name);
}

// Private to this user, as the key file is (see SecureTransport).
function WritePrivateFile(FilePath: string, Text: string): void {
  ReplaceFileSync(FilePath, Text);
  try {
    fs.chmodSync(FilePath, 0o600);
  } catch {
    /* intentional: best-effort (not meaningful on Windows) */
  }
}

function Stamp(Now: Date): string {
  return Now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

// Copies what is about to be replaced into a folder of its own. Returns the
// folder, or null when there was nothing to keep.
function BackUpCurrent(Now: Date): string | null {
  const Present = REPLACED_FILES.filter((Name) => fs.existsSync(InStorage(Name)));
  if (Present.length === 0) return null;
  let Folder = path.join(InStorage(BACKUP_FOLDER), Stamp(Now));
  for (let Attempt = 2; fs.existsSync(Folder); Attempt += 1) {
    Folder = path.join(InStorage(BACKUP_FOLDER), `${Stamp(Now)}-${Attempt}`);
  }
  fs.mkdirSync(Folder, { recursive: true, mode: 0o700 });
  for (const Name of Present) {
    const Copy = path.join(Folder, Name);
    fs.copyFileSync(InStorage(Name), Copy);
    try {
      fs.chmodSync(Copy, 0o600);
    } catch {
      /* intentional: best-effort (not meaningful on Windows) */
    }
  }
  return Folder;
}

// Undo a replacement that stopped part way: what was kept goes back, and a file
// there was none of goes. Each on its own, so that one that will not does not
// stop the rest.
function PutBack(Folder: string | null): void {
  for (const Name of REPLACED_FILES) {
    const Kept = Folder ? path.join(Folder, Name) : null;
    try {
      if (Kept && fs.existsSync(Kept)) {
        const Text = fs.readFileSync(Kept, 'utf8');
        if (fs.existsSync(InStorage(Name)) && fs.readFileSync(InStorage(Name), 'utf8') === Text) {
          continue;
        }
        if (Name === IDENTITY_FILE || Name === INSTALL_SETTINGS_FILE) {
          ReplaceFileSync(InStorage(Name), Text);
        } else {
          WritePrivateFile(InStorage(Name), Text);
        }
      } else {
        fs.rmSync(InStorage(Name), { force: true });
      }
    } catch (Err) {
      Logger.error(`Could not put back ${Name} after an import that failed:`, Err);
    }
  }
}

export interface AppliedImport {
  Fingerprint: string;
  /** Where the identity it replaced was kept, or null when there was none. */
  BackupDirectory: string | null;
  /** The Client Encryption setting that came with it and is now in force, or null. */
  ClientEncryption: ClientEncryptionValue | null;
}

export const Manager = {
  /**
   * This installation's identity as it stands, created first if it has none.
   * `ClientEncryption` and `Sdk` are the settings in force, which the caller
   * reads from the running settings.
   */
  ReadCurrent(
    ClientEncryption: ClientEncryptionValue | null = null,
    Sdk: SdkSettings | null = null
  ): IdentityPayload {
    const Identity = ServerIdentityManager.GetIdentity();
    const Tls = SecureTransport.GetIdentity();
    return {
      Identity: { Token: Identity.Token, CreatedAt: Identity.CreatedAt },
      Tls: {
        Certificate: Tls.Certificate,
        PrivateKey: Tls.PrivateKey,
        CreatedAt: Tls.CreatedAt,
      },
      ClientKeys: SecureTransport.ListClientKeys(),
      ClientEncryption,
      Sdk,
      RemoteDevices: StoredRemoteDevices(),
    };
  },

  /** Set an identity aside, to become this installation's at the next start. */
  StageImport(Payload: IdentityPayload): void {
    WritePrivateFile(InStorage(PENDING_FILE), JSON.stringify(ValidatePayload(Payload), null, 2));
    Logger.log(
      `An imported server identity is waiting for a restart (SHA-256 ${CertificateFingerprint(Payload.Tls.Certificate)})`
    );
  },

  /** The fingerprint of an import that is waiting for a restart, or null. */
  PendingImportFingerprint(): string | null {
    try {
      const Parsed: unknown = JSON.parse(fs.readFileSync(InStorage(PENDING_FILE), 'utf8'));
      return CertificateFingerprint(ValidatePayload(Parsed).Tls.Certificate);
    } catch {
      return null;
    }
  },

  /** The Client Encryption setting an import that is waiting would bring, or null. */
  PendingImportClientEncryption(): ClientEncryptionValue | null {
    try {
      const Parsed: unknown = JSON.parse(fs.readFileSync(InStorage(PENDING_FILE), 'utf8'));
      return ValidatePayload(Parsed).ClientEncryption;
    } catch {
      return null;
    }
  },

  /** Drop an import that has not taken effect yet. */
  DiscardPendingImport(): boolean {
    const Existed = fs.existsSync(InStorage(PENDING_FILE));
    fs.rmSync(InStorage(PENDING_FILE), { force: true });
    return Existed;
  },

  /**
   * Make an import that was set aside this installation's identity. Called
   * once, as the app starts, before anything has read the identity. Returns
   * what was done, or null when nothing was waiting (or it could not be used).
   */
  ApplyPendingImport(Now: Date = new Date()): AppliedImport | null {
    const PendingPath = InStorage(PENDING_FILE);
    let Text: string;
    try {
      Text = fs.readFileSync(PendingPath, 'utf8');
    } catch {
      return null;
    }
    let Payload: IdentityPayload;
    try {
      Payload = ValidatePayload(JSON.parse(Text));
    } catch {
      // Whole when it was set aside, so damaged since. The identity in use is
      // left alone, and so is the next start.
      Logger.error('The imported server identity could not be read and was discarded');
      fs.rmSync(PendingPath, { force: true });
      return null;
    }
    let BackupDirectory: string | null = null;
    let Replacing = false;
    try {
      BackupDirectory = BackUpCurrent(Now);
      Replacing = true;
      // The pending file goes last: a start that is cut short part way does
      // the whole thing again, rather than leaving a certificate of one
      // server beside the token of another.
      WritePrivateFile(
        InStorage(TLS_FILE),
        JSON.stringify(
          {
            Certificate: Payload.Tls.Certificate,
            PrivateKey: Payload.Tls.PrivateKey,
            CreatedAt: Payload.Tls.CreatedAt,
          },
          null,
          2
        )
      );
      ReplaceFileSync(InStorage(IDENTITY_FILE), JSON.stringify(Payload.Identity, null, 2));
      WritePrivateFile(InStorage(CLIENT_KEYS_FILE), JSON.stringify(Payload.ClientKeys, null, 2));
      if (Payload.RemoteDevices) {
        WritePrivateFile(
          InStorage(REMOTE_DEVICES_FILE),
          JSON.stringify(Payload.RemoteDevices, null, 2)
        );
      }
      const Previous = StoredClientEncryption();
      WriteInstallSettings(ImportedSettings(Payload));
      fs.rmSync(PendingPath, { force: true });
      const Fingerprint = CertificateFingerprint(Payload.Tls.Certificate);
      Logger.log(
        `Imported server identity is now in use (SHA-256 ${Fingerprint})${
          BackupDirectory ? `; the previous one was kept in ${BackupDirectory}` : ''
        }`
      );
      if (Payload.ClientEncryption) {
        Logger.log(
          `Client Encryption is ${Payload.ClientEncryption}, as on the server the identity came from` +
            (Previous && Previous !== Payload.ClientEncryption ? ` (was ${Previous})` : '')
        );
      }
      if (Payload.Sdk) {
        Logger.log('The SDK API key and switch are those of the server the identity came from');
      }
      return { Fingerprint, BackupDirectory, ClientEncryption: Payload.ClientEncryption };
    } catch (Err) {
      Logger.error('The imported server identity could not be put in place:', Err);
      // This run goes on with whatever is there. The certificate of one server
      // beside the token of another would turn every client of both away.
      if (Replacing) PutBack(BackupDirectory);
      return null;
    }
  },
};
