// Any web page open in a browser on the show network can send a POST to this server
// without its user noticing. The HTTP API asks nobody who they are, so an action
// that comes from a page of another site is refused.
//
// A browser always says which site the page is from (the Origin header), and a page
// cannot change or leave that out. Companion, curl, the SDK and other programs send
// no Origin, and this server's own pages send the address they were loaded from.
import type { IncomingHttpHeaders } from 'http';

export function IsFromAnotherSite(Headers: IncomingHttpHeaders): boolean {
  if (!Headers.origin) return false;
  try {
    return new URL(Headers.origin).host !== String(Headers.host || '').toLowerCase();
  } catch {
    return true; // "null": a page that does not say where it is from
  }
}
