// IPC registrar: client software updates + app self-update. Extracted verbatim
// from main.ts. Also wires the AppUpdater module (which registers its own
// AppUpdate:* handlers and performs eager electron-updater init).

import { CreateLogger } from '../../Modules/Logger';
import { RPC } from '../rpc';
import { validationErrorTuple } from '../ipc/create-handler';
import { PushToRenderers } from '../renderer-bus';
import { getMainWindow, hasMainWindow } from '../app-window';
import { normalizeVersionToken } from '../local-scripts';
import { FollowClients, Manager as AppUpdater } from '../app-updater';
import { Manager as UpdateManager } from '../../Modules/UpdateManager';
import { Manager as ModeManager } from '../../Modules/ModeManager';
import { Manager as SettingsManager } from '../../Modules/SettingsManager';
import { NormalizeUpdateChannel, type UpdateChannel } from '@showtrak/protocol/runtime';
import {
  IsManualUpdatePlatform,
  MANUAL_UPDATE_PLATFORM_MESSAGE,
} from '../../common/client-platform';
import { Manager as ClientManager } from '../../Modules/ClientManager';
import { Manager as ServerManager } from '../../Modules/Server';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import { RecordAction } from '../../Modules/AuditLog/edits';
import { Line, Value } from '../../Modules/AuditLog/message';
import { ClientDisplayName } from '../../Modules/AuditLog/status';
import { AuditStep } from '../../Modules/Shared/audit-names';

const Logger = CreateLogger('Main');

// The server's update channel (SYSTEM_UPDATE_CHANNEL). It also governs client
// deployment: pre-release client builds can only be downloaded and deployed
// from a server on the beta channel.
async function CurrentUpdateChannel(): Promise<UpdateChannel> {
  return NormalizeUpdateChannel(await SettingsManager.GetValue('SYSTEM_UPDATE_CHANNEL'));
}

// Ask one client to check for a software update itself.
function registerClientUpdateCheck(): void {
  RPC.handle('CheckForUpdatesOnClient', async (_Event: unknown, UUID: unknown) => {
    let ValidUUID;
    try {
      ValidUUID = IPCValidation.UUID(UUID);
    } catch (error) {
      return validationErrorTuple(error);
    }
    Logger.warn('CheckForUpdatesOnClient called for UUID:', ValidUUID);
    await ServerManager.ExecuteBulkRequest(
      'UpdateSoftware',
      [ValidUUID],
      'Check For Software Updates'
    );
    await AuditStep(async () => {
      const [, Client] = await ClientManager.Get(ValidUUID);
      const Name = Client ? ClientDisplayName(Client) : ValidUUID;
      RecordAction({
        EntityType: 'client',
        EntityID: ValidUUID,
        EntityName: Name,
        Summary: Line('Checked for software updates'),
      });
    });
    return [null, true];
  });
}

// The Update Manager's client releases: what is downloaded, what is on offer,
// and downloading one.
function registerClientReleases(): void {
  RPC.handle('UpdateManager:GetStatus', async () => {
    try {
      const Status = await UpdateManager.GetStatus();
      return [null, { ...Status, Channel: await CurrentUpdateChannel() }];
    } catch (error) {
      return validationErrorTuple(error);
    }
  });

  RPC.handle('UpdateManager:GetReleases', async () => {
    try {
      const Releases = await UpdateManager.ListReleases(await CurrentUpdateChannel());
      return [null, Releases];
    } catch (error) {
      return validationErrorTuple(error);
    }
  });

  RPC.handle('UpdateManager:DownloadRelease', async (_Event: unknown, Tag: unknown) => {
    try {
      const Release = await UpdateManager.DownloadRelease(Tag, {
        Channel: await CurrentUpdateChannel(),
        onProgress: (Progress: unknown) => {
          try {
            if (hasMainWindow()) {
              PushToRenderers('UpdateManager:DownloadProgress', Progress);
            }
          } catch {
            /* intentional: progress push is best-effort and must not abort the download */
          }
        },
      });

      return [null, Release];
    } catch (error) {
      // Progress may already have gone out ("preparing", partial download): a
      // terminal phase tells every open window the download is over, so none
      // is left showing a run that will never finish.
      try {
        if (hasMainWindow()) {
          PushToRenderers('UpdateManager:DownloadProgress', {
            percent: 0,
            phase: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } catch {
        /* intentional: best-effort, like the progress pushes above */
      }
      return validationErrorTuple(error);
    }
  });
}

// Deploying the downloaded client release to the selected clients.
function registerClientDeployment(): void {
  RPC.handle(
    'UpdateManager:DeployRelease',
    async (_Event: unknown, Tag: unknown, Targets: unknown, ConfirmPrerelease: unknown) => {
      try {
        // An update restarts the clients, which is never wanted during a show.
        if (ModeManager.Get() !== 'EDIT') {
          return ['Switch to Edit mode to deploy a client update', null];
        }
        const Status = await UpdateManager.GetStatus();
        if (!Status || !Status.Ready || !Status.ReleaseVersion) {
          return ['Download a release build before deploying', null];
        }
        // A pre-release build reaches clients only from a server on the beta
        // channel, and only once the operator has confirmed it. Enforced here,
        // not just in the dialog, so no other path can skip either check.
        if (Status.Prerelease) {
          if ((await CurrentUpdateChannel()) !== 'beta') {
            return [
              'Pre-release builds can only be deployed when the server is on the Beta update channel',
              null,
            ];
          }
          if (ConfirmPrerelease !== true) {
            return ['Deploying a pre-release build needs confirmation', null];
          }
        }

        const SelectedTag = String(Tag || '').trim();
        if (!SelectedTag) {
          return ['Select a release to deploy', null];
        }
        if (Status.ReleaseVersion !== SelectedTag) {
          return ['Selected release is not downloaded yet', null];
        }

        const RawTargets = Array.isArray(Targets) ? Targets : [];
        if (RawTargets.length === 0) {
          return ['Select at least one client for deployment', null];
        }

        let SelectedTargets = [];
        try {
          SelectedTargets = IPCValidation.UUIDList(RawTargets, 'Deployment targets');
        } catch (error) {
          return validationErrorTuple(error);
        }

        const [ClientsErr, Clients] = await ClientManager.GetAll();
        if (ClientsErr) return [ClientsErr, null];

        const AllClients = (Clients || []).filter((Client) => Client && Client.UUID);
        const SelectedSet = new Set(SelectedTargets);
        const SelectedClients = AllClients.filter((Client) => SelectedSet.has(Client.UUID));
        const SelectedVersionToken = normalizeVersionToken(SelectedTag);

        // A Linux client cannot update itself, so it is never sent a build:
        // the Update Manager lists it as "Manual only" and leaves it out, and
        // the same rule is applied here so no other caller can send one. (A
        // client that never said what it runs on is left in, as in the dialog.)
        const ManualPlatformClients = SelectedClients.filter(
          (Client) => Client.Online && IsManualUpdatePlatform(Client.OperatingSystem)
        );
        const EligibleClients = SelectedClients.filter((Client) => {
          if (!Client.Online) return false;
          if (IsManualUpdatePlatform(Client.OperatingSystem)) return false;
          const ClientVersionToken = normalizeVersionToken(Client.Version);
          return ClientVersionToken !== SelectedVersionToken;
        });
        if (ManualPlatformClients.length > 0) {
          Logger.warn(
            `Client update: ${ManualPlatformClients.length} Linux client(s) left out, they need a manual update`
          );
        }

        const DeployTargets = EligibleClients.map((Client) => Client.UUID);
        if (DeployTargets.length === 0) {
          // With a Linux client among them, the answer also says what to do.
          return [
            ManualPlatformClients.length > 0
              ? `No selected clients are eligible for deployment. ${MANUAL_UPDATE_PLATFORM_MESSAGE}`
              : 'No selected clients are eligible for deployment',
            null,
          ];
        }

        await ServerManager.ExecuteBulkRequest(
          'UpdateSoftwareFromLAN',
          DeployTargets,
          'Updating Client Software',
          {
            resetQueue: false,
            payload: {
              FeedPath: Status.FeedPath,
              ReleaseVersion: SelectedTag,
            },
          }
        );
        await AuditStep(() => {
          for (const Client of EligibleClients) {
            RecordAction({
              EntityType: 'client',
              EntityID: Client.UUID,
              EntityName: ClientDisplayName(Client),
              Summary: Line(
                Status.Prerelease
                  ? 'Deployed pre-release client software '
                  : 'Deployed client software ',
                Value(SelectedTag)
              ),
              Details: Client.Version ? [`Was ${Client.Version}`] : [],
            });
          }
        });

        return [
          null,
          {
            ReleaseVersion: SelectedTag,
            TargetCount: DeployTargets.length,
            SelectedCount: SelectedTargets.length,
            TotalClientCount: AllClients.length,
            FeedPath: Status.FeedPath,
          },
        ];
      } catch (error) {
        return validationErrorTuple(error);
      }
    }
  );
}

function register(): void {
  // App self-update flows (dev simulation, Squirrel, electron-updater) are
  // encapsulated in the AppUpdater module.
  AppUpdater.Register(RPC, { getMainWindow });
  FollowClients();

  registerClientUpdateCheck();
  registerClientReleases();
  registerClientDeployment();
}

export { register };
