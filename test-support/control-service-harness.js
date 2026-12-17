// Shared setup for the ControlService tests (dist/Modules/ControlService, the
// command surface behind the SDK API), moved out of test/sdk-api.test.js: the
// managers and shared IPC handlers it dispatches through, stubbed so every call
// is recorded, and loadControlService, which loads the real module over them.
//
// test/server-namespace-mock-coverage.test.js checks the manager stubs here
// against what ControlService requires.
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

const noopLogger = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
    debug: () => {},
  }),
};

// A tag whose scope is "group 1", expanding to clients a + b (b is integrated).
const FOH_SCOPE = { Workspace: false, Groups: [1], Clients: [] };

const PJLINK_ACTIONS = {
  'power.on': { ID: 'power.on', Label: 'Power On' },
  'power.off': { ID: 'power.off', Label: 'Power Off' },
  'input.set': {
    ID: 'input.set',
    Label: 'Set Input',
    Params: [
      { Key: 'Input', Label: 'Input', Type: 'string', Default: '' },
      { Key: 'Delay', Label: 'Delay', Type: 'string', Default: '' },
    ],
  },
};

/** The shared IPC handlers, each recording its call into `handlerCalls`. */
function sharedHandlers(handlerCalls) {
  return {
    ExecuteScript: (...args) => {
      handlerCalls.push(['ExecuteScript', ...args]);
      return [null, true];
    },
    TriggerIntegratedEvent: (...args) => {
      handlerCalls.push(['TriggerIntegratedEvent', ...args]);
      return [null, true];
    },
    WakeOnLan: (...args) => {
      handlerCalls.push(['WakeOnLan', ...args]);
      return [null, true];
    },
    'Show:Save': (...args) => {
      handlerCalls.push(['Show:Save', ...args]);
      return [null, true];
    },
    'Scripts:RetryExecutions': (...args) => {
      handlerCalls.push(['Scripts:RetryExecutions', ...args]);
      return [null, { Retried: args[1].length }];
    },
    'Scripts:ClearSettledExecutions': (...args) => {
      handlerCalls.push(['Scripts:ClearSettledExecutions', ...args]);
      return undefined;
    },
  };
}

/** How commands resolve their targets: clients, groups, tags, scripts and dummies. */
function addressingStubs(heartbeatCalls) {
  return {
    '../ClientManager': {
      Manager: {
        Get: async (uuid) => (uuid === 'good' ? [null, { UUID: 'good' }] : ['not found', null]),
        GetBySlug: async (slug) => {
          if (slug === 'stage-left') return { UUID: 'good', Slug: 'stage-left' };
          if (slug === 'qlab') return { UUID: 'q', Slug: 'qlab', Integrated: true };
          return null;
        },
        GetAll: async () => [
          null,
          [
            { UUID: 'a', GroupID: 1 },
            { UUID: 'b', GroupID: 1, Integrated: true },
            { UUID: 'c', GroupID: 2 },
          ],
        ],
      },
    },
    '../GroupManager': {
      Manager: {
        Get: async (id) => (Number(id) === 1 ? [null, { GroupID: 1 }] : [null, null]),
        GetBySlug: async (slug) => (slug === 'main' ? { GroupID: 1, Slug: 'main' } : null),
      },
    },
    '../TagManager': {
      Manager: {
        Get: async (id) =>
          Number(id) === 5 ? [null, { TagID: 5, Slug: 'foh', Scope: FOH_SCOPE }] : [null, null],
        GetBySlug: async (slug) =>
          slug === 'foh' ? { TagID: 5, Slug: 'foh', Scope: FOH_SCOPE } : null,
        GetAllViews: async () => [{ TagID: 5, Slug: 'foh', Scope: FOH_SCOPE }],
      },
    },
    '../ScriptManager': {
      Manager: { Get: async (id) => (id === 'reboot' ? { ID: 'reboot' } : null) },
    },
    '../ScriptWhitelistManager': {
      Manager: {
        IsClientAllowed: (scope, client) => {
          if (!scope || scope.Workspace) return true;
          if (!client || !client.UUID) return false;
          if ((scope.Clients || []).includes(client.UUID)) return true;
          if (client.GroupID != null && (scope.Groups || []).includes(Number(client.GroupID)))
            return true;
          return false;
        },
      },
    },
    '../DummyClientManager': {
      Manager: {
        GetBySlug: async (slug) =>
          slug === 'spare-1' ? { UUID: 'dummy-uuid-1', DummyID: 'spare-1' } : null,
        Heartbeat: async (slug, ip) => {
          heartbeatCalls.push([slug, ip]);
          return slug === 'spare-1' ? [null, true] : [`Unknown Dummy ID "${slug}"`, null];
        },
      },
    },
  };
}

/** Show state: the mode, alert actions and the execution panel's rows. */
function showStateStubs({ modeCalls, alertCalls, executions }) {
  return {
    '../ModeManager': {
      Manager: {
        Get: () => 'SHOW',
        Set: (mode) => modeCalls.push(mode),
      },
    },
    '../AlertsManager': {
      Manager: {
        GetActionsEnabled: () => true,
        SetActionsEnabled: (enabled) => {
          alertCalls.push(!!enabled);
          return !!enabled;
        },
      },
    },
    '../ScriptExecutionManager': {
      Manager: { GetAllExecutions: async () => executions },
    },
  };
}

/** Monitors: check actions over the PJLink catalogue, and live levels. */
function monitoringStubs(actionCalls) {
  return {
    '../MonitoringTargetManager': {
      Manager: {
        GetBySlug: async (slug) => {
          if (slug === 'ping-foh') return { TargetID: 7, Slug: 'ping-foh' };
          if (slug === 'proj-sl') return { TargetID: 4, Slug: 'proj-sl' };
          return null;
        },
        RunAction: async (targetIDs, method, actionID, params) => {
          actionCalls.push([targetIDs, method, actionID, params]);
          if (actionID === 'power.off') {
            return [
              null,
              {
                Total: 1,
                Succeeded: 0,
                Failed: 1,
                Results: [{ Success: false, Error: 'ERR3 - the projector is busy' }],
              },
            ];
          }
          return [null, { Total: 1, Succeeded: 1, Failed: 0, Results: [{ Success: true }] }];
        },
      },
    },
    // The real IPCValidation runs over this catalogue: PJLink with a parameterless
    // power pair and an input selector taking one value.
    '../MonitoringMethods': {
      Manager: {
        Has: (method) => method === 'pjlink',
        GetAction: (method, actionID) =>
          PJLINK_ACTIONS[method === 'pjlink' ? actionID : ''] || null,
        NormalizeActionParams: (method, actionID, value) => {
          const Action = PJLINK_ACTIONS[actionID];
          const Out = {};
          for (const Field of (Action && Action.Params) || []) {
            if (value[Field.Key] !== undefined) Out[Field.Key] = String(value[Field.Key]);
          }
          return Out;
        },
      },
    },
    // The live levels hub reaches the real monitor manager (and its DB) from
    // main/, under a request string the stubs above do not cover.
    '../../main/monitoring-live': {
      OpenMonitorLiveLevels: () => ({ TargetID: 0, Checks: [] }),
      CloseMonitorLiveLevels: () => undefined,
    },
  };
}

function freeKioskManagerStub(kioskCalls) {
  return {
    // Unstubbed, the real manager requires ../DB and opens a live sqlite
    // connection at module load: green locally, fails on CI where there is no
    // database. ControlService resolves terminals by slug.
    '../FreeKioskManager': {
      Manager: {
        GetBySlug: async (slug) =>
          slug === 'lobby' ? { UUID: 'kiosk-uuid-1', Slug: 'lobby', GroupID: 1 } : null,
        // Two terminals in group 1 (so also tag "foh"), one in group 2.
        GetAll: async () => [
          null,
          [
            { UUID: 'kiosk-uuid-1', Slug: 'lobby', GroupID: 1 },
            { UUID: 'kiosk-2', Slug: 'bar', GroupID: 1 },
            { UUID: 'kiosk-3', Slug: 'stage', GroupID: 2 },
          ],
        ],
        // Only the lobby terminal refuses "lock", so a group send fails partially.
        SendCommand: async (uuids, commandID, params) => {
          kioskCalls.push([uuids, commandID, params]);
          const Results = uuids.map((UUID) =>
            commandID === 'lock' && UUID === 'kiosk-uuid-1'
              ? { UUID, Success: false, Error: 'Needs Device Owner' }
              : { UUID, Success: true, Error: null }
          );
          const Failed = Results.filter((r) => !r.Success).length;
          return [null, { Total: uuids.length, Succeeded: uuids.length - Failed, Failed, Results }];
        },
      },
    },
  };
}

function identifyManagerStub(identifyCalls, identifyResult) {
  return {
    // Identify is the one ControlService command that reaches a manager rather
    // than the handler registry, because it is addressed at a specific client's
    // own screen. Stubbed for the usual reason: the real manager pulls in ../DB.
    '../IdentifyManager': {
      Manager: {
        Identify: async (uuid) => {
          identifyCalls.push(['Identify', uuid]);
          return identifyResult;
        },
        Stop: async (uuid) => {
          identifyCalls.push(['Stop', uuid]);
          return identifyResult;
        },
      },
    },
  };
}

function loadControlService({ __identifyResult, __executions, ...overrides } = {}) {
  const broadcastEvents = [];
  const handlerCalls = [];
  const modeCalls = [];
  const alertCalls = [];
  const identifyCalls = [];
  const actionCalls = [];
  const kioskCalls = [];
  const heartbeatCalls = [];
  // The execution panel's rows, for the retry command to choose from.
  const executions = __executions || [];
  // Overridable per test so the failure path (offline client, too-old agent) can
  // be exercised as well as the happy one.
  const identifyResult = __identifyResult || [null, true];

  // Shared IPC handlers the ControlService dispatches real actions through.
  const handlers = sharedHandlers(handlerCalls);

  const mocks = {
    '../Logger': noopLogger,
    '../Broadcast': { Manager: { emit: (...args) => broadcastEvents.push(args) } },
    ...addressingStubs(heartbeatCalls),
    ...showStateStubs({ modeCalls, alertCalls, executions }),
    ...monitoringStubs(actionCalls),
    ...freeKioskManagerStub(kioskCalls),
    ...identifyManagerStub(identifyCalls, identifyResult),
    '../../main/handler-registry': { GetHandler: (channel) => handlers[channel] },
    ...overrides,
  };

  const { ControlService } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ControlService', 'index.js'),
    mocks
  );
  return {
    ControlService,
    broadcastEvents,
    handlerCalls,
    modeCalls,
    alertCalls,
    identifyCalls,
    actionCalls,
    kioskCalls,
    heartbeatCalls,
  };
}

module.exports = { loadControlService };
