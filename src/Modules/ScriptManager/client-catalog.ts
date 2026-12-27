// The catalog as the clients get it. A script whose Script.json is broken is left out
// of a deployment; the others go out as usual.
import { Script } from './catalog-entries';
import { NormalizeScriptConfig } from './schema';
import type { ScriptCatalogEntry, ScriptCatalogScript } from '@showtrak/protocol';

// What a client gets in place of a broken script: its name, no files, and nothing it
// could run. A client that is sent the broken entry fails its whole deployment, and one
// that does not hear of the script at all (3.32.0 on) deletes its folder. Listed without
// files, it keeps the last copy that worked and cannot start it. Nothing of the error is
// in here: saving the file broken in another way is no reason to deploy again.
function Placeholder(ID: string): ScriptCatalogScript {
  const { config } = NormalizeScriptConfig({ Enabled: false }, ID);
  return new Script(ID, config, [], [], []);
}

/** What the clients are sent, and so what the deployment fingerprint is made of. */
export function CatalogForClients(Scripts: ScriptCatalogEntry[]): ScriptCatalogScript[] {
  return Scripts.map((Entry) => (Entry.isValid === false ? Placeholder(Entry.ID) : Entry));
}

/** Why this script cannot be run or deployed, naming the file, or null when it can. */
export function DescribeBrokenScript(Entry: {
  ID: string;
  isValid?: boolean;
  ParseError?: string;
}): string | null {
  if (Entry.isValid !== false) return null;
  return `${Entry.ID}/Script.json is broken${Entry.ParseError ? ` (${Entry.ParseError})` : ''}`;
}

/** What the operator is told after a deployment that left scripts out, or null. */
export function DescribeLeftOut(Scripts: ScriptCatalogEntry[]): string | null {
  const Broken = Scripts.map(DescribeBrokenScript).filter((Text) => Text !== null);
  if (Broken.length === 0) return null;
  return `Left out: ${Broken.join(', ')}. All other scripts were deployed.`;
}
