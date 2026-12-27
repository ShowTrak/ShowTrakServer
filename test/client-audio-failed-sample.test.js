// A reading of the audio devices that failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');
const DIST = path.join(__dirname, '..', 'dist');
const logger = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };
async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-mon-'));
  const db = loadWithMocks(path.join(DIST, 'Modules', 'DB', 'index.js'), {
    '../Logger': logger,
    '../AppData': { Manager: { GetStorageDirectory: () => dir } },
  });
  await db.Manager.Ready();
  const events = [];
  const audioChanges = [];
  const stopped = [];
  const { Manager } = loadWithMocks(path.join(DIST, 'Modules', 'ClientManager', 'index.js'), {
    '../Logger': logger,
    '../DB': db,
    '../Broadcast': {
      Manager: {
        emit: (e, c, p) => {
          if (e === 'AudioDeviceChanged') audioChanges.push(p);
          if (e === 'ApplicationStopped') stopped.push(p.Name);
          if (e !== 'ClientUpdated') events.push([e, p]);
        },
      },
    },
    '../SettingsManager': { Manager: { GetValue: async () => undefined } },
  });
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  return { Manager, client, events, audioChanges, stopped };
}
function online(client) {
  client.SetOnline(true);
  client.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
  client._refreshClientHealthState();
}
const audio = (Backend, ids, State = 'ok') => ({
  SampledAt: Date.now(),
  Status: { State, Message: null, Platform: 'linux', Backend },
  Capabilities: {
    DefaultDevice: Backend === 'pulseaudio',
    Channels: false,
    SampleRate: false,
    Transport: false,
    InputVolume: 'none',
    OutputVolume: 'none',
    InputMute: 'none',
    OutputMute: 'none',
  },
  Endpoints: ids.map((EndpointID) => ({
    EndpointID,
    Direction: 'output',
    Name: 'RME',
    Manufacturer: null,
    Transport: null,
    Channels: null,
    SampleRate: null,
    IsDefault: false,
    Volume: null,
    Muted: null,
  })),
});

test('a Linux client whose sound server is away for a moment does not read as a monitored device unplugged', async () => {
  const { Manager, client, audioChanges } = await load();
  online(client);
  client.SetAudioDevices(audio('pulseaudio', ['pulse:output:rme']));
  const [err] = await Manager.MarkAudioDeviceCritical('c1', { EndpointID: 'pulse:output:rme' });
  assert.equal(err, null);
  client.SetAudioDevices(audio(null, [], 'error'));
  assert.deepEqual(client.DegradedWarnings, []);
  assert.deepEqual(
    audioChanges.filter((c) => c.Kind === 'disconnected'),
    []
  );
  // Back on the sound server without the device: that is a real disconnect.
  client.SetAudioDevices(audio('pulseaudio', []));
  assert.deepEqual(client.DegradedWarnings, ['Missing Audio Device']);
});

test('a device that goes while one sample fails is still announced as gone', async () => {
  const { Manager, client, audioChanges } = await load();
  online(client);
  client.SetAudioDevices(audio('wasapi', ['rme', 'hdmi']));
  await Manager.MarkAudioDeviceCritical('c1', { EndpointID: 'rme' });
  client.SetAudioDevices(audio('wasapi', [], 'error'));
  client.SetAudioDevices(audio('wasapi', ['hdmi']));
  assert.deepEqual(client.DegradedWarnings, ['Missing Audio Device']);
  assert.deepEqual(
    audioChanges.map((c) => [c.Kind, c.Endpoint.EndpointID, c.IsCritical]),
    [['disconnected', 'rme', true]]
  );
});
