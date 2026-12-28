// Shared setup for the OSC module tests (dist/Modules/OSC/index.js), split out of
// the original test/osc.test.js and used by osc.test.js, osc-freekiosk.test.js
// and osc-wake-on-lan.test.js.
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

// A tag whose membership scope is "group 1", so it expands to clients a + b.
const FOH_SCOPE = { Workspace: false, Groups: [1], Clients: [] };

// node-osc's Server: `WithSocket` mirrors node-osc exposing its dgram socket as
// `_sock` (see loadOSC).
function oscServerStub({ handlers, socketHandlers, WithSocket }) {
  return {
    Server: class {
      constructor(_port, _host, cb) {
        if (WithSocket) {
          this._sock = {
            on(event, handler) {
              socketHandlers[event] = handler;
            },
          };
        }
        if (typeof cb === 'function') cb();
      }
      on(event, handler) {
        handlers[event] = handler;
      }
      close() {}
    },
  };
}

// Integrated-event routes delegate to ControlService (the SDK's command
// surface) rather than the renderer OSCBulkAction path, so record the calls.
function controlServiceStub(controlCalls) {
  return {
    '../ControlService': {
      ControlService: {
        TriggerEventOnAll: async (eventSlug) => {
          controlCalls.push(['all', eventSlug]);
          return { ok: true, detail: `Event "${eventSlug}" queued` };
        },
        TriggerEventOnClient: async (slug, eventSlug) => {
          controlCalls.push(['client', slug, eventSlug]);
          if (slug === 'bad') return { ok: false, detail: `Invalid Client "${slug}"` };
          return { ok: true, detail: `Event "${eventSlug}" queued` };
        },
        TriggerEventOnGroup: async (slug, eventSlug) => {
          controlCalls.push(['group', slug, eventSlug]);
          return { ok: true, detail: `Event "${eventSlug}" queued` };
        },
        TriggerEventOnTag: async (slug, eventSlug) => {
          controlCalls.push(['tag', slug, eventSlug]);
          return { ok: true, detail: `Event "${eventSlug}" queued` };
        },
      },
    },
  };
}

/** How routes resolve their targets: clients, groups, tags, scripts and dummies. */
function addressingStubs() {
  return {
    '../ClientManager': {
      Manager: {
        Get: async (uuid) => (uuid === 'good' ? [null, { UUID: 'good' }] : ['not found', null]),
        // Slug is the encouraged addressing key; UUID resolves only via Get above.
        GetBySlug: async (slug) =>
          slug === 'stage-left' ? { UUID: 'good', Slug: 'stage-left' } : null,
        GetAll: async () => [
          null,
          [
            { UUID: 'a', GroupID: 1 },
            { UUID: 'b', GroupID: 1 },
            { UUID: 'c', GroupID: 2 },
          ],
        ],
      },
    },
    '../ScriptManager': {
      Manager: { Get: async (id) => (id === 'script1' ? { ID: 'script1' } : null) },
    },
    '../GroupManager': {
      Manager: {
        Get: async (id) =>
          Number(id) === 1 ? [null, { GroupID: 1, Title: 'Main' }] : [null, null],
        // Groups are addressed by slug; a numeric GroupID resolves via Get above.
        GetBySlug: async (slug) =>
          slug === 'main' ? { GroupID: 1, Title: 'Main', Slug: 'main' } : null,
      },
    },
    '../DummyClientManager': {
      Manager: {
        Heartbeat: async () => [null, true],
      },
    },
    '../TagManager': {
      Manager: {
        Get: async (id) =>
          Number(id) === 5 ? [null, { TagID: 5, Slug: 'foh', Scope: FOH_SCOPE }] : [null, null],
        // Tags are addressed by slug; a numeric TagID resolves via Get above.
        GetBySlug: async (slug) =>
          slug === 'foh' ? { TagID: 5, Slug: 'foh', Scope: FOH_SCOPE } : null,
        // The whole list, so a tag that absorbs other tags can be expanded.
        GetAllViews: async () => [{ TagID: 5, Slug: 'foh', Scope: FOH_SCOPE }],
      },
    },
    '../ScriptWhitelistManager': {
      // Real predicate: Workspace = all, else by explicit UUID or matching group.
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
  };
}

// Monitoring check actions go through MonitoringTargetManager.RunAction.
function monitoringStubs(actionCalls) {
  return {
    '../MonitoringTargetManager': {
      Manager: {
        GetBySlug: async (slug) =>
          slug === 'proj-sl' ? { TargetID: 4, Slug: 'proj-sl', Nickname: 'Projector SL' } : null,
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
    '../MonitoringMethods': {
      Manager: {
        // The catalogue the Monitor routes document their accepted values from.
        GetAll: () => [
          {
            ID: 'pjlink',
            Name: 'PJLink',
            Actions: [
              { ID: 'power.on', Label: 'Power On' },
              {
                ID: 'input.set',
                Label: 'Set Input',
                Params: [{ Key: 'Input', Label: 'Input', Type: 'string', Default: '' }],
              },
              {
                ID: 'snapshot.load',
                Label: 'Load Snapshot',
                Params: [
                  { Key: 'Bank', Label: 'Bank', Type: 'string', Required: true, Default: '' },
                  { Key: 'Snapshot', Label: 'Snapshot', Type: 'number', Required: true },
                  { Key: 'Ramp', Label: 'Ramp', Type: 'number', Default: 0 },
                ],
              },
            ],
          },
          { ID: 'ping', Name: 'Ping' },
        ],
        GetAction: (method, actionID) => {
          if (method !== 'pjlink') return null;
          if (actionID === 'power.on') return { ID: 'power.on', Label: 'Power On' };
          if (actionID === 'power.off') return { ID: 'power.off', Label: 'Power Off' };
          if (actionID === 'input.set') {
            return {
              ID: 'input.set',
              Label: 'Set Input',
              Params: [{ Key: 'Input', Label: 'Input', Type: 'string', Default: '' }],
            };
          }
          // Multi-value actions, shaped like Q-SYS Load Snapshot and Analog Way
          // Load Memory (a trailing list).
          if (actionID === 'snapshot.load') {
            return {
              ID: 'snapshot.load',
              Label: 'Load Snapshot',
              Params: [
                { Key: 'Bank', Label: 'Bank', Type: 'string', Required: true, Default: '' },
                { Key: 'Snapshot', Label: 'Snapshot', Type: 'number', Required: true },
                { Key: 'Ramp', Label: 'Ramp', Type: 'number', Default: 0 },
              ],
            };
          }
          if (actionID === 'memory.program') {
            return {
              ID: 'memory.program',
              Label: 'Load Memory',
              Params: [
                { Key: 'Memory', Label: 'Memory', Type: 'number', Required: true },
                {
                  Key: 'Screens',
                  Label: 'Screens',
                  Type: 'list',
                  ItemType: 'number',
                  Default: [1],
                },
              ],
            };
          }
          return null;
        },
      },
    },
  };
}

// FreeKiosk commands go through FreeKioskManager.SendCommand.
function freeKioskManagerStub(kioskCalls) {
  return {
    '../FreeKioskManager': {
      Manager: {
        GetBySlug: async (slug) =>
          slug === 'lobby-tablet' ? { UUID: 'kiosk-1', Slug: 'lobby-tablet', GroupID: 1 } : null,
        // Two terminals in group 1 (so also tag "foh"), one in group 2.
        GetAll: async () => [
          null,
          [
            { UUID: 'kiosk-1', Slug: 'lobby-tablet', GroupID: 1 },
            { UUID: 'kiosk-2', Slug: 'bar-tablet', GroupID: 1 },
            { UUID: 'kiosk-3', Slug: 'stage-tablet', GroupID: 2 },
          ],
        ],
        // Only kiosk-1 refuses "lock", so a group send fails partially.
        SendCommand: async (uuids, commandID, params) => {
          kioskCalls.push([uuids, commandID, params]);
          const Results = uuids.map((UUID) =>
            commandID === 'lock' && UUID === 'kiosk-1'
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

// `WithSocket` mirrors node-osc exposing its dgram socket as `_sock`; pass false
// to model a build where that internal is gone and the Server is the only place
// a socket error can surface.
function loadOSC(overrides = {}, { WithSocket = true, WakeOnLan = true, Shutdown = true } = {}) {
  const handlers = {};
  const socketHandlers = {};
  const broadcastEvents = [];
  const controlCalls = [];
  const actionCalls = [];
  const kioskCalls = [];
  const mocks = {
    ...controlServiceStub(controlCalls),
    'node-osc': oscServerStub({ handlers, socketHandlers, WithSocket }),
    '../Logger': noopLogger,
    // The settings the OSC module reads, per request: the Wake on LAN preference
    // (on by default, as shipped) and whether shutting the server down is allowed.
    '../SettingsManager': {
      Manager: {
        GetValue: async (Key) =>
          ({ SYSTEM_ALLOW_WOL: WakeOnLan, SYSTEM_ALLOW_SHUTDOWN_OVER_OSC_HTTP: Shutdown })[Key] ??
          null,
      },
    },
    '../Broadcast': { Manager: { emit: (...args) => broadcastEvents.push(args) } },
    ...addressingStubs(),
    ...monitoringStubs(actionCalls),
    ...freeKioskManagerStub(kioskCalls),
    ...overrides,
  };

  const { OSC } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'OSC', 'index.js'),
    mocks
  );
  return {
    OSC,
    handlers,
    socketHandlers,
    broadcastEvents,
    controlCalls,
    actionCalls,
    kioskCalls,
  };
}

module.exports = { loadOSC };
