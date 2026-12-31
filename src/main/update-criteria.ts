// What an update of this server needs before it may be installed: the rows with
// checkboxes in Software Update. There is one, the clients: a newer server
// supports none older than the version its release names, so the connected ones
// are updated first, while the server that still understands them is running.
import type { AppUpdateCriterion } from '@showtrak/protocol';
import { FormatMinorVersion, IsOutdatedClient } from '../common/client-support';
import { ParseVersionTuple } from '../common/client-version';
import { ClientDisplayName } from '../Modules/AuditLog/status';

/** The file on a release that says what it needs. In the root of this repository. */
export const REQUIREMENTS_FILE = 'update-requirements.json';

export const MINIMUM_CLIENT_CRITERION = 'minimum-client-version';

const LISTED_CLIENTS = 5;

/** What the row needs to know of a client. */
export interface UpdateCriteriaClient {
  UUID: string;
  Nickname?: string | null;
  Hostname?: string | null;
  Version?: string | null;
  OperatingSystem?: string | null;
  Integrated?: boolean;
  Online?: boolean;
  Unassigned?: boolean;
}

function Names(Clients: readonly UpdateCriteriaClient[]): string {
  const Listed = Clients.slice(0, LISTED_CLIENTS).map(
    (Client) => `${ClientDisplayName(Client)} (${Client.Version})`
  );
  const More = Clients.length - Listed.length;
  return Listed.join(', ') + (More > 0 ? ` and ${More} more` : '');
}

/**
 * The rows for a release's requirements (update-requirements.json), as the
 * clients are now. An offline client cannot be updated, so it does not hold the
 * update up: it is named, and can be updated once it is back.
 */
export function EvaluateUpdateCriteria(
  Requirements: unknown,
  Clients: readonly UpdateCriteriaClient[]
): AppUpdateCriterion[] {
  const Minimum = (Requirements as { minimumClientVersion?: unknown } | null)?.minimumClientVersion;
  if (Minimum === undefined || Minimum === null) return [];
  if (typeof Minimum !== 'string' || !ParseVersionTuple(Minimum)) {
    throw new Error(`${REQUIREMENTS_FILE}: minimumClientVersion is not a version`);
  }

  const Behind = Clients.filter(
    (Client) => !Client.Unassigned && IsOutdatedClient(Client, Minimum)
  );
  const Online = Behind.filter((Client) => Client.Online);
  const Offline = Behind.filter((Client) => !Client.Online);
  const Detail = [
    Online.length ? `Update first: ${Names(Online)}.` : '',
    Offline.length ? `Offline, can be updated later: ${Names(Offline)}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return [
    {
      Id: MINIMUM_CLIENT_CRITERION,
      Label: `Clients on ${FormatMinorVersion(Minimum)} or newer`,
      Met: Online.length === 0,
      ...(Detail ? { Detail } : {}),
    },
  ];
}
