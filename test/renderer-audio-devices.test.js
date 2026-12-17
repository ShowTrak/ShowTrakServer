const test = require('node:test');
const assert = require('node:assert/strict');

// The Audio Inputs and Audio Outputs sections of the client info modal: one
// section per direction, built by the same code.
//
// lib/audio-devices.ts holds the decisions (which state the section is in,
// what an outdated client sees, and every "not available on <OS>" sentence) and
// is tested directly, here. client-info-audio.ts builds the markup (a pure
// string function, tested as such in renderer-audio-devices-markup.test.js) and
// wires the controls, which is tested through a small recording jQuery fake
// that answers only the call shapes it uses (no jsdom, by decision) in
// renderer-audio-devices-dom.test.js. The endpoint and client fixtures all
// three share are test-support/renderer-audio-fixtures.js.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const Lib = require('../dist-test/UI/js/app/lib/audio-devices.js');

const {
  MAC_CAPS,
  FULL_CAPS,
  ALSA_CAPS,
  endpoint,
  client,
  critical,
} = require('../test-support/renderer-audio-fixtures');

// --- lib/audio-devices.ts -------------------------------------------------------

test('an outdated client reads as unsupported, whatever else it carries', () => {
  for (const Version of ['3.20.0', '3.20.99', '2.0.0', null, '', 'dev']) {
    assert.equal(Lib.GetAudioSectionState(client({ Version })), 'outdated', String(Version));
  }
  // Even offline: the version is what decides, not whether it is connected.
  assert.equal(Lib.GetAudioSectionState(client({ Version: '3.19.0', Online: false })), 'outdated');
  const message = Lib.AudioSectionMessage('outdated', client({ Version: '3.20.0' }), 'input');
  assert.equal(message.Title, 'Audio Inputs Unsupported');
  assert.match(
    message.Body,
    /needs ShowTrak Client 3\.21\.0 or later \(this client runs 3\.20\.0\)/
  );
  assert.match(message.Body, /control its audio inputs\.$/);
  assert.equal(
    Lib.AudioSectionMessage('outdated', client({ Version: '3.20.0' }), 'output').Title,
    'Audio Outputs Unsupported'
  );
  assert.doesNotMatch(
    Lib.AudioSectionMessage('outdated', client({ Version: null }), 'input').Body,
    /runs/
  );
  assert.equal(Lib.MINIMUM_AUDIO_VERSION_LABEL, '3.21.0');
});

test('the section state follows the client and its last report', () => {
  assert.equal(Lib.GetAudioSectionState(client()), 'ok');
  assert.equal(Lib.GetAudioSectionState(client({ Version: 'v4.0.1' })), 'ok');
  assert.equal(Lib.GetAudioSectionState(client({ Online: false })), 'offline');
  assert.equal(Lib.GetAudioSectionState(client({ AudioDevices: undefined })), 'waiting');
  assert.equal(Lib.GetAudioSectionState(client({}, { SampledAt: null })), 'waiting');
  const state = (State) => Lib.GetAudioSectionState(client({}, { Status: { State } }));
  assert.equal(state('unsupported'), 'unsupported');
  assert.equal(state('error'), 'error');
  assert.equal(state('unknown'), 'waiting');
});

test('every non-ok state has a message, preferring what the client said', () => {
  const said = client(
    {},
    { Status: { State: 'error', Message: 'pactl crashed', Platform: 'linux' } }
  );
  assert.equal(Lib.AudioSectionMessage('error', said, 'input').Body, 'pactl crashed');
  assert.equal(Lib.AudioSectionMessage('unsupported', said, 'output').Body, 'pactl crashed');
  const silent = client(
    { OperatingSystem: 'FreeBSD 14' },
    { Status: { State: 'unsupported', Platform: '' } }
  );
  assert.deepEqual(Lib.AudioSectionMessage('unsupported', silent, 'input'), {
    Title: 'Audio Inputs Not Available',
    Body: 'Audio input monitoring is not available on FreeBSD 14.',
  });
  assert.equal(
    Lib.AudioSectionMessage('unsupported', silent, 'output').Body,
    'Audio output monitoring is not available on FreeBSD 14.'
  );
  assert.deepEqual(Lib.AudioSectionMessage('error', client({}, { Status: {} }), 'output'), {
    Title: 'Audio Outputs Warning',
    Body: 'The client failed to read its audio outputs.',
  });
  assert.deepEqual(Lib.AudioSectionMessage('waiting', client(), 'input'), {
    Title: 'Waiting for Audio Inputs',
    Body: 'This client has not reported its audio inputs yet.',
  });
  assert.deepEqual(Lib.AudioSectionMessage('offline', client(), 'output'), {
    Title: 'Client Offline',
    Body: 'Audio outputs are reported while the client is connected.',
  });
  assert.equal(Lib.AudioDirectionTitle('input'), 'Audio Inputs');
  assert.equal(Lib.AudioDirectionTitle('output'), 'Audio Outputs');
});

test('platform labels', () => {
  assert.equal(Lib.AudioPlatformLabel('darwin'), 'macOS');
  assert.equal(Lib.AudioPlatformLabel('win32'), 'Windows');
  assert.equal(Lib.AudioPlatformLabel('linux'), 'Linux');
  assert.equal(Lib.AudioPlatformLabel('sunos'), 'sunos');
  assert.equal(Lib.AudioPlatformLabel(null, '  '), "this client's operating system");
});

test('summaries, sample rates and the input/output split', () => {
  assert.equal(Lib.AudioEndpointSummary(endpoint()), 'Apple Inc. · Built-in · 2 ch · 48 kHz');
  assert.equal(
    Lib.AudioEndpointSummary(
      endpoint({ Manufacturer: null, Transport: 'unknown', Channels: null, SampleRate: 44100 })
    ),
    '44.1 kHz'
  );
  assert.equal(
    Lib.AudioEndpointSummary(
      endpoint({ Manufacturer: null, Transport: null, Channels: null, SampleRate: null })
    ),
    ''
  );
  assert.equal(Lib.FormatSampleRate(null), null);
  const all = [endpoint(), endpoint({ EndpointID: 'mic', Direction: 'input' })];
  assert.deepEqual(
    Lib.EndpointsFor(all, 'output').map((e) => e.EndpointID),
    ['coreaudio:output:apple-inc:macbook-pro-speakers']
  );
  assert.deepEqual(
    Lib.EndpointsFor(all, 'input').map((e) => e.EndpointID),
    ['mic']
  );
});

test('a control is offered only where the platform can reach it', () => {
  const can = (o, caps, kind) => Lib.CanControlAudio(endpoint(o), caps, kind);
  assert.equal(can({}, MAC_CAPS, 'Volume'), true);
  assert.equal(can({ IsDefault: false }, MAC_CAPS, 'Volume'), false, 'macOS: default only');
  assert.equal(can({ Direction: 'input' }, MAC_CAPS, 'Mute'), false, 'macOS: no input mute');
  assert.equal(can({ IsDefault: false }, FULL_CAPS, 'Mute'), true);
  assert.equal(can({ IsConnected: false }, FULL_CAPS, 'Volume'), false);
  assert.equal(can({}, null, 'Volume'), false);
});

test('the critical badge reflects every endpoint state', () => {
  const badge = (o) => Lib.AudioEndpointBadge(endpoint(o));
  assert.equal(badge({}).State, 'plain');
  assert.deepEqual(
    [badge({ IsCritical: true }).State, badge({ IsCritical: true }).Icon],
    ['healthy', 'bi-check-circle']
  );
  assert.equal(
    badge({ IsCritical: true, Issues: [{ Kind: 'muted', Message: 'Muted' }] }).Label,
    'Changed'
  );
  assert.equal(badge({ IsCritical: true, IsConnected: false, Missing: true }).Label, 'Missing');
  assert.equal(badge({ IsCritical: true, IsConnected: false }).State, 'unreported');
});

test('the render key ignores levels and mute, so a refresh never rebuilds under a drag', () => {
  const key = (c, state = 'ok', direction = 'output') => Lib.AudioRenderKey(c, state, direction);
  const base = key(client());
  assert.equal(key(client({}, { Endpoints: [endpoint({ Volume: 90, Muted: true })] })), base);
  assert.notEqual(key(client({}, { Endpoints: [endpoint({ IsDefault: false })] })), base);
  assert.notEqual(key(client({}, { Endpoints: [endpoint({ Volume: null })] })), base);
  assert.notEqual(
    key(client({}, { Endpoints: [endpoint({ Critical: { EndpointID: 'x' } })] })),
    base
  );
  // Ticking a condition is patched in place: only a row's supportedness counts.
  const ticked = (Critical) =>
    key(client({}, { Endpoints: [endpoint({ IsCritical: true, Critical })] }));
  assert.equal(ticked(critical()), ticked(critical({ RequireDefault: false, MinVolume: 40 })));
  assert.match(key(client({ Version: '3.0.0' }), 'outdated'), /::outdated::/);
  assert.match(key(client({ AudioDevices: undefined }), 'waiting'), /::waiting::$/);
});

test('each section keys only its own direction, so a new input never rebuilds the outputs', () => {
  const mic = endpoint({ EndpointID: 'mic', Direction: 'input', Name: 'Mic' });
  const before = client();
  const after = client({}, { Endpoints: [endpoint(), mic] });
  assert.equal(
    Lib.AudioRenderKey(before, 'ok', 'output'),
    Lib.AudioRenderKey(after, 'ok', 'output')
  );
  assert.notEqual(
    Lib.AudioRenderKey(before, 'ok', 'input'),
    Lib.AudioRenderKey(after, 'ok', 'input')
  );
  // The two sections never share a key, even for a message state.
  assert.notEqual(
    Lib.AudioRenderKey(before, 'waiting', 'input'),
    Lib.AudioRenderKey(before, 'waiting', 'output')
  );
});

test('the conditions form parses into a request, or says what is wrong', () => {
  const fields = {
    RequireDefault: true,
    RequireUnmuted: false,
    CheckChannels: true,
    CheckSampleRate: false,
    MinVolume: ' 80 ',
    MaxVolume: '',
  };
  assert.deepEqual(Lib.ParseAudioRuleFields('e', fields), {
    Payload: {
      EndpointID: 'e',
      RequireDefault: true,
      RequireUnmuted: false,
      CheckChannels: true,
      CheckSampleRate: false,
      MinVolume: 80,
      MaxVolume: null,
    },
  });
  assert.match(
    Lib.ParseAudioRuleFields('e', { ...fields, MinVolume: '120' }).Error,
    /Minimum level/
  );
  assert.match(
    Lib.ParseAudioRuleFields('e', { ...fields, MaxVolume: 'loud' }).Error,
    /Maximum level/
  );
  assert.match(
    Lib.ParseAudioRuleFields('e', { ...fields, MaxVolume: '10' }).Error,
    /cannot be above/
  );
  assert.equal(Lib.ParseLevelInput('49.6'), 50);
  assert.equal(Lib.ParseLevelInput(150), 100);
  assert.equal(Lib.ParseLevelInput(-1), 0);
  assert.equal(Lib.ParseLevelInput('x'), null);
});

test('condition rows read key-value style, with what the device reports now', () => {
  const rows = Lib.AudioConditionRows(
    endpoint({ IsCritical: true, Critical: critical({ MinVolume: 20 }) }),
    MAC_CAPS
  );
  assert.deepEqual(
    rows.map((r) => [r.Field, r.Label, r.Value, r.Supported, r.Checked, r.Bound]),
    [
      ['RequireDefault', 'Is default output', 'Yes', true, true, null],
      ['CheckChannels', 'Channels', '2', true, true, null],
      ['CheckSampleRate', 'Sample rate', '48 kHz', true, true, null],
      ['RequireUnmuted', 'Is muted', 'No', true, false, null],
      ['MinVolume', 'Minimum level', '31%', true, true, 20],
      ['MaxVolume', 'Maximum level', '31%', true, false, null],
    ]
  );
  assert.equal(
    Lib.AudioConditionRows(
      endpoint({ Direction: 'input', IsDefault: false, IsCritical: true, Critical: critical() }),
      MAC_CAPS
    )[0].Label,
    'Is default input'
  );
  assert.deepEqual(Lib.AudioConditionRows(endpoint(), MAC_CAPS), [], 'not critical: no table');
});

test('a condition the device cannot be held to reads Unsupported, unless already set', () => {
  const row = (o, caps, field) =>
    Lib.AudioConditionRows(endpoint({ IsCritical: true, ...o }), caps).find(
      (r) => r.Field === field
    );
  const linux = {
    Critical: critical({ RequireDefault: false, Channels: null }),
    Volume: null,
    Muted: null,
  };
  for (const field of ['RequireDefault', 'CheckChannels', 'RequireUnmuted', 'MinVolume']) {
    assert.deepEqual(
      [row(linux, ALSA_CAPS, field).Value, row(linux, ALSA_CAPS, field).Supported],
      ['Unsupported', false],
      field
    );
  }
  // Set before the platform lost it: still shown, so it can be cleared.
  const set = {
    Critical: critical({ RequireUnmuted: true, MaxVolume: 90 }),
    Volume: null,
    Muted: null,
  };
  assert.equal(row(set, ALSA_CAPS, 'RequireUnmuted').Supported, true);
  assert.equal(row(set, ALSA_CAPS, 'RequireUnmuted').Value, '-');
  assert.equal(row(set, ALSA_CAPS, 'MaxVolume').Bound, 90);
  // Not connected: judged by what the platform promises, values unknown.
  const away = {
    IsConnected: false,
    Missing: true,
    Volume: null,
    Muted: null,
    Critical: critical(),
  };
  assert.equal(row(away, FULL_CAPS, 'RequireDefault').Value, '-');
  assert.equal(row(away, FULL_CAPS, 'MinVolume').Supported, true);
  assert.equal(row(away, MAC_CAPS, 'RequireUnmuted').Supported, true);
  assert.equal(
    row({ ...away, Direction: 'input' }, MAC_CAPS, 'RequireUnmuted').Supported,
    false,
    'macOS has no input mute at all'
  );
  assert.equal(row({ ...away, Channels: null }, MAC_CAPS, 'CheckChannels').Value, '-');
  assert.equal(row({ ...away, SampleRate: null }, MAC_CAPS, 'CheckSampleRate').Value, '-');
});

test('a condition that is not met is flagged on its own row', () => {
  const rows = (o) =>
    Object.fromEntries(
      Lib.AudioConditionRows(endpoint({ IsCritical: true, ...o }), FULL_CAPS).map((r) => [
        r.Field,
        r.Failing,
      ])
    );
  const low = rows({
    Volume: 10,
    Critical: critical({ MinVolume: 50, MaxVolume: 90 }),
    Issues: [{ Kind: 'volume', Message: 'Level is 10% (expected 50–90%)' }],
  });
  assert.equal(low.MinVolume, 'Level is 10% (expected 50–90%)');
  assert.equal(low.MaxVolume, null);
  const high = rows({
    Volume: 95,
    Critical: critical({ MinVolume: 50, MaxVolume: 90 }),
    Issues: [{ Kind: 'volume', Message: 'too loud' }],
  });
  assert.deepEqual([high.MinVolume, high.MaxVolume], [null, 'too loud']);
  const changed = rows({
    IsDefault: false,
    Critical: critical({ RequireUnmuted: true }),
    Issues: [
      { Kind: 'not_default', Message: 'No longer the default output' },
      { Kind: 'channels', Message: '2 channels (expected 64)' },
      { Kind: 'sample_rate', Message: 'rate' },
      { Kind: 'muted', Message: 'Muted' },
    ],
  });
  assert.equal(changed.RequireDefault, 'No longer the default output');
  assert.equal(changed.CheckChannels, '2 channels (expected 64)');
  assert.equal(changed.CheckSampleRate, 'rate');
  assert.equal(changed.RequireUnmuted, 'Muted');
  assert.equal(rows({ Critical: critical() }).RequireDefault, null);
});

test('timeline live state never paints what was not observed', () => {
  const live = (o, online = true) =>
    Lib.AudioTimelineLiveState(endpoint({ IsCritical: true, ...o }), online);
  assert.deepEqual(live({}, false), { State: 'IDLE', Label: 'Idle' });
  assert.deepEqual(live({}), { State: 'ONLINE', Label: 'Connected' });
  assert.deepEqual(live({ IsConnected: false, Missing: true }), {
    State: 'OFFLINE',
    Label: 'Missing',
  });
  assert.deepEqual(live({ IsConnected: false }), { State: 'IDLE', Label: 'Not Reported' });
  assert.deepEqual(
    live({ Issues: [{ Message: 'Muted' }, { Message: '2 channels (expected 64)' }] }),
    { State: 'DEGRADED', Label: 'Muted; 2 channels (expected 64)' }
  );
});

test('IsVersionAtLeast compares numerically and fails closed', () => {
  assert.equal(Lib.IsVersionAtLeast('3.21.0', [3, 21, 0]), true);
  assert.equal(Lib.IsVersionAtLeast('3.100.0', [3, 21, 0]), true);
  assert.equal(Lib.IsVersionAtLeast('3.9.9', [3, 21, 0]), false);
  assert.equal(Lib.IsVersionAtLeast(undefined, [3, 21, 0]), false);
});
