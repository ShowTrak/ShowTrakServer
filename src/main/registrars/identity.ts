// IPC registrar: moving this server's identity to another machine (File menu >
// Export / Import Server Identity). See ../../Modules/IdentityTransfer.
//
// Desktop only: none of these channels is on the Web UI's allowlist. The file
// holds the server's private key.
//
// A file reaches Import in one of two ways: chosen in the picker
// (ServerIdentity:PickImport), or opened from the operating system
// (ServerIdentity:TakeRequested, see ../file-associations). Either way it is
// read and held here, and what it says about itself goes to the renderer to
// show before anything is imported.

import os from 'os';
import fs from 'fs';
import path from 'path';

import { CreateLogger } from '../../Modules/Logger';
import { RPC } from '../rpc';
import { handleRestart } from '../shutdown-coordinator';
import { Config } from '../../Modules/Config';
import { Manager as FileSelectorManager } from '../../Modules/FileSelectorManager';
import { Manager as SecureTransport } from '../../Modules/SecureTransport';
import { Manager as IdentityTransfer } from '../../Modules/IdentityTransfer';
import { IdentityFiles } from '../file-associations';
import { Manager as SettingsManager } from '../../Modules/SettingsManager';
import { GetClientEncryptionMode } from '../../Modules/SecureTransport/policy';
import {
  CLIENT_ENCRYPTION_VALUES,
  type ClientEncryptionValue,
  FILE_EXTENSION,
  IdentityFileError,
  MAX_FILE_BYTES,
  ReadIdentityFile,
  WriteIdentityFile,
  type IdentityPayload,
  type SdkSettings,
} from '../../Modules/IdentityTransfer/format';
import { RecordEdit } from '../../Modules/AuditLog/edits';
import { Line, Value } from '../../Modules/AuditLog/message';
import { AuditStep } from '../../Modules/Shared/audit-names';
import type {
  ServerIdentityExportResult,
  ServerIdentityFileInfo,
  ServerIdentityImportResult,
  ServerIdentityState,
} from '@showtrak/protocol';

const Logger = CreateLogger('Main');

const CANCELLED = 'Cancelled By User';

// The file chosen for import, read and checked, held until the operator has
// seen what it is and said to import it.
let Picked: { FilePath: string; Payload: IdentityPayload } | null = null;

// The Client Encryption setting in force, as the setting itself spells it.
async function CurrentClientEncryption(): Promise<ClientEncryptionValue> {
  const Mode = await GetClientEncryptionMode();
  return CLIENT_ENCRYPTION_VALUES.find((Known) => Known.toLowerCase() === Mode) || 'Preferred';
}

// The SDK API key and switch in force. Throws when they cannot be read: a file
// without them would leave a replacement server refusing every integration.
async function CurrentSdkSettings(): Promise<SdkSettings> {
  const Enabled = await SettingsManager.GetValue('SDK_API_ENABLED');
  return {
    ApiKey: String((await SettingsManager.GetValue('SDK_API_KEY')) || ''),
    Enabled: Enabled == null ? true : !!Enabled,
  };
}

// What an import does to the SDK API here, for the audit log. Never the key.
function SdkChanges(Imported: SdkSettings | null, Was: SdkSettings | null): string[] {
  if (!Imported || !Was) return [];
  const Changes: string[] = [];
  if (Imported.ApiKey.trim() && Imported.ApiKey.trim() !== Was.ApiKey.trim()) {
    Changes.push('SDK API Key changes: integrations on the old one are refused');
  }
  if (Imported.Enabled !== Was.Enabled) {
    const Name = (On: boolean) => (On ? 'On' : 'Off');
    Changes.push(`SDK Control API changes from ${Name(Was.Enabled)} to ${Name(Imported.Enabled)}`);
  }
  return Changes;
}

// Read a file as an identity and hold it. What it says about itself, or why
// it cannot be used.
async function Choose(FilePath: string): Promise<[string | null, ServerIdentityFileInfo | null]> {
  Picked = null;
  try {
    if (fs.statSync(FilePath).size > MAX_FILE_BYTES) {
      return [new IdentityFileError('not-identity-file').message, null];
    }
    const { Header, Payload } = ReadIdentityFile(fs.readFileSync(FilePath, 'utf8'));
    Picked = { FilePath, Payload };
    return [
      null,
      {
        FileName: path.basename(FilePath),
        ExportedAt: Header.ExportedAt,
        ExportedFrom: Header.ExportedFrom,
        ServerVersion: Header.ServerVersion,
        Fingerprint: Header.Fingerprint,
        ClientKeyCount: Header.ClientKeyCount,
        IsCurrent: Header.Fingerprint === SecureTransport.GetFingerprint(),
        ClientEncryption: Header.ClientEncryption,
        CurrentClientEncryption: await CurrentClientEncryption(),
      },
    ];
  } catch (Err) {
    return [ErrorText(Err, 'The file could not be read.'), null];
  }
}

function ErrorText(Err: unknown, Fallback: string): string {
  if (Err instanceof IdentityFileError) return Err.message;
  return Err instanceof Error && Err.message ? Err.message : Fallback;
}

// The default name of an exported file: this machine's host name, up to its
// first dot ("foh-server.local" is "foh-server"), and nothing a file system
// would refuse.
function DefaultFileName(HostName: string): string {
  const Short = (HostName.split('.')[0] || '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${Short || 'ShowTrak-Server'}.${FILE_EXTENSION}`;
}

function Record(Summary: ReturnType<typeof Line>, Details: string[]): Promise<void> {
  return AuditStep(() => RecordEdit({ EntityType: 'system', EntityID: null, Summary, Details }));
}

function register(): void {
  RPC.handle('ServerIdentity:GetState', async (): Promise<ServerIdentityState> => {
    return {
      Fingerprint: SecureTransport.GetFingerprint(),
      PendingImportFingerprint: IdentityTransfer.PendingImportFingerprint(),
      ClientEncryption: await CurrentClientEncryption(),
    };
  });

  RPC.handle(
    'ServerIdentity:Export',
    async (): Promise<[string | null, ServerIdentityExportResult | null]> => {
      // What is waiting would not be in the file, and after the restart the
      // file would be of a server this machine no longer is.
      if (IdentityTransfer.PendingImportFingerprint()) {
        return [
          'An imported identity is waiting for a restart. Restart ShowTrak Server, then export.',
          null,
        ];
      }
      const DefaultName = DefaultFileName(os.hostname());
      const { canceled, filePath } = await FileSelectorManager.SaveIdentityDialog(
        'Export Server Identity',
        DefaultName
      );
      if (canceled || !filePath) return [CANCELLED, null];
      try {
        const Payload = IdentityTransfer.ReadCurrent(
          await CurrentClientEncryption(),
          await CurrentSdkSettings()
        );
        const Text = WriteIdentityFile(Payload, {
          ExportedAt: Date.now(),
          ExportedFrom: os.hostname(),
          ServerVersion: Config.Application.Version,
        });
        // Over a file already there, the mode asked for below would not apply.
        fs.rmSync(filePath, { force: true });
        fs.writeFileSync(filePath, Text, { mode: 0o600 });
        const Fingerprint = SecureTransport.GetFingerprint();
        Logger.log('Exported the server identity to:', filePath);
        await Record(Line('Exported the server identity to ', Value(path.basename(filePath))), [
          filePath,
          `Certificate SHA-256 ${Fingerprint}`,
          `Client Encryption ${Payload.ClientEncryption}`,
          ...(Payload.Sdk?.ApiKey ? ['With the SDK API Key'] : []),
        ]);
        return [
          null,
          {
            FilePath: filePath,
            Fingerprint,
            ClientKeyCount: Object.keys(Payload.ClientKeys).length,
            ClientEncryption: Payload.ClientEncryption,
          },
        ];
      } catch (Err) {
        Logger.error('Failed to export the server identity:', Err);
        return [ErrorText(Err, 'The identity could not be exported.'), null];
      }
    }
  );

  // Choose the file in the picker. What it says about itself comes back, to
  // be shown before it is imported; the file is held for ServerIdentity:Import.
  RPC.handle(
    'ServerIdentity:PickImport',
    async (): Promise<[string | null, ServerIdentityFileInfo | null]> => {
      Picked = null;
      const { canceled, filePaths } =
        await FileSelectorManager.OpenIdentityDialog('Import Server Identity');
      const FilePath = filePaths && filePaths[0];
      if (canceled || !FilePath) return [CANCELLED, null];
      return Choose(FilePath);
    }
  );

  // The file the operating system asked the app to open (double-clicked, or
  // Open With), chosen the same way. The renderer asks once at start-up and
  // again whenever ServerIdentityImportRequested says one has arrived. Nothing
  // waiting is [null, null].
  RPC.handle(
    'ServerIdentity:TakeRequested',
    async (): Promise<[string | null, ServerIdentityFileInfo | null]> => {
      const Request = IdentityFiles.TakeShowFileRequest();
      if (!Request) return [null, null];
      Logger.log('Server identity file to import:', Request.FilePath);
      return Choose(Request.FilePath);
    }
  );

  // Set the chosen file's identity aside for the next start.
  RPC.handle(
    'ServerIdentity:Import',
    async (): Promise<[string | null, ServerIdentityImportResult | null]> => {
      if (!Picked) return ['Choose an identity file first.', null];
      const Chosen = Picked;
      try {
        // For the audit log only, so not a reason to stop the import.
        const SdkWas = await CurrentSdkSettings().catch(() => null);
        IdentityTransfer.StageImport(Chosen.Payload);
        Picked = null;
        const Fingerprint = IdentityTransfer.PendingImportFingerprint() || '';
        const Encryption = Chosen.Payload.ClientEncryption;
        const Was = await CurrentClientEncryption();
        await Record(
          Line('Imported a server identity from ', Value(path.basename(Chosen.FilePath))),
          [
            Chosen.FilePath,
            `Certificate SHA-256 ${Fingerprint}`,
            ...(Encryption
              ? [
                  Encryption === Was
                    ? `Client Encryption stays ${Encryption}`
                    : `Client Encryption changes from ${Was} to ${Encryption}`,
                ]
              : []),
            ...SdkChanges(Chosen.Payload.Sdk, SdkWas),
            'In use after a restart',
          ]
        );
        return [null, { Fingerprint, ClientEncryption: Encryption }];
      } catch (Err) {
        Logger.error('Failed to import a server identity:', Err);
        return [ErrorText(Err, 'The identity could not be imported.'), null];
      }
    }
  );

  // Change of mind before the restart: this installation stays who it is.
  RPC.handle('ServerIdentity:CancelImport', async (): Promise<[string | null, boolean]> => {
    Picked = null;
    try {
      const Dropped = IdentityTransfer.DiscardPendingImport();
      if (Dropped) {
        Logger.log('The imported server identity was discarded before it took effect');
        await Record(Line('Discarded the imported server identity'), []);
      }
      return [null, Dropped];
    } catch (Err) {
      return [ErrorText(Err, 'The import could not be discarded.'), false];
    }
  });

  // Close and start again, which is when an import takes effect.
  RPC.handle('ServerIdentity:Restart', async () => {
    Logger.log('Restarting to use the imported server identity');
    await handleRestart();
  });
}

export { register };
