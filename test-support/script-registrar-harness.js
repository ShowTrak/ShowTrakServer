// Shared setup for the script registrar tests (dist/main/registrars/scripts.js),
// split out of the original test/main-registrar-scripts.test.js and used by
// main-registrar-scripts.test.js, main-registrar-scripts-execution.test.js and
// main-registrar-scripts-catalog.test.js. The header of the first explains what
// these tests pin.
//
// Loading this module creates a real temp scripts directory, installs the
// module mocks, loads the REAL registrar under them and registers its handlers
// once. Each test file registers the after hooks that remove the directory and
// restore the loader, and `test.beforeEach(reset)`.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  installModuleMocks,
  matchesModule,
  recordingManager,
} = require('../test/helpers/main-mocks');

const ScriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-scripts-'));
const ScriptFolder = path.join(ScriptsDir, 'my-script');
fs.mkdirSync(path.join(ScriptFolder, 'nested'), { recursive: true });
fs.writeFileSync(path.join(ScriptFolder, 'run.sh'), '#!/bin/sh\necho hi\n');
fs.writeFileSync(path.join(ScriptFolder, 'run.ps1'), 'Write-Host hi\n');
fs.writeFileSync(path.join(ScriptFolder, 'nested', 'deep.sh'), '#!/bin/sh\n');
fs.writeFileSync(path.join(ScriptsDir, 'outside.sh'), '#!/bin/sh\n');

// The registrar picks the platform key at call time; mirror that here so the
// fixtures line up on whichever OS the suite runs on.
const PlatformKey =
  process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
const MappedFile = process.platform === 'win32' ? 'run.ps1' : 'run.sh';

const realLocalScripts = require('../dist/main/local-scripts');

const ran = [];
const opened = { paths: [], commands: [] };
const broadcasts = [];

const state = {
  scripts: [],
  script: { ID: 'my-script', Platforms: { [PlatformKey]: MappedFile }, Arguments: {} },
  editable: [null, { id: 'my-script', name: 'My Script' }],
  saveFields: [null, { id: 'my-script' }],
  setOrder: [null],
  del: [null],
  createBlank: [null, { id: 'script-2' }],
  sampleList: [{ id: 'sample-1' }],
  sampleListThrows: false,
  sample: { id: 'sample-1' },
  refresh: { ok: true },
  createFromTemplate: { ok: true, id: 'from-template' },
  scope: null,
  clients: [],
  editor: 'System Default',
  runError: null,
  openRun: null,
  executions: {},
};

// How the command that opens a file in an editor ends when a test does not say
// (`state.openRun`): it exits 0.
const OPENED = { Failed: false, Message: '', StdOut: '', StdErr: '', OutputHeld: false };

const serverMgr = recordingManager({
  ExecuteScripts: () => undefined,
  TriggerIntegratedEvent: () => undefined,
  ExecuteBulkRequest: () => undefined,
});
const scriptMgr = recordingManager({
  GetScripts: () => state.scripts,
  Get: () => state.script,
  GetEditable: () => state.editable,
  SaveFields: () => state.saveFields,
  SetOrder: () => state.setOrder,
  Delete: () => state.del,
  CreateBlank: () => state.createBlank,
  CreateFromTemplate: () => state.createFromTemplate,
});
const execMgr = recordingManager({
  ClearSettled: () => undefined,
  GetExecution: (RequestID) => state.executions[RequestID] || null,
  RemoveSettled: (RequestIDs) => RequestIDs.length,
  GetOutput: (RequestID, AfterSeq) =>
    state.executions[RequestID]
      ? { RequestID, Status: 'Pending', Entries: [], LastSeq: AfterSeq, Trimmed: false }
      : null,
});
const whitelistMgr = recordingManager({
  GetScope: () => state.scope,
  SetScope: () => undefined,
  RenameScript: () => undefined,
  DeleteForScript: () => undefined,
});
const samplesMgr = recordingManager({
  GetSampleList: async () => {
    if (state.sampleListThrows) throw new Error('network down');
    return state.sampleList;
  },
  GetSample: () => state.sample,
  Refresh: () => state.refresh,
});
const settingsMgr = recordingManager({ GetValue: () => state.editor });
const appDataMgr = recordingManager({ GetScriptsDirectory: () => ScriptsDir });
const broadcastMgr = recordingManager({ emit: (...args) => broadcasts.push(args) });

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

const restore = installModuleMocks([
  { match: matchesModule('electron/main'), value: { ipcMain: { handle() {} } } },
  {
    match: matchesModule('electron'),
    value: {
      shell: {
        openPath: async (p) => {
          opened.paths.push(p);
          return '';
        },
      },
    },
  },
  { match: matchesModule('/Modules/Logger'), value: loggerStub },
  { match: matchesModule('../deployment'), value: { TriggerScriptDeployment: () => undefined } },
  {
    // Keep the REAL path-containment and argument-parsing helpers; stub only the
    // call that would actually spawn a process.
    match: matchesModule('../local-scripts'),
    value: {
      ...realLocalScripts,
      runLocalScriptFile: async (file, args) => {
        ran.push({ file, args });
        return state.runError;
      },
    },
  },
  {
    // The command that opens a file in an editor is recorded, never run: on a
    // machine with the editor installed it would open it.
    match: matchesModule('../run-to-exit'),
    value: {
      runToExit: async (command, args) => {
        opened.commands.push([command, ...args]);
        return state.openRun || OPENED;
      },
    },
  },
  { match: matchesModule('/Modules/Server'), value: { Manager: serverMgr } },
  { match: matchesModule('/Modules/ScriptManager'), value: { Manager: scriptMgr } },
  {
    match: matchesModule('/Modules/ClientManager'),
    value: { Manager: recordingManager({ GetAll: () => [null, state.clients] }) },
  },
  { match: matchesModule('/Modules/ScriptExecutionManager'), value: { Manager: execMgr } },
  { match: matchesModule('/Modules/ScriptWhitelistManager'), value: { Manager: whitelistMgr } },
  { match: matchesModule('/Modules/SampleScripts'), value: { Manager: samplesMgr } },
  { match: matchesModule('/Modules/SettingsManager'), value: { Manager: settingsMgr } },
  { match: matchesModule('/Modules/AppData'), value: { Manager: appDataMgr } },
  { match: matchesModule('/Modules/Broadcast'), value: { Manager: broadcastMgr } },
]);

const { register } = require('../dist/main/registrars/scripts');
const { GetHandler } = require('../dist/main/handler-registry');
register();

/** Put the controllable state back and clear every recorder before each test. */
function reset() {
  state.script = { ID: 'my-script', Platforms: { [PlatformKey]: MappedFile }, Arguments: {} };
  state.saveFields = [null, { id: 'my-script' }];
  state.setOrder = [null];
  state.del = [null];
  state.createBlank = [null, { id: 'script-2' }];
  state.sampleListThrows = false;
  state.sample = { id: 'sample-1' };
  state.refresh = { ok: true };
  state.createFromTemplate = { ok: true, id: 'from-template' };
  state.scope = null;
  state.clients = [];
  state.editor = 'System Default';
  state.runError = null;
  state.openRun = null;
  state.executions = {};
  ran.length = 0;
  opened.paths.length = 0;
  opened.commands.length = 0;
  broadcasts.length = 0;
  for (const M of [
    serverMgr,
    scriptMgr,
    execMgr,
    whitelistMgr,
    samplesMgr,
    settingsMgr,
    appDataMgr,
    broadcastMgr,
  ]) {
    M.__calls.length = 0;
  }
}

module.exports = {
  ScriptsDir,
  ScriptFolder,
  PlatformKey,
  MappedFile,
  ran,
  opened,
  broadcasts,
  state,
  serverMgr,
  scriptMgr,
  execMgr,
  whitelistMgr,
  samplesMgr,
  restore,
  GetHandler,
  reset,
};
