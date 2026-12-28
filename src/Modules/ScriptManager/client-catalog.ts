// The catalog as the clients get it. A script whose Script.json is broken, or that has a
// file too large to send, is left out of a deployment; the others go out as usual. So is
// a file with a name Windows does not allow, for a Windows client only.
import { NormalizeClientPlatform } from '../../common/client-platform';
import { Script } from './catalog-entries';
import { NormalizeScriptConfig } from './schema';
import type { ScriptCatalogEntry, ScriptCatalogScript } from '@showtrak/protocol';

// A client reads each file whole, checks and writes it in one go. With a very large one
// it says nothing for so long that the Server takes it for offline.
export const MAX_SCRIPT_FILE_MB = 200;
export const MAX_SCRIPT_FILE_BYTES = MAX_SCRIPT_FILE_MB * 1024 * 1024;

// Why a script with a sound Script.json is not sent. Beside the entry, not in it: an
// entry goes on the wire as it is.
const TooLarge = new WeakMap<object, string>();

/** The script holds these files over the limit: it is not deployed and does not run. */
export function RefuseLargeFiles(
  Entry: ScriptCatalogEntry,
  Files: { Path: string; Size: number }[]
): void {
  const Named = Files.map(
    ({ Path, Size }) => `${Entry.ID}/${Path} (${Math.ceil(Size / 1024 / 1024)} MB)`
  );
  TooLarge.set(
    Entry,
    `${ListNames(Named)} ${Files.length === 1 ? 'is' : 'are'} larger than ${MAX_SCRIPT_FILE_MB} MB, the limit for a file in a script`
  );
}

const MAX_NAMES = 10;
function ListNames(Names: string[]): string {
  const More = Names.length - MAX_NAMES;
  return `${Names.slice(0, MAX_NAMES).join(', ')}${More > 0 ? ` and ${More} more` : ''}`;
}

// The characters Windows does not allow in a name. On a Windows Server no file has one,
// and `\\` is what separates the folders of a listed path.
const NOT_ON_WINDOWS =
  // eslint-disable-next-line no-control-regex
  process.platform === 'win32' ? null : /[<>:"|?*\\\u0000-\u001f]/;

// A listed path up to the first name in it that Windows does not allow, or null.
function NotOnWindows(ListedPath: string): string | null {
  if (!NOT_ON_WINDOWS || !NOT_ON_WINDOWS.test(ListedPath)) return null;
  const Names = ListedPath.split('/');
  const First = Names.findIndex((Name) => NOT_ON_WINDOWS.test(Name));
  return Names.slice(0, First + 1).join('/');
}

function IsWindows(OperatingSystem: unknown): boolean {
  return NormalizeClientPlatform(OperatingSystem) === 'Windows';
}

/** The files of these scripts that Windows clients do not get, and why, or null. */
export function DescribeNotOnWindows(Scripts: ScriptCatalogEntry[]): string | null {
  const Left = new Set<string>();
  for (const Entry of Scripts) {
    for (const File of Entry.Files || []) {
      const Name = NotOnWindows(File.Path);
      if (Name) Left.add(`${Entry.ID}/${Name}`);
    }
  }
  if (Left.size === 0) return null;
  return `Not sent to Windows clients: ${ListNames([...Left])}. Windows does not allow < > : " | ? * or \\ in a file name.`;
}

// What a client gets in place of a broken script: its name, no files, and nothing it
// could run. A client that is sent the broken entry fails its whole deployment, and one
// that does not hear of the script at all (3.32.0 on) deletes its folder. Listed without
// files, it keeps the last copy that worked and cannot start it. Nothing of the error is
// in here: saving the file broken in another way is no reason to deploy again.
function Placeholder(ID: string): ScriptCatalogScript {
  const { config } = NormalizeScriptConfig({ Enabled: false }, ID);
  return new Script(ID, config, [], [], []);
}

// The script without the files a Windows client could not put on its disk.
function ForWindows(Entry: ScriptCatalogScript): ScriptCatalogScript {
  const Files = (Entry.Files || []).filter((File) => NotOnWindows(File.Path) === null);
  return Files.length === Entry.Files?.length ? Entry : { ...Entry, Files };
}

/**
 * What the clients are sent, and so what the deployment fingerprint is made of. With the
 * operating system of the client it is for, when that is known.
 */
export function CatalogForClients(
  Scripts: ScriptCatalogEntry[],
  OperatingSystem?: unknown
): ScriptCatalogScript[] {
  const Windows = IsWindows(OperatingSystem);
  return Scripts.map((Entry) => {
    if (Entry.isValid === false || TooLarge.has(Entry)) return Placeholder(Entry.ID);
    return Windows ? ForWindows(Entry) : Entry;
  });
}

/** Why this script cannot be run or deployed, naming the file, or null when it can. */
export function DescribeBrokenScript(Entry: {
  ID: string;
  isValid?: boolean;
  ParseError?: string;
}): string | null {
  if (Entry.isValid !== false) return TooLarge.get(Entry) ?? null;
  return `${Entry.ID}/Script.json is broken${Entry.ParseError ? ` (${Entry.ParseError})` : ''}`;
}

/** What the operator is told after a deployment that left something out, or null. */
export function DescribeLeftOut(
  Scripts: ScriptCatalogEntry[],
  OperatingSystem?: unknown
): string | null {
  const Broken = Scripts.map(DescribeBrokenScript).filter((Text) => Text !== null);
  const Sent = Scripts.filter((Entry) => DescribeBrokenScript(Entry) === null);
  const Files = IsWindows(OperatingSystem) ? DescribeNotOnWindows(Sent) : null;
  const Told = [];
  if (Broken.length > 0) {
    Told.push(`Left out: ${Broken.join(', ')}. All other scripts were deployed.`);
  }
  if (Files) Told.push(`${Files} Everything else was deployed.`);
  return Told.join(' ') || null;
}

/** What the Script Manager says of a script that does not go out whole, or null. */
export function DescribeScriptProblem(Entry: ScriptCatalogEntry): string | null {
  const Large = TooLarge.get(Entry);
  return Large ? `Not deployed: ${Large}.` : DescribeNotOnWindows([Entry]);
}
