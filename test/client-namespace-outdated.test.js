const test = require('node:test');
const assert = require('node:assert/strict');

// What the server hears from a client older than it supports
// (src/Modules/Server/client-namespace-context.ts).
const { setup } = require('../test-support/client-namespace-harness');

const beat = (Version) => ({
  Version,
  ScriptsFingerprint: null,
  Vitals: { CPU: {}, Ram: {}, Uptime: {} },
});

/** A connected client; `isOutdated` answers what the client's entry says. */
async function connected(isOutdated) {
  const heard = [];
  const said = (Name) => async () => {
    heard.push(Name);
    return [null, 'ok'];
  };
  const h = await setup({
    executions: {
      UpdateProgress: said('ScriptExecutionProgress'),
      IsOwnedBy: async () => true,
      GetExecution: async () => ({ Client: { UUID: 'client-1' } }),
      Complete: said('ScriptExecutionResponse'),
      GetUnanswered: () => [],
      ForgetLostDeployment: async () => {},
      SettleInterrupted: async () => {},
    },
    clients: {
      IsOutdated: isOutdated,
      Heartbeat: said('Heartbeat'),
      SystemInfo: said('SystemInfo'),
      SetDisplayList: said('DisplayList'),
      SetNetworkInterfaces: said('NetworkInterfaces'),
      SetIntegratedActions: said('RegisterActions'),
    },
  });
  const socket = await h.connect({});
  return { heard, socket };
}

test('an outdated client is heard with its heartbeat and its update, not with its machine', async () => {
  const { heard, socket } = await connected(() => true);
  await socket.trigger('Heartbeat', beat('3.28.2'));
  await socket.trigger('DisplayList', []);
  await socket.trigger('NetworkInterfaces', []);
  await socket.trigger('SystemInfo', { Hostname: 'OLD-PC', OperatingSystem: 'Windows' });
  await socket.trigger('RegisterActions', [{ ID: 'go', Label: 'Go' }]);
  assert.deepEqual(heard, ['Heartbeat', 'SystemInfo', 'RegisterActions']);
});

test('its own requests are still answered', async () => {
  const { socket } = await connected(() => true);
  await socket.trigger('Heartbeat', beat('3.28.2'));
  // It waits for these; without an answer it would hang.
  for (const Event of ['GetScripts', 'GetVariables', 'GetServerCapabilities']) {
    let answered = false;
    await socket.trigger(Event, () => (answered = true));
    assert.equal(answered, true, Event);
  }
});

test('a client that was just updated is heard from its first word', async () => {
  // Its entry still has the old version until its first heartbeat, and it
  // reports everything before that.
  let entryOutdated = true;
  const { heard, socket } = await connected(() => entryOutdated);
  await socket.trigger('DisplayList', []);
  assert.deepEqual(heard, ['DisplayList']);
  entryOutdated = false;
  await socket.trigger('Heartbeat', beat('3.32.0'));
  await socket.trigger('NetworkInterfaces', []);
  assert.deepEqual(heard, ['DisplayList', 'Heartbeat', 'NetworkInterfaces']);
});

test('an SDK app that reports a low version of its own is heard once it says what it is', async () => {
  let entryOutdated = true;
  const { heard, socket } = await connected(() => entryOutdated);
  await socket.trigger('Heartbeat', beat('3.1.0'));
  await socket.trigger('RegisterActions', [{ ID: 'go', Label: 'Go' }]);
  entryOutdated = false;
  await socket.trigger('DisplayList', []);
  assert.deepEqual(heard, ['Heartbeat', 'RegisterActions', 'DisplayList']);
});
