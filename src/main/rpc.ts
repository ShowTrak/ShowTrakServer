// RPC wrapper around Electron's ipcMain.
//
// Every handler registration is mirrored into the shared handler registry so the
// Web UI `/ui` namespace can dispatch to the same handler function (after its own
// allowlist + capability gating). This keeps the desktop and web surfaces backed
// by a single implementation. Previously this lived inline in main.ts; extracting
// it lets the per-domain registrar modules register handlers directly.

import { ipcMain } from 'electron/main';
import { RegisterHandler } from './handler-registry';
import type { InvokeChannel, SendChannel } from '../Modules/IPCRegistry/channels';
import type { IpcHandler } from './handler-registry';
import { RunWithAuditSource } from '../Modules/AuditLog/source';
import { CreateLogger } from '../Modules/Logger';

const Logger = CreateLogger('Main');

// The registry keeps the bare handler: the Web UI and SDK dispatchers run it
// under their own audit source. Only the desktop path is labelled here.
const RPC = {
  handle(channel: InvokeChannel, fn: IpcHandler) {
    RegisterHandler(channel, fn);
    return ipcMain.handle(channel, (event: unknown, ...args: unknown[]) =>
      RunWithAuditSource('Desktop', () => fn(event, ...args))
    );
  },
  // One-way, for what arrives many times a second and has no answer. Not mirrored
  // into the registry, so these are the desktop windows' alone. A throwing handler
  // must not reach the process guards from here: there is nobody to answer.
  on(channel: SendChannel, fn: (event: unknown, ...args: unknown[]) => void) {
    ipcMain.on(channel, (event: unknown, ...args: unknown[]) => {
      try {
        fn(event, ...args);
      } catch (Err) {
        Logger.error(`${channel} failed:`, Err);
      }
    });
  },
};

export { RPC };
