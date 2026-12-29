// Shared setup for the client registrar tests (dist/main/registrars/clients.js),
// split out of the original test/main-registrar-clients.test.js and used by
// main-registrar-clients.test.js and main-registrar-clients-wol.test.js. The
// header of the first explains what these tests pin.
//
// Loading this module installs the module mocks, loads the REAL registrar under
// them and registers its handlers once. Each test file registers
// `test.after(() => restore())` and `test.beforeEach(reset)`.
const {
  installModuleMocks,
  matchesModule,
  recordingManager,
} = require('../test/helpers/main-mocks');

const state = {
  clients: new Map(),
  clientGetErr: null,
  createErr: null,
  deleteErr: null,
  replaceErr: null,
  pendingAdoption: [],
  wakeFailures: new Set(),
  requestIDs: null,
  requestIDCounter: 0,
  // What the client-encryption policy offers with an adoption (null: nothing).
  secureOffer: null,
  // The "Wake on LAN" preference (SYSTEM_ALLOW_WOL): on, as shipped.
  wakeOnLan: true,
};

/** A client as ClientManager.Get resolves it. */
function client({ UUID, Online = false, Macs = ['AA:BB:CC:DD:EE:FF'] } = {}) {
  return {
    UUID,
    Online,
    GetWakeableMacAddresses: () => Macs,
  };
}

const clientMgr = recordingManager({
  Get: (UUID) => {
    if (state.clientGetErr) return [state.clientGetErr, null];
    const Found = state.clients.get(UUID);
    return Found ? [null, Found] : [null, null];
  },
  Create: () => [state.createErr],
  Delete: () => [state.deleteErr],
  ReplaceClient: () => [state.replaceErr],
  Update: () => [null, true],
  MarkUSBDeviceCritical: () => [null, true],
  RemoveUSBDeviceCritical: () => [null, true],
  MarkUSBNameCritical: () => [null, true],
  RemoveUSBNameCritical: () => [null, true],
  MarkApplicationCritical: () => [null, true],
  RemoveApplicationCritical: () => [null, true],
  MarkDisplayCritical: () => [null, true],
  RemoveDisplayCritical: () => [null, true],
  MarkAudioDeviceCritical: () => [null, true],
  RemoveAudioDeviceCritical: () => [null, true],
  AddMacAddress: () => [null, true],
  RemoveMacAddress: () => [null, true],
  ResetEncryptionKey: () => [null, true],
  DismissNewEncryptionKey: () => [null, true],
});

const adoptionMgr = recordingManager({
  GetClientsPendingAdoption: () => state.pendingAdoption,
  SetState: async () => {},
});
const serverMgr = recordingManager({
  SendMessageByGroup: async () => {},
  SetClientAudioLevel: async () => [null, true],
  ControlClientService: async () => [null, true],
  ControlClientApplication: async () => [null, { Success: true, Error: null }],
});
const alertsMgr = recordingManager({ Reload: async () => {} });
const identifyMgr = recordingManager({ Identify: () => [null, true], Stop: () => [null, true] });
const wolMgr = recordingManager({
  Wake: (Mac) => (state.wakeFailures.has(Mac) ? [`no route to ${Mac}`] : [null]),
});
const execMgr = recordingManager({
  ClearSettled: async () => {},
  AddInternalTaskToQueue: async () => {
    if (state.requestIDs) return state.requestIDs.shift();
    state.requestIDCounter += 1;
    return `req-${state.requestIDCounter}`;
  },
  Complete: async () => {},
});
const settingsMgr = recordingManager({
  GetValue: (Key) => (Key === 'SYSTEM_ALLOW_WOL' ? state.wakeOnLan : false),
});
const logger = recordingManager();
const electronStub = { ipcMain: { handle() {} } };

const deployments = [];
const listUpdates = [];

const restore = installModuleMocks([
  { match: matchesModule('electron/main'), value: electronStub },
  { match: matchesModule('electron'), value: electronStub },
  {
    match: matchesModule('/Modules/Logger'),
    value: { CreateLogger: () => logger, configure: () => {} },
  },
  { match: matchesModule('/Modules/ClientManager'), value: { Manager: clientMgr } },
  { match: matchesModule('/Modules/AdoptionManager'), value: { Manager: adoptionMgr } },
  { match: matchesModule('/Modules/Server'), value: { Manager: serverMgr } },
  { match: matchesModule('/Modules/AlertsManager'), value: { Manager: alertsMgr } },
  { match: matchesModule('/Modules/IdentifyManager'), value: { Manager: identifyMgr } },
  { match: matchesModule('/Modules/WOLManager'), value: { Manager: wolMgr } },
  { match: matchesModule('/Modules/ScriptExecutionManager'), value: { Manager: execMgr } },
  { match: matchesModule('/Modules/SettingsManager'), value: { Manager: settingsMgr } },
  {
    match: matchesModule('/Modules/SecureTransport/policy'),
    value: {
      GetClientEncryptionMode: async () => (state.secureOffer ? 'preferred' : 'off'),
      BuildSecureOffer: () => state.secureOffer,
    },
  },
  {
    match: matchesModule('../broadcast-bridge'),
    value: {
      UpdateFullClientList: async () => {
        listUpdates.push(Date.now());
      },
    },
  },
  {
    match: matchesModule('../deployment'),
    value: {
      TriggerScriptDeployment: async (Targets, Reason) => {
        deployments.push({ Targets, Reason });
      },
    },
  },
]);

const { register } = require('../dist/main/registrars/clients');
const { GetHandler } = require('../dist/main/handler-registry');
register();

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

const call = (Channel, ...Args) => GetHandler(Channel)({}, ...Args);

/** Clear the controllable state and every recorder before each test. */
function reset() {
  state.clients = new Map();
  state.clientGetErr = null;
  state.createErr = null;
  state.deleteErr = null;
  state.replaceErr = null;
  state.pendingAdoption = [];
  state.wakeFailures = new Set();
  state.requestIDs = null;
  state.requestIDCounter = 0;
  state.secureOffer = null;
  state.wakeOnLan = true;
  for (const M of [
    clientMgr,
    adoptionMgr,
    serverMgr,
    alertsMgr,
    identifyMgr,
    wolMgr,
    execMgr,
    logger,
  ]) {
    M.__calls.length = 0;
  }
  deployments.length = 0;
  listUpdates.length = 0;
}

module.exports = {
  state,
  client,
  clientMgr,
  adoptionMgr,
  serverMgr,
  alertsMgr,
  identifyMgr,
  wolMgr,
  execMgr,
  deployments,
  listUpdates,
  restore,
  GetHandler,
  UUID_A,
  UUID_B,
  call,
  reset,
};
