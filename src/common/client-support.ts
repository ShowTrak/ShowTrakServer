// Which ShowTrak Client releases this server supports: the newest minor version
// and the two before it (docs/client-support.md in the shared protocol). An older
// client is outdated: it is shown as such, nothing it reports is used, and all
// that can be done with it is to update it, which always works.
//
// Both processes ask. Compiled into both programs: no Node and no DOM here.
import { IsVersionAtLeast, ParseVersionTuple } from './client-version';

/**
 * The oldest ShowTrak Client this server supports. The same version is in
 * update-requirements.json, which is published with each release: an installed
 * server reads it there before it updates to this one. The release workflow
 * says when it has to go up.
 */
export const MINIMUM_CLIENT_VERSION = '3.30.0';

/** The same as people say it: '3.30'. */
export const MINIMUM_CLIENT_VERSION_LABEL = FormatMinorVersion(MINIMUM_CLIENT_VERSION);

/** What an outdated client's tile says, on every surface. */
export const OUTDATED_CLIENT_WARNING = 'Outdated Client';

/** Why something was not done with an outdated client. */
export const OUTDATED_CLIENT_MESSAGE = `This client is outdated. Update it to ${MINIMUM_CLIENT_VERSION_LABEL} or newer first`;

/** A client, as far as its support goes. */
export interface SupportedClientSource {
  Version?: unknown;
  Integrated?: unknown;
  OperatingSystem?: unknown;
}

/** '3.30.0' as '3.30'; any other version as it is. */
export function FormatMinorVersion(Version: string): string {
  return Version.replace(/^v?(\d+\.\d+)\.0$/i, '$1');
}

/**
 * Whether a version is of a ShowTrak Client older than `Minimum`. Not when it
 * cannot be read (a client that was just adopted has none yet). Nor when it is
 * below 3.0.0, where ShowTrak Client began: that is an SDK app, which says so
 * itself a moment later.
 */
export function IsClientVersionBefore(Version: unknown, Minimum: string): boolean {
  const Parsed = ParseVersionTuple(Version);
  const Oldest = ParseVersionTuple(Minimum);
  if (!Parsed || !Oldest || Parsed[0] < 3) return false;
  return !IsVersionAtLeast(Version, Oldest);
}

/**
 * Whether a version is known to be one this server supports: for asking a client
 * that is not adopted yet for something, which may be an SDK app or not have
 * said what it is.
 */
export function IsSupportedClientVersion(Version: unknown): boolean {
  return IsVersionAtLeast(Version, ParseVersionTuple(MINIMUM_CLIENT_VERSION) || []);
}

/**
 * Whether a client is older than `Minimum`: by default, than what this server
 * supports. An SDK (integrated) client never is.
 */
export function IsOutdatedClient(
  Client: SupportedClientSource | null | undefined,
  Minimum: string = MINIMUM_CLIENT_VERSION
): boolean {
  if (!Client || Client.Integrated === true) return false;
  if (
    String(Client.OperatingSystem || '')
      .trim()
      .toLowerCase() === 'integrated'
  ) {
    return false;
  }
  return IsClientVersionBefore(Client.Version, Minimum);
}
