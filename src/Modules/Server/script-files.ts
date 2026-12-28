// The Scripts folder over HTTP: what ShowTrak Clients fetch for a deployment. No login
// is asked for here, so a name starting with a dot (.git, .env, .ssh) is only handed
// out from the folder of a script, where the catalog lists it and a client needs it.
import path from 'path';
import type { RequestHandler } from 'express';

type ExpressModule = typeof import('express');

// The folder of a script as the first part of a path. A script's ID has only these
// characters (ListScriptFolders).
const SCRIPT_FOLDER_ROUTE = /^\/(?<ScriptID>[A-Za-z0-9_-]+)(?=\/)/;

// Windows gives a file whose name is not a plain 8.3 one a second, short name: .git is
// also GIT~1 and .env is ENV~1. A request by that name opens the same file, and nothing
// in its spelling starts with a dot. Such a name always has "~" and a number after it.
// A path that cannot be decoded counts as one: nothing is served for it either way.
function MayHoldShortName(RequestPath: string): boolean {
  try {
    return /~\d/.test(decodeURIComponent(RequestPath));
  } catch {
    return true;
  }
}

// Every file in the Scripts folder, served exactly as before: clients verify what they
// download against its checksum, so nothing here re-encodes it. Not what has a name
// starting with a dot in its path, and not what may be the short name of one: those
// are left to ServeScriptOwnFiles.
function ServeScriptsFolder(Express: ExpressModule, ScriptDirectory: string): RequestHandler {
  const Serve = Express.static(ScriptDirectory);
  return (req, res, next) => {
    if (MayHoldShortName(req.path)) next();
    else Serve(req, res, next);
  };
}

// The files of a script in the catalog, whatever they are called: the catalog lists a
// name starting with a dot too, and one the client cannot fetch fails the whole
// deployment. Served from that folder as the root, so that no spelling of the rest of
// the path leads out of it. Mounted on SCRIPT_FOLDER_ROUTE.
function ServeScriptOwnFiles(
  Express: ExpressModule,
  ScriptDirectory: string,
  FindScript: (ID: string) => Promise<{ ID: string } | null>
): RequestHandler {
  return async (req, res, next) => {
    const Script = await FindScript(String(req.params.ScriptID));
    if (!Script) {
      next();
      return;
    }
    const Folder = path.join(ScriptDirectory, Script.ID);
    Express.static(Folder, { dotfiles: 'allow' })(req, res, next);
  };
}

export { SCRIPT_FOLDER_ROUTE, MayHoldShortName, ServeScriptsFolder, ServeScriptOwnFiles };
