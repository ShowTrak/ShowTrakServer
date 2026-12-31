// ShowTrak Server's self-updater (main process): the kit's, pointed at this
// app's releases.
//
// The flows themselves (the simulated check of an unpackaged run, Electron's
// Squirrel updater on Windows, electron-updater elsewhere, the Stable and Beta
// channels, automatic background checks) are @showtrak/protocol/electron-main's
// CreateAppUpdater, shared with ShowTrak Timers. Status goes to the renderer on
// 'AppUpdate:Status'; Register() wires 'AppUpdate:Check', 'AppUpdate:Download'
// and 'AppUpdate:Install' (see ./registrars/updates).
//
// A check downloads nothing (`Confirm`): it shows what is new and what the
// update needs (./update-criteria), and the operator presses Update.
import { CreateAppUpdater } from '@showtrak/protocol/electron-main';
import { MINIMUM_CLIENT_VERSION } from '../common/client-support';
import { Manager as BroadcastManager } from '../Modules/Broadcast';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { CreateLogger } from '../Modules/Logger';
import { EvaluateUpdateCriteria, REQUIREMENTS_FILE } from './update-criteria';

// How often the criteria are looked at again while an update waits. Clients say
// something every second, each of them.
const CRITERIA_REFRESH_MS = 1000;

const SIMULATED_RELEASE_NOTES = `## Added

- This is a simulated update: nothing is downloaded or installed.
- The changelog of the release is shown here.

## Fixed

- The rows below are worked out from the clients on this server.
`;

export const Manager = CreateAppUpdater({
  Owner: 'ShowTrak',
  Repo: 'ShowTrakServer',
  UserAgent: 'ShowTrakServer',
  TempConfigName: 'showtrak-app-update.yml',
  Logger: CreateLogger('AppUpdater'),
  Confirm: {
    RequirementsFile: REQUIREMENTS_FILE,
    Evaluate: (Requirements) => EvaluateUpdateCriteria(Requirements, ClientManager.Loaded()),
    Simulated: {
      Requirements: { minimumClientVersion: MINIMUM_CLIENT_VERSION },
      ReleaseNotes: SIMULATED_RELEASE_NOTES,
    },
  },
});

let RefreshTimer: NodeJS.Timeout | null = null;

function RefreshCriteriaSoon(): void {
  if (RefreshTimer || !Manager.IsAwaitingConfirmation()) return;
  RefreshTimer = setTimeout(() => {
    RefreshTimer = null;
    Manager.RefreshCriteria();
  }, CRITERIA_REFRESH_MS);
  RefreshTimer.unref?.();
}

/** Keep the rows of a waiting update as things are: a client was updated, went, or came back. */
export function FollowClients(): void {
  BroadcastManager.on('ClientUpdated', RefreshCriteriaSoon);
  BroadcastManager.on('ClientListChanged', RefreshCriteriaSoon);
}
