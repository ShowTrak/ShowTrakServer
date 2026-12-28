import os from 'os';
import { CreateLogger } from '../Logger';
import { Manager as OSManager } from '../OS';
import { Config } from '../Config';
import { Manager as ServerIdentityManager } from '../ServerIdentity';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as NetworkInterfaces } from '../NetworkInterfaces';
import { CreateBonjourErrorHandler, DescribeError } from '@showtrak/protocol/runtime';

const Logger = CreateLogger('Bonjour');

// Minimal structural types for the `bonjour-service` package. Its own typings are
// class-based; we describe only the surface this module actually touches so the
// call sites below stay factory-style.
interface BonjourTxtRecord {
  [key: string]: unknown;
}

interface BonjourService {
  name?: string;
  type?: string;
  host?: string;
  port?: number;
  fqdn?: string;
  protocol?: string;
  subtypes?: string[] | null;
  txt?: BonjourTxtRecord | null;
  addresses?: string[];
  referer?: unknown;
  rawTxt?: unknown;
  published?: boolean;
}

// One DNS record of an announcement, as the library builds and sends it.
interface BonjourRecord {
  type: string;
  name: string;
  ttl: number;
  data: unknown;
}

interface BonjourBrowser {
  on(event: 'up', listener: (service: BonjourService) => void): void;
  start(): void;
  update(): void;
  stop(): void;
}

interface BonjourPublishOptions {
  name: string;
  type: string;
  subtypes?: string[];
  txt?: BonjourTxtRecord;
  port?: number;
  host?: string;
  protocol?: string;
}

interface BonjourFindOptions {
  type?: string;
}

interface BonjourInstance {
  // The mDNS responder under the instance: it answers questions from what is
  // registered with it.
  server: {
    register(records: BonjourRecord[]): void;
    mdns: {
      on(event: 'error', listener: (err: unknown) => void): void;
      respond(records: BonjourRecord[], callback: (err?: unknown) => void): void;
    };
  };
  find(options: BonjourFindOptions): BonjourBrowser;
  findOne(
    options: BonjourFindOptions,
    timeout: number,
    callback: (service: BonjourService | null) => void
  ): BonjourBrowser;
  destroy(): void;
}

interface BonjourOptions {
  reuseAddr?: boolean;
  loopback?: boolean;
  // Passed on to multicast-dns: the address of the card to join and send on, and
  // the address to listen on.
  interface?: string;
  bind?: string;
}

type BonjourFactory = (options?: BonjourOptions) => BonjourInstance;

// bonjour-service exports a class whose constructor takes an optional second
// `errorCallback`. Its default is `function (err) { throw err }`, which turns a
// routine interface drop (mDNS send → EADDRNOTAVAIL) into an uncaught exception.
// We always supply a logging handler so a network flap never crashes the app.
const { Bonjour, Service } = require('bonjour-service') as {
  Bonjour: new (
    options?: BonjourOptions,
    errorCallback?: (err: unknown) => void
  ) => BonjourInstance;
  Service: new (
    options: BonjourPublishOptions,
    start: () => void,
    stop: () => void
  ) => { records(): BonjourRecord[] };
};
const OnBonjourError = CreateBonjourErrorHandler(Logger);
const bonjour: BonjourFactory = (options) => new Bonjour(options, OnBonjourError);

// For Find and OnFind only; the announcements have an instance per card.
let BrowsingInstance: BonjourInstance | null = null;
function Browsing(): BonjourInstance {
  if (!BrowsingInstance) BrowsingInstance = bonjour({ reuseAddr: true, loopback: true });
  return BrowsingInstance;
}

// --- Announcing on every network card ----------------------------------------
//
// Each card gets an announcement of its own, sent through that card and naming
// only that card's addresses:
//
//   - One announcement for the whole machine leaves through the card with the
//     default route only, and on Linux through none at all when there is no
//     router (ENETUNREACH). Clients on the other networks would hear nothing.
//   - A client takes the first IPv4 address in the answer it hears, so an answer
//     listing every card can send it to a network it is not on.
//
// Cards come and go while the Server runs (a new DHCP lease, a cable moved to
// another port), so the set follows NetworkInterfaces. A card that did not change
// keeps its announcement.
//
// The library's own publish() is not used: it always lists every card, and it
// reports "up" whether or not anything could be sent. It also asks first whether
// the name is taken, which our own announcement on another card would answer.

interface Card {
  Name: string;
  Addresses: string[];
}

interface Announcement {
  Instance: BonjourInstance;
  Stopped: boolean;
}

const REANNOUNCE_FACTOR = 3;
const REANNOUNCE_MAX_MS = 60 * 60 * 1000;

// Keyed by card name and addresses, so that a changed address is a new card.
const Announcements = new Map<string, Announcement>();

// The cards to announce on. Without a network it is this machine only, for a
// Client running next to the Server.
function ListCards(): Map<string, Card> {
  const ByName = new Map<string, Card>();
  for (const { Name, Address } of NetworkInterfaces.List()) {
    const Known = ByName.get(Name);
    if (Known) Known.Addresses.push(Address);
    else ByName.set(Name, { Name, Addresses: [Address] });
  }
  if (ByName.size === 0) ByName.set('loopback', { Name: 'loopback', Addresses: ['127.0.0.1'] });
  return new Map([...ByName.values()].map((C) => [`${C.Name}|${C.Addresses.join('|')}`, C]));
}

// The library's records for the service, less the addresses of the other cards.
function RecordsFor(Options: BonjourPublishOptions, { Name }: Card): BonjourRecord[] {
  const Own = (os.networkInterfaces()[Name] || []).map((Info) => Info.address);
  const Nothing = () => {};
  return new Service(Options, Nothing, Nothing)
    .records()
    .filter(({ type, data }) => (type !== 'A' && type !== 'AAAA') || Own.includes(String(data)));
}

function Announce(Options: BonjourPublishOptions, On: Card): Announcement {
  const Label = `${On.Name} (${On.Addresses.join(', ')})`;
  const Instance = bonjour({
    reuseAddr: true,
    loopback: true,
    interface: On.Addresses[0],
    bind: '0.0.0.0',
  });
  const Result: Announcement = { Instance, Stopped: false };
  Instance.server.mdns.on('error', (Err) => Logger.error(`Bonjour error on ${Label}:`, Err));

  const Records = RecordsFor(Options, On);
  Instance.server.register(Records);

  // Sent again at growing intervals, for whoever missed it, as the library does.
  let Delay = 1000;
  let Announced = false;
  const Send = () => {
    if (Result.Stopped) return;
    Instance.server.mdns.respond(Records, (Err) => {
      if (Result.Stopped) return;
      if (Err) {
        Logger.warn(`Bonjour announcement on ${Label} could not be sent: ${DescribeError(Err)}`);
      } else if (!Announced) {
        Announced = true;
        Logger.log(`Bonjour service announced on ${Label}`);
      }
      Delay *= REANNOUNCE_FACTOR;
      if (Delay < REANNOUNCE_MAX_MS) setTimeout(Send, Delay).unref();
    });
  };
  Send();
  return Result;
}

function SyncAnnouncements(Options: BonjourPublishOptions): void {
  const Cards = ListCards();
  for (const [Key, Known] of Announcements) {
    if (Cards.has(Key)) continue;
    Announcements.delete(Key);
    Known.Stopped = true;
    try {
      Known.Instance.destroy();
    } catch (Err) {
      Logger.warn(`Bonjour announcement on ${Key} did not stop cleanly: ${DescribeError(Err)}`);
    }
  }
  for (const [Key, On] of Cards) {
    if (Announcements.has(Key)) continue;
    try {
      Announcements.set(Key, Announce(Options, On));
    } catch (Err) {
      Logger.error(`Bonjour publish exception on ${On.Name}:`, Err);
    }
  }
}

// Advisory hints published in the TXT record so ShowTrak Remote's discovery list
// can describe a server before anyone taps it: "PIN required", or greyed out
// because it will refuse the connection anyway. They are HINTS ONLY: mDNS is
// unauthenticated and trivially spoofed on a hostile network, so the handshake in
// sdk-namespace-handshake.ts re-reads every one of these from settings and remains the sole
// authority. Read once at publish time; a settings change is picked up on the
// next restart, which is acceptable for a list-screen affordance.
async function ReadDiscoveryHints(): Promise<Record<string, string>> {
  const Bool = (Value: unknown, Default: boolean): string => {
    const Resolved = Value == null ? Default : !!Value;
    return Resolved ? '1' : '0';
  };
  try {
    const SdkEnabled = await SettingsManager.GetValue('SDK_API_ENABLED');
    const PairingEnabled = await SettingsManager.GetValue('SDK_ALLOW_REMOTE_PAIRING');
    const ProtectionEnabled = await SettingsManager.GetValue('WEBUI_PASSWORD_PROTECTION_ENABLED');
    const Pin = String((await SettingsManager.GetValue('WEBUI_PASSWORD')) || '').trim();
    return {
      SdkEnabled: Bool(SdkEnabled, true),
      Pairing: Bool(PairingEnabled, true),
      // Matches the handshake's own rule: protection with a blank passcode is not
      // protection, so advertising "PIN required" there would make the app prompt
      // for something the server will not check.
      PinRequired: ProtectionEnabled && Pin.length > 0 ? '1' : '0',
    };
  } catch {
    // A settings read failure must not stop the server advertising itself at all.
    // Omitting the hints degrades the list to "tap and find out", which is what
    // an older server does anyway.
    return {};
  }
}

const Manager = {
  Init: async () => {
    const Hostname = OSManager.Hostname || 'Unknown PC';
    const port = Config?.Application?.Port;
    const serverIdentityToken = ServerIdentityManager.GetIdentityToken();
    const txtPayload = {
      ...(Config.Shared || {}),
      ServerIdentity: serverIdentityToken,
      // The service name is "<Hostname> - ShowTrak Server V3"; publishing the bare
      // hostname separately saves every consumer parsing that suffix back off.
      Name: Hostname,
      ...(await ReadDiscoveryHints()),
    };
    try {
      Logger.log('Bonjour.Init start', {
        Hostname,
        Port: port,
        TxtKeys: Object.keys(txtPayload),
      });
    } catch {
      /* intentional: diagnostic logging is best-effort and must never block publishing */
    }

    const Options: BonjourPublishOptions = {
      name: `${Hostname} - ShowTrak Server V3`,
      type: 'showtrak',
      subtypes: ['showtrakv3server'],
      txt: txtPayload,
      port,
    };
    SyncAnnouncements(Options);
    NetworkInterfaces.OnChange(() => SyncAnnouncements(Options));

    // Self-check: browse for our own service to validate publication in local testing
    try {
      const [First] = Announcements.values();
      if (!First) return;
      const selfBrowser = First.Instance.findOne({ type: 'showtrak' }, 10000, (svc) => {
        if (!svc) {
          Logger.warn('Bonjour self-check found no service');
          return;
        }
        Logger.log('Bonjour self-check found service', {
          host: svc.host,
          port: svc.port,
          addresses: svc.addresses,
        });
      });
      try {
        selfBrowser.start();
        setTimeout(() => {
          try {
            selfBrowser.update();
          } catch {
            /* intentional: self-check re-query is best-effort */
          }
        }, 100);
      } catch {
        /* intentional: the self-check browser is a diagnostic aid; failures must not affect publishing */
      }
    } catch {
      /* intentional: the entire self-check is a local-testing diagnostic and non-fatal */
    }

    // TODO(macOS): Validate Bonjour/mDNS discovery and firewall prompts on macOS; adjust service options if needed.
  },
  Find: () => {
    try {
      Logger.log('Bonjour.Find invoked');
      const browser = Browsing().find({ type: 'showtrak' });
      browser.on('up', (Service: BonjourService) => {
        try {
          Logger.log('Bonjour.Find up', {
            host: Service.host,
            port: Service.port,
            addresses: Service.addresses,
            txt: Service.txt,
          });
        } catch {
          /* intentional: discovery logging is best-effort */
        }
      });
      try {
        browser.start();
        Logger.log('Bonjour.Find browser started');
      } catch {
        /* intentional: some bonjour builds auto-start on find(); a redundant start() throwing is harmless */
      }
      setTimeout(() => {
        try {
          browser.update();
          Logger.log('Bonjour.Find browser initial update');
        } catch {
          /* intentional: initial re-query is best-effort */
        }
      }, 100);
    } catch (e) {
      Logger.error('Bonjour.Find exception:', e);
    }
  },
  OnFind: (callback: (service: BonjourService) => void) => {
    try {
      Logger.log('Bonjour.OnFind invoked');
      const browser = Browsing().find({ type: 'showtrak' });
      browser.on('up', callback);
      try {
        browser.start();
        Logger.log('Bonjour.OnFind browser started');
      } catch {
        /* intentional: some bonjour builds auto-start on find(); a redundant start() throwing is harmless */
      }
      setTimeout(() => {
        try {
          browser.update();
          Logger.log('Bonjour.OnFind browser initial update');
        } catch {
          /* intentional: initial re-query is best-effort */
        }
      }, 100);
    } catch (e) {
      Logger.error('Bonjour.OnFind exception:', e);
    }
  },
};

export { Manager };
