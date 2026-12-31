const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

// src/main/app-updater.ts is @showtrak/protocol/electron-main's updater (whose
// behaviour the protocol's specs cover) pointed at this app's releases. What is
// the Server's own is that configuration: the wrong repository would offer
// another app's builds as updates, or none at all; and that an update is
// confirmed first, with the clients it needs.

let Options = null;
let Waiting = false;
let Refreshed = 0;
let Clients = [];
const Bus = new EventEmitter();
const Created = {
  Register() {},
  IsAwaitingConfirmation: () => Waiting,
  RefreshCriteria: () => void (Refreshed += 1),
};
const restore = installModuleMocks([
  {
    match: (r) => r === '@showtrak/protocol/electron-main',
    value: {
      CreateAppUpdater: (Given) => {
        Options = Given;
        return Created;
      },
    },
  },
  {
    match: matchesModule('/Modules/Logger'),
    value: { CreateLogger: (Alias) => ({ Alias }) },
  },
  { match: matchesModule('/Modules/Broadcast'), value: { Manager: Bus } },
  {
    match: matchesModule('/Modules/ClientManager'),
    value: { Manager: { Loaded: () => Clients } },
  },
]);
test.after(() => restore());

const { Manager, FollowClients } = require('../dist/main/app-updater');
const { MINIMUM_CLIENT_VERSION } = require('../dist/common/client-support');

test("the updater checks ShowTrak Server's own GitHub releases", () => {
  assert.equal(Manager, Created, 'Manager is the kit updater itself');
  assert.equal(Options.Owner, 'ShowTrak');
  assert.equal(Options.Repo, 'ShowTrakServer');
  assert.equal(Options.UserAgent, 'ShowTrakServer');
  assert.equal(Options.TempConfigName, 'showtrak-app-update.yml');
  assert.equal(Options.Logger.Alias, 'AppUpdater');
});

test('an update is confirmed first, with the clients as they are at that moment', () => {
  const { Confirm } = Options;
  // The name the release workflow publishes the file under.
  assert.equal(Confirm.RequirementsFile, 'update-requirements.json');
  Clients = [{ UUID: 'a', Hostname: 'OLD-PC', Version: '3.28.2', Online: true }];
  assert.equal(Confirm.Evaluate({ minimumClientVersion: '3.30.0' })[0].Met, false);
  Clients = [{ UUID: 'a', Hostname: 'OLD-PC', Version: '3.32.0', Online: true }];
  assert.equal(Confirm.Evaluate({ minimumClientVersion: '3.30.0' })[0].Met, true);
  // The simulated update of a development run shows the same rows.
  assert.deepEqual(Confirm.Simulated.Requirements, {
    minimumClientVersion: MINIMUM_CLIENT_VERSION,
  });
  assert.ok(Confirm.Simulated.ReleaseNotes);
});

test('the rows follow the clients while an update waits, at most once a second', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    FollowClients();
    Bus.emit('ClientUpdated', {});
    mock.timers.tick(5000);
    assert.equal(Refreshed, 0, 'nothing is waiting');

    Waiting = true;
    for (let Beat = 0; Beat < 50; Beat += 1) Bus.emit('ClientUpdated', {});
    Bus.emit('ClientListChanged');
    mock.timers.tick(999);
    assert.equal(Refreshed, 0);
    mock.timers.tick(1);
    assert.equal(Refreshed, 1);
    Bus.emit('ClientListChanged');
    mock.timers.tick(1000);
    assert.equal(Refreshed, 2, 'and again after a later change');
  } finally {
    mock.timers.reset();
  }
});
