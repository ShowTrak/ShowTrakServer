// IPC registrar: system-level surface: config, web addresses, application mode,
// settings read/write, initial-state hydration ('Loaded'), external links,
// folders, and project dependency listing. Extracted verbatim from main.ts.

import { CreateLogger } from '../../Modules/Logger';
import { RPC } from '../rpc';
import { validationErrorTuple } from '../ipc/create-handler';
import { PushInitialDesktopState } from '../initial-state';
import { clientOfPopout, isWallWindow } from '../app-window';
import { markInitialStateDelivered } from '@showtrak/protocol/electron-main';
import { app } from 'electron/main';
import { shell } from 'electron';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { Config } from '../../Modules/Config';
import { Manager as ModeManager } from '../../Modules/ModeManager';
import { Manager as SettingsManager } from '../../Modules/SettingsManager';
import { Manager as AppDataManager } from '../../Modules/AppData';
import { Manager as NetworkInterfaces } from '../../Modules/NetworkInterfaces';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';

const Logger = CreateLogger('Main');

// The app's own copy of a file shipped with it: in the app directory, or the
// one above it.
function FindBundledFile(Name: string): string | null {
  const CandidatePaths = [
    path.join(app.getAppPath(), Name),
    path.resolve(app.getAppPath(), '..', Name),
  ];
  for (const CandidatePath of CandidatePaths) {
    if (fs.existsSync(CandidatePath)) return CandidatePath;
  }
  return null;
}

// What the renderer is told about the app and where to reach the Web UI.
function registerAppInfo(): void {
  RPC.handle('Config:Get', async () => {
    // Surface the packaged/dev distinction to the renderer so dev-only UI (the
    // Settings > Debug section) can reveal itself on uncompiled builds
    // (electron-forge start), where app.isPackaged is false.
    return {
      ...Config,
      Application: { ...Config.Application, IsPackaged: app.isPackaged },
    };
  });

  // Provide a list of Web UI addresses on the local network with port
  RPC.handle('WebUI:GetAddresses', async () => {
    try {
      const port = Config.Application.Port;
      const hostname = os.hostname();
      const hosts = new Set();
      const push = (h: unknown) => {
        if (!h) return;
        try {
          h = String(h).trim();
        } catch {
          /* intentional: skip any host value that can't be stringified */
        }
        if (!h) return;
        hosts.add(h);
      };
      push('localhost');
      push('127.0.0.1');
      push(hostname);
      // Live external IPv4 addresses from the central authority, so the list is
      // current even after interfaces have been added or removed since boot.
      for (const iface of NetworkInterfaces.List(false)) {
        push(iface.Address);
      }
      const urls = Array.from(hosts).map((host) => ({ host, url: `http://${host}:${port}/` }));
      return { port, hostname, urls };
    } catch {
      const port = Config.Application.Port;
      return {
        port,
        hostname: os.hostname(),
        urls: [{ host: 'localhost', url: `http://localhost:${port}/` }],
      };
    }
  });
}

// The application mode, the settings, and the state a (re)loaded renderer is
// sent.
function registerAppState(): void {
  // Application Mode IPC
  RPC.handle('Mode:Get', async () => {
    return ModeManager.Get();
  });

  RPC.handle('Mode:Set', async (_event: unknown, NewMode: unknown) => {
    const Updated = ModeManager.Set(NewMode);
    return Updated;
  });

  RPC.handle('Settings:Get', async () => {
    const Settings = await SettingsManager.GetAll();
    return Settings;
  });

  // Renderer signaled it (re)loaded: push the current authoritative state.
  RPC.handle('Loaded', async (event: unknown) => {
    // The wall of client screens is a window of its own, and only wants its share.
    if (isWallWindow(event)) {
      const Wall = require('../remote-desktop-wall') as typeof import('../remote-desktop-wall');
      return Wall.PushInitialWallState();
    }
    // So is the one a client was popped out to.
    const PoppedOut = clientOfPopout(event);
    if (PoppedOut) {
      const Popout =
        require('../remote-desktop-popout') as typeof import('../remote-desktop-popout');
      return Popout.PushInitialPopoutState(PoppedOut);
    }
    Logger.log('Application Page Hot Reloaded');
    try {
      await PushInitialDesktopState();
    } finally {
      // The first one reveals the main window at startup (see
      // @showtrak/protocol/electron-main's whenInitialStateDelivered).
      markInitialStateDelivered();
    }
    return;
  });
}

// Folders opened in the system's file manager, and links opened in its browser.
function registerFoldersAndLinks(): void {
  RPC.handle('OpenLogsFolder', async (_event: unknown) => {
    const LogsPath = AppDataManager.GetLogsDirectory();
    Logger.log('Opening logs folder:', LogsPath);
    // Cross-platform and properly quoted
    await shell.openPath(LogsPath);
    return;
  });

  RPC.handle('OpenBackupsFolder', async (_event: unknown) => {
    const BackupsPath = AppDataManager.GetBackupsDirectory();
    Logger.log('Opening backups folder:', BackupsPath);
    await shell.openPath(BackupsPath);
    return;
  });

  RPC.handle('OpenDiscordInviteLinkInBrowser', async (_event: unknown, _URL: unknown) => {
    const url = 'https://discord.gg/DACmwsbSGW';
    await shell.openExternal(url);
    return;
  });

  RPC.handle('OpenShowTrakWebsiteInBrowser', async (_event: unknown) => {
    const url = 'https://showtrak.co.uk';
    await shell.openExternal(url);
    return;
  });

  RPC.handle('OpenShowTrakGithubInBrowser', async (_event: unknown) => {
    const url = 'https://github.com/ShowTrak/ShowTrakServer';
    await shell.openExternal(url);
    return;
  });

  // Open an arbitrary external URL supplied by the renderer (e.g. a monitoring
  // method's documentation link). Restricted to http/https so a crafted value
  // can never launch a file:// path or a custom protocol handler.
  RPC.handle('OpenExternalUrl', async (_event: unknown, Url: unknown) => {
    const Raw = String(Url || '').trim();
    if (!Raw) return;
    let Parsed;
    try {
      Parsed = new URL(Raw);
    } catch {
      Logger.warn(`Refusing to open malformed external URL: ${Raw}`);
      return;
    }
    if (Parsed.protocol !== 'http:' && Parsed.protocol !== 'https:') {
      Logger.warn(`Refusing to open non-http(s) external URL: ${Raw}`);
      return;
    }
    await shell.openExternal(Parsed.href);
    return;
  });

  RPC.handle('OpenNpmPackageInBrowser', async (_event: unknown, PackageName: unknown) => {
    const Name = String(PackageName || '').trim();
    if (!Name) return;
    const url = `https://www.npmjs.com/package/${encodeURIComponent(Name)}`;
    await shell.openExternal(url);
    return;
  });
}

// The About panel's dependency list and licence, read from the files shipped
// with the app.
function registerBundledFiles(): void {
  RPC.handle('GetProjectDependencies', async (_event: unknown) => {
    try {
      const PackageJsonPath = FindBundledFile('package.json');

      if (!PackageJsonPath) {
        return ['Failed to locate package.json', null];
      }

      const PackageJsonRaw = fs.readFileSync(PackageJsonPath, 'utf8');
      // The app's own package.json, shipped with it.
      const PackageJson = JSON.parse(PackageJsonRaw) as {
        dependencies?: Record<string, string>;
      };

      // ShowTrak's own shared code is not somebody else's work to credit.
      const Dependencies = Object.entries(PackageJson.dependencies || {})
        .filter(([name]) => name !== '@showtrak/protocol')
        .map(([name, version]) => ({ name, version }))
        .sort((a, b) => a.name.localeCompare(b.name));

      return [
        null,
        {
          dependencies: Dependencies,
        },
      ];
    } catch (error) {
      Logger.error('GetProjectDependencies failed', error);
      return [String(error), null];
    }
  });

  RPC.handle('GetLicense', async (_event: unknown) => {
    try {
      const LicensePath = FindBundledFile('LICENSE');

      if (!LicensePath) {
        return ['Failed to locate LICENSE file', null];
      }

      const License = fs.readFileSync(LicensePath, 'utf8');

      return [null, { license: License }];
    } catch (error) {
      Logger.error('GetLicense failed', error);
      return [String(error), null];
    }
  });
}

function registerSettingUpdates(): void {
  RPC.handle('SetSetting', async (_event: unknown, Key: unknown, Value: unknown) => {
    let ValidKey, ValidValue;
    try {
      [ValidKey, ValidValue] = IPCValidation.SettingUpdatePayload(Key, Value);
    } catch (error) {
      return validationErrorTuple(error);
    }
    const [Err, Setting] = await SettingsManager.Set(ValidKey, ValidValue);
    if (Err) return [Err, null];
    return [null, Setting];
  });
}

function register(): void {
  registerAppInfo();
  registerAppState();
  registerFoldersAndLinks();
  registerBundledFiles();
  registerSettingUpdates();
}

export { register };
