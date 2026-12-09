// IPC registrar: moving this server's identity to another machine (File menu >
// Export / Import Server Identity). See ../../Modules/IdentityTransfer.
//
// Desktop only: none of these channels is on the Web UI's allowlist. The file
// holds the server's private key, and the passphrase that protects it is typed
// at this machine.
//
// The passphrase is an argument to two of these handlers. It is never logged,
// never put in the audit log and never kept.

import os from 'os';
import fs from 'fs';
import path from 'path';

import { app } from 'electron/main';

import { CreateLogger } from '../../Modules/Logger';
import { RPC } from '../rpc';
import { handleRpcShutdown } from '../shutdown-coordinator';
import { Config } from '../../Modules/Config';
import { Manager as FileSelectorManager } from '../../Modules/FileSelectorManager';
import { Manager as SecureTransport } from '../../Modules/SecureTransport';
import { Manager as IdentityTransfer } from '../../Modules/IdentityTransfer';
import {
  FILE_EXTENSION,
  IdentityFileError,
  MAX_FILE_BYTES,
  MAX_PASSPHRASE_LENGTH,
  OpenIdentity,
  PassphraseProblem,
  ReadIdentityHeader,
  SealIdentity,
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

// The file picked for import, held between choosing it and typing its
// passphrase, so a mistyped passphrase does not mean choosing it again.
let Picked: { FilePath: string; Text: string } | null = null;

function ErrorText(Err: unknown, Fallback: string): string {
  if (Err instanceof IdentityFileError) return Err.message;
  return Err instanceof Error && Err.message ? Err.message : Fallback;
}

// A host name as part of a file name: nothing a file system would refuse.
function FileNamePart(Text: string): string {
  return (
    Text.replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'Server'
  );
}

function Record(Summary: ReturnType<typeof Line>, Details: string[]): Promise<void> {
  return AuditStep(() => RecordEdit({ EntityType: 'system', EntityID: null, Summary, Details }));
}

function register(): void {
  RPC.handle('ServerIdentity:GetState', async (): Promise<ServerIdentityState> => {
    return {
      Fingerprint: SecureTransport.GetFingerprint(),
      PendingImportFingerprint: IdentityTransfer.PendingImportFingerprint(),
    };
  });

  RPC.handle(
    'ServerIdentity:Export',
    async (
      _event: unknown,
      Passphrase: unknown
    ): Promise<[string | null, ServerIdentityExportResult | null]> => {
      const Problem = PassphraseProblem(Passphrase);
      if (Problem || typeof Passphrase !== 'string') return [Problem || 'Invalid request', null];
      // What is waiting would not be in the file, and after the restart the
      // file would be of a server this machine no longer is.
      if (IdentityTransfer.PendingImportFingerprint()) {
        return [
          'An imported identity is waiting for a restart. Restart ShowTrak Server, then export.',
          null,
        ];
      }
      const DefaultName = `ShowTrak Server Identity - ${FileNamePart(os.hostname())}.${FILE_EXTENSION}`;
      const { canceled, filePath } = await FileSelectorManager.SaveIdentityDialog(
        'Export Server Identity',
        DefaultName
      );
      if (canceled || !filePath) return [CANCELLED, null];
      try {
        const Payload = IdentityTransfer.ReadCurrent();
        const Text = SealIdentity(Payload, Passphrase, {
          ExportedAt: Date.now(),
          ExportedFrom: os.hostname(),
          ServerVersion: Config.Application.Version,
        });
        fs.writeFileSync(filePath, Text, { mode: 0o600 });
        const Fingerprint = SecureTransport.GetFingerprint();
        Logger.log('Exported the server identity to:', filePath);
        await Record(Line('Exported the server identity to ', Value(path.basename(filePath))), [
          filePath,
          `Certificate SHA-256 ${Fingerprint}`,
        ]);
        return [
          null,
          {
            FilePath: filePath,
            Fingerprint,
            ClientKeyCount: Object.keys(Payload.ClientKeys).length,
          },
        ];
      } catch (Err) {
        Logger.error('Failed to export the server identity:', Err);
        return [ErrorText(Err, 'The identity could not be exported.'), null];
      }
    }
  );

  // Choose the file. What it says about itself comes back, to be shown beside
  // the passphrase box; the file is held for ServerIdentity:Import.
  RPC.handle(
    'ServerIdentity:PickImport',
    async (): Promise<[string | null, ServerIdentityFileInfo | null]> => {
      Picked = null;
      const { canceled, filePaths } =
        await FileSelectorManager.OpenIdentityDialog('Import Server Identity');
      const FilePath = filePaths && filePaths[0];
      if (canceled || !FilePath) return [CANCELLED, null];
      try {
        if (fs.statSync(FilePath).size > MAX_FILE_BYTES) {
          return [new IdentityFileError('not-identity-file').message, null];
        }
        const Text = fs.readFileSync(FilePath, 'utf8');
        const Header = ReadIdentityHeader(Text);
        Picked = { FilePath, Text };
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
          },
        ];
      } catch (Err) {
        return [ErrorText(Err, 'The file could not be read.'), null];
      }
    }
  );

  // Open the chosen file with its passphrase and set its identity aside for
  // the next start. A wrong passphrase leaves the file chosen, to try again.
  RPC.handle(
    'ServerIdentity:Import',
    async (
      _event: unknown,
      Passphrase: unknown
    ): Promise<[string | null, ServerIdentityImportResult | null]> => {
      if (!Picked) return ['Choose an identity file first.', null];
      if (
        typeof Passphrase !== 'string' ||
        !Passphrase ||
        Passphrase.length > MAX_PASSPHRASE_LENGTH
      ) {
        return [new IdentityFileError('wrong-passphrase').message, null];
      }
      const Chosen = Picked;
      try {
        const Payload = OpenIdentity(Chosen.Text, Passphrase);
        IdentityTransfer.StageImport(Payload);
        Picked = null;
        const Fingerprint = IdentityTransfer.PendingImportFingerprint() || '';
        await Record(
          Line('Imported a server identity from ', Value(path.basename(Chosen.FilePath))),
          [Chosen.FilePath, `Certificate SHA-256 ${Fingerprint}`, 'In use after a restart']
        );
        return [null, { Fingerprint }];
      } catch (Err) {
        if (!(Err instanceof IdentityFileError)) {
          Logger.error('Failed to import a server identity:', Err);
        }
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

  // Close and start again, which is when an import takes effect. Goes through
  // the ordinary shutdown, so unsaved work is asked about as it always is.
  RPC.handle('ServerIdentity:Restart', async () => {
    Logger.log('Restarting to use the imported server identity');
    app.relaunch();
    await handleRpcShutdown(true);
  });
}

export { register };
