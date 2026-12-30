// Shared setup for the shutdown coordinator tests (dist/main/shutdown-coordinator.js),
// split out of the original test/main-shutdown-coordinator.test.js and used by
// main-shutdown-coordinator.test.js and main-shutdown-coordinator-cleanup.test.js.
//
// Every stub reads the calling file's current `state` and `calls` through
// getters at call time: each file replaces both objects per test (its
// resetState), exactly as the original did. Bind the stubs once per file with
// createShutdownCoordinatorHarness({ getState: () => state, getCalls: () => calls }).
//
// test/server-namespace-mock-coverage.test.js checks the manager stubs below
// against every manager the coordinator requires.
const { installModuleMocks, matchesModule } = require('../test/helpers/main-mocks');

/** The controllable mock state a test starts from, with its overrides. */
function initialState(overrides = {}) {
  return {
    mode: 'EDIT',
    currentFilePath: '/shows/current.showtrak',
    hasUnsavedChanges: false,
    hasUnsavedChangesFn: true,
    autosaveEnabled: false,
    autosaveSettingThrows: false,
    saveResult: [null, true],
    messageBoxResponse: 0,
    saveDialog: { canceled: false, filePath: '/shows/chosen.showtrak' },
    hasWindow: true,
    monitoringShutdownFn: true,
    dummyShutdownFn: true,
    monitoringHangs: false,
    throwOn: {},
    ...overrides,
  };
}

/** Everything the stubs record, empty. */
function noCalls() {
  return {
    quit: 0,
    exits: [],
    windowClose: 0,
    preventDefault: 0,
    save: [],
    messageBox: [],
    relaunch: [],
    saveDialog: 0,
    showFileUpdated: [],
    pushToRenderers: [],
    stopAutosave: 0,
    networkStop: 0,
    monitoringShutdown: 0,
    dummyShutdown: 0,
    terminalCloseAll: 0,
    fileTransferCloseAll: 0,
    filesCloseAll: 0,
    remoteDesktopCloseAll: 0,
    dbShutdown: [],
  };
}

const loggerStub = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    success: () => {},
    database: () => {},
    databaseError: () => {},
  }),
};

/** The Electron and manager stand-ins whose behaviour a test steers through `state`. */
function createStubs({ getState, getCalls }) {
  /** Throw if this step is configured to fail, so cleanup resilience is testable. */
  function maybeThrow(step) {
    if (getState().throwOn[step]) throw new Error(`${step} exploded`);
  }

  const mainWindowStub = {
    isDestroyed: () => false,
    isVisible: () => true,
    close: () => {
      getCalls().windowClose++;
    },
  };

  const appStub = {
    quit: () => {
      getCalls().quit++;
    },
    exit: (code) => {
      getCalls().exits.push(code);
    },
    relaunch: (options) => {
      getCalls().relaunch.push(options);
    },
  };

  const dialogStub = {
    showMessageBox: async (parent, options) => {
      getCalls().messageBox.push({ parent, options });
      return { response: getState().messageBoxResponse };
    },
    showErrorBox: () => {
      throw new Error('showErrorBox stops the whole server until somebody presses OK');
    },
  };

  const backupManager = {
    GetCurrentFilePath: () => getState().currentFilePath,
    GetSaveProblem: () => getState().saveProblem || null,
    Save: async (path) => {
      getCalls().save.push(path);
      return getState().saveResult;
    },
  };
  Object.defineProperty(backupManager, 'HasUnsavedChanges', {
    get: () =>
      getState().hasUnsavedChangesFn ? async () => getState().hasUnsavedChanges : undefined,
  });

  const monitoringTargetManager = {};
  Object.defineProperty(monitoringTargetManager, 'Shutdown', {
    get: () =>
      getState().monitoringShutdownFn
        ? async () => {
            getCalls().monitoringShutdown++;
            maybeThrow('monitoring');
            if (getState().monitoringHangs) await new Promise(() => {});
          }
        : undefined,
  });

  const dummyClientManager = {};
  Object.defineProperty(dummyClientManager, 'Shutdown', {
    get: () =>
      getState().dummyShutdownFn
        ? async () => {
            getCalls().dummyShutdown++;
            maybeThrow('dummy');
          }
        : undefined,
  });

  return {
    maybeThrow,
    mainWindowStub,
    appStub,
    dialogStub,
    backupManager,
    monitoringTargetManager,
    dummyClientManager,
  };
}

/** The module mocks the coordinator loads under, in their original order. */
function moduleMocks({
  getState,
  getCalls,
  maybeThrow,
  appStub,
  dialogStub,
  mainWindowStub,
  backupManager,
  monitoringTargetManager,
  dummyClientManager,
}) {
  return [
    { match: matchesModule('electron/main'), value: { app: appStub } },
    { match: matchesModule('electron'), value: { app: appStub, dialog: dialogStub } },
    { match: matchesModule('/Modules/Logger'), value: loggerStub },
    {
      match: matchesModule('/Modules/Config/constants'),
      value: { DB_PENDING_OPERATION_TIMEOUT_MS: 5000 },
    },
    {
      match: matchesModule('./autosave'),
      value: {
        stopAutosave: () => {
          getCalls().stopAutosave++;
          maybeThrow('stopAutosave');
        },
      },
    },
    {
      match: matchesModule('./app-window'),
      value: {
        getMainWindow: () => (getState().hasWindow ? mainWindowStub : null),
        hasMainWindow: () => getState().hasWindow,
        sendShowFileUpdated: (path) => getCalls().showFileUpdated.push(path),
      },
    },
    {
      match: matchesModule('./renderer-bus'),
      value: { PushToRenderers: (...args) => getCalls().pushToRenderers.push(args) },
    },
    {
      match: matchesModule('/Modules/ModeManager'),
      value: { Manager: { Get: () => getState().mode } },
    },
    { match: matchesModule('/Modules/BackupManager'), value: { Manager: backupManager } },
    {
      match: matchesModule('/Modules/SettingsManager'),
      value: {
        Manager: {
          GetValue: async (key) => {
            if (key === 'SYSTEM_AUTOSAVE_ENABLED') {
              if (getState().autosaveSettingThrows) throw new Error('settings unavailable');
              return getState().autosaveEnabled;
            }
            return null;
          },
        },
      },
    },
    {
      match: matchesModule('/Modules/FileSelectorManager'),
      value: {
        Manager: {
          SaveDialog: async () => {
            getCalls().saveDialog++;
            return getState().saveDialog;
          },
        },
      },
    },
    {
      match: matchesModule('/Modules/MonitoringTargetManager'),
      value: { Manager: monitoringTargetManager },
    },
    { match: matchesModule('/Modules/DummyClientManager'), value: { Manager: dummyClientManager } },
    // See the FreeKioskManager note in test-support/broadcast-bridge-harness.js.
    // This module calls Shutdown.
    {
      match: matchesModule('/Modules/FreeKioskManager'),
      value: { Manager: { Shutdown: async () => {} } },
    },
    {
      match: matchesModule('/Modules/TerminalManager'),
      value: {
        Manager: {
          CloseAll: async () => {
            getCalls().terminalCloseAll++;
            maybeThrow('terminal');
          },
        },
      },
    },
    {
      match: matchesModule('/Modules/FilesManager'),
      value: { Manager: { CloseAll: async () => void getCalls().filesCloseAll++ } },
    },
    {
      match: matchesModule('/Modules/FileTransferManager'),
      value: {
        Manager: {
          CloseAll: async () => {
            getCalls().fileTransferCloseAll++;
            maybeThrow('fileTransfer');
          },
        },
      },
    },
    {
      match: matchesModule('/Modules/RemoteDesktopManager'),
      value: {
        Manager: {
          CloseAll: async () => {
            getCalls().remoteDesktopCloseAll++;
            maybeThrow('remoteDesktop');
          },
        },
      },
    },
    {
      match: matchesModule('/Modules/NetworkInterfaces'),
      value: {
        Manager: {
          Stop: () => {
            getCalls().networkStop++;
            maybeThrow('networkStop');
          },
        },
      },
    },
    {
      match: matchesModule('/Modules/DB'),
      value: {
        Manager: {
          Shutdown: async (opts) => {
            getCalls().dbShutdown.push(opts);
            maybeThrow('dbShutdown');
          },
        },
      },
    },
  ];
}

/**
 * Install the module mocks, reading the calling file's current `state` and
 * `calls` through the getters, and hand back what its tests use directly.
 */
function createShutdownCoordinatorHarness({ getState, getCalls }) {
  const stubs = createStubs({ getState, getCalls });
  const restore = installModuleMocks(moduleMocks({ getState, getCalls, ...stubs }));

  /** A cancelable Electron event stub. */
  function cancelableEvent() {
    return {
      preventDefault: () => {
        getCalls().preventDefault++;
      },
    };
  }

  return {
    restore,
    mainWindowStub: stubs.mainWindowStub,
    dialogStub: stubs.dialogStub,
    cancelableEvent,
  };
}

/** Re-require the coordinator so its module-level handshake flags start clean. */
function loadCoordinator() {
  const Resolved = require.resolve('../dist/main/shutdown-coordinator');
  delete require.cache[Resolved];
  return require(Resolved);
}

/** Let the fire-and-forget cleanup promise chain settle. */
async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
}

module.exports = {
  initialState,
  noCalls,
  createShutdownCoordinatorHarness,
  loadCoordinator,
  flush,
};
