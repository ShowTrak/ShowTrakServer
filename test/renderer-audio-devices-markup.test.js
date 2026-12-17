const test = require('node:test');
const assert = require('node:assert/strict');

// The Audio Inputs and Audio Outputs sections of the client info modal: the
// markup client-info-audio.ts builds, a pure string function tested as such.
// The decisions behind it (lib/audio-devices.ts) are tested in
// renderer-audio-devices.test.js, its DOM behaviour in
// renderer-audio-devices-dom.test.js.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const {
  FULL_CAPS,
  ALSA_CAPS,
  endpoint,
  client,
  critical,
} = require('../test-support/renderer-audio-fixtures');

// --- client-info-audio.ts: markup ----------------------------------------------

global.$ = () => ({});
const Audio = require('../dist-test/UI/js/app/client-info-audio.js');

test('an outdated client gets one "unsupported" card per section and nothing else', () => {
  const outdated = client({ Version: '3.20.0' });
  const inputs = Audio.BuildAudioSectionHtml(outdated, 'outdated', 'input');
  const outputs = Audio.BuildAudioSectionHtml(outdated, 'outdated', 'output');
  assert.match(inputs, /Audio Inputs Unsupported/);
  assert.match(outputs, /Audio Outputs Unsupported/);
  for (const html of [inputs, outputs]) {
    assert.match(html, /3\.21\.0 or later/);
    assert.doesNotMatch(html, /SHOWTRAK_AUDIO_CARD|SHOWTRAK_AUDIO_LEVEL/);
  }
});

test('waiting and unsupported states render their message alone, in each section', () => {
  assert.match(
    Audio.BuildAudioSectionHtml(client(), 'waiting', 'input'),
    /Waiting for Audio Inputs/
  );
  assert.match(
    Audio.BuildAudioSectionHtml(client(), 'waiting', 'output'),
    /Waiting for Audio Outputs/
  );
  const unsupported = client(
    {},
    { Status: { State: 'unsupported', Message: 'No audio stack', Platform: 'linux' } }
  );
  for (const direction of ['input', 'output']) {
    const html = Audio.BuildAudioSectionHtml(unsupported, 'unsupported', direction);
    assert.match(html, /Not Available/);
    assert.match(html, /No audio stack/);
    assert.doesNotMatch(html, /SHOWTRAK_AUDIO_CARD/);
  }
});

test('each section lists only its own direction, with no notes about the platform', () => {
  const both = client(
    {},
    {
      Status: {
        State: 'ok',
        Message: 'pactl is not installed',
        Platform: 'darwin',
        Backend: 'coreaudio',
      },
      Endpoints: [
        endpoint(),
        endpoint({
          EndpointID: 'mic',
          Direction: 'input',
          Name: 'Mic',
          IsDefault: false,
          Volume: null,
        }),
      ],
    }
  );
  const outputs = Audio.BuildAudioSectionHtml(both, 'ok', 'output');
  const inputs = Audio.BuildAudioSectionHtml(both, 'ok', 'input');
  for (const html of [outputs, inputs]) {
    assert.doesNotMatch(html, /Read via|pactl is not installed|Not available on|only exposes/);
  }
  // Default output: slider + mute, and only output cards.
  assert.match(outputs, /SHOWTRAK_AUDIO_DEFAULT_BADGE/);
  assert.match(outputs, /MacBook Pro Speakers/);
  assert.doesNotMatch(outputs, />Mic</);
  assert.match(outputs, /class="form-range SHOWTRAK_AUDIO_LEVEL"[^>]*value="31"/);
  assert.match(outputs, /SHOWTRAK_AUDIO_MUTE/);
  // Non-default input on macOS: no controls, and nothing saying why.
  assert.match(inputs, />Mic</);
  assert.doesNotMatch(inputs, /MacBook Pro Speakers/);
  assert.doesNotMatch(
    inputs,
    /SHOWTRAK_AUDIO_LEVEL|SHOWTRAK_AUDIO_MUTE|<small class="d-block text-light/
  );
});

test('a card titles like a display card: no icon, title and subtitle left-aligned', () => {
  const html = Audio.BuildAudioSectionHtml(client(), 'ok', 'output');
  assert.doesNotMatch(html, /bi-(speaker|mic)\b|SHOWTRAK_AUDIO_ICON/);
  assert.match(
    html,
    /<div class="SHOWTRAK_AUDIO_TITLE text-start">\s*<h6 class="mb-0">MacBook Pro Speakers/
  );
  assert.match(
    html,
    /<small class="text-light d-block mb-0 text-start">Apple Inc\. · Built-in · 2 ch · 48 kHz<\/small>/
  );
});

test('an empty direction says so in its own section in the ok state', () => {
  const outputsOnly = client({}, { Endpoints: [endpoint()] });
  const inputs = Audio.BuildAudioSectionHtml(outputsOnly, 'ok', 'input');
  assert.match(inputs, /No Audio Inputs/);
  assert.match(inputs, /reports no audio inputs/);
  assert.doesNotMatch(Audio.BuildAudioSectionHtml(outputsOnly, 'ok', 'output'), /No Audio/);
});

test('names and messages are escaped, ids are URI-encoded', () => {
  const html = Audio.BuildAudioSectionHtml(
    client(
      {},
      {
        Endpoints: [
          endpoint({
            EndpointID: 'pulse:output:"><img src=x>',
            Name: '<script>alert(1)</script>',
            IsCritical: true,
            Issues: [{ Kind: 'muted', Message: '<b>Muted</b>' }],
            Critical: {
              EndpointID: 'x',
              Channels: 2,
              SampleRate: 48000,
              RequireDefault: true,
              RequireUnmuted: true,
              MinVolume: null,
              MaxVolume: null,
            },
          }),
        ],
      }
    ),
    'ok',
    'output'
  );
  assert.doesNotMatch(html, /<script>|<img|<b>Muted/);
  assert.match(html, /data-endpoint="pulse%3Aoutput%3A%22%3E%3Cimg%20src%3Dx%3E"/);
});

test('a critical endpoint gets a conditions table, with unsupported rows saying so', () => {
  const html = Audio.BuildAudioSectionHtml(
    client(
      {},
      {
        Capabilities: ALSA_CAPS,
        Status: { State: 'ok', Platform: 'linux', Backend: 'alsa' },
        Endpoints: [
          endpoint({
            EndpointID: 'dvs',
            Name: 'DVS',
            IsCritical: true,
            Critical: critical({ Channels: 64, RequireDefault: false, MinVolume: 80 }),
            Channels: 64,
            Volume: null,
            Muted: null,
            IsDefault: false,
          }),
        ],
      }
    ),
    'ok',
    'output'
  );
  assert.match(html, /<table class="SHOWTRAK_AUDIO_CONDITIONS" data-endpoint="dvs">/);
  assert.doesNotMatch(html, /<details|Save Conditions|SHOWTRAK_AUDIO_RULES/);
  const row = (field) => new RegExp(`<tr data-cond="${field}"[\\s\\S]*?</tr>`).exec(html)[0];
  // Unsupported: the value says so and there is nothing to tick.
  assert.match(row('RequireDefault'), /Is default output/);
  assert.match(row('RequireDefault'), /is-unsupported/);
  assert.match(row('RequireDefault'), />Unsupported</);
  assert.doesNotMatch(row('RequireDefault'), /type="checkbox"/);
  assert.match(row('RequireUnmuted'), />Unsupported</);
  // Set while the platform could not report it: kept, with its tick, so it can be cleared.
  assert.match(row('CheckChannels'), />64</);
  assert.match(row('CheckChannels'), /type="checkbox"[^>]*data-rule="CheckChannels"\s+checked/);
  assert.match(row('MinVolume'), /type="number"[^>]*data-rule="MinVolume"[^>]*value="80"/);
  assert.match(row('MinVolume'), /data-rule="MinVolume"\s+checked/);
  assert.match(row('MaxVolume'), />Unsupported</);
});

test('a failing condition row is marked and explains itself', () => {
  const html = Audio.BuildAudioSectionHtml(
    client(
      {},
      {
        Endpoints: [
          endpoint({
            IsCritical: true,
            Critical: critical({ MinVolume: 50 }),
            Issues: [{ Kind: 'volume', Message: 'Level is 31% (expected at least 50%)' }],
          }),
        ],
      }
    ),
    'ok',
    'output'
  );
  assert.match(
    html,
    /<tr data-cond="MinVolume" class=" is-failing"\s+title="Level is 31% \(expected at least 50%\)">/
  );
  assert.match(html, /<tr data-cond="MaxVolume" class=" "/);
  // An unset bound offers the current level as its hint.
  assert.match(html, /data-rule="MaxVolume"\s+value="" placeholder="31"\s+data-current="31"/);
});

test('a missing critical endpoint shows its baseline and the red badge, without controls', () => {
  const html = Audio.BuildAudioSectionHtml(
    client(
      {},
      {
        Endpoints: [
          endpoint({
            IsConnected: false,
            Missing: true,
            IsCritical: true,
            IsDefault: false,
            Channels: null,
            SampleRate: null,
            Volume: null,
            Muted: null,
            Issues: [{ Kind: 'missing', Message: 'MacBook Pro Speakers is not connected' }],
            Critical: {
              EndpointID: 'x',
              Channels: null,
              SampleRate: null,
              RequireDefault: false,
              RequireUnmuted: false,
              MinVolume: null,
              MaxVolume: null,
            },
          }),
        ],
      }
    ),
    'ok',
    'output'
  );
  assert.match(html, /is-disconnected-critical/);
  assert.match(html, /Not connected/);
  assert.match(html, /SHOWTRAK_AUDIO_CONDITIONS/);
  assert.match(html, /<span class="SHOWTRAK_AUDIO_COND_VALUE">-<\/span>/);
  assert.doesNotMatch(html, /SHOWTRAK_AUDIO_LEVEL"/);
  // Level stays supported: macOS can read the default output's level once it is back.
  assert.match(html, /data-rule="MinVolume"\s+value="" placeholder=""/);
});

test('offline and error states keep the critical baselines visible below the message', () => {
  const missing = endpoint({ IsConnected: false, IsCritical: true, Volume: null, Muted: null });
  const offlineClient = client({ Online: false }, { Endpoints: [missing] });
  const offline = Audio.BuildAudioSectionHtml(offlineClient, 'offline', 'output');
  assert.match(offline, /Client Offline/);
  assert.match(offline, /Not reported yet/);
  // The inputs section has no baselines: just the message, no "no inputs" finding.
  const offlineInputs = Audio.BuildAudioSectionHtml(offlineClient, 'offline', 'input');
  assert.match(offlineInputs, /Audio inputs are reported while the client is connected/);
  assert.doesNotMatch(offlineInputs, /SHOWTRAK_AUDIO_CARD|No Audio Inputs/);
  const error = Audio.BuildAudioSectionHtml(
    client({}, { Status: { State: 'error', Message: 'boom' }, Endpoints: [] }),
    'error',
    'input'
  );
  assert.match(error, /bg-danger/);
  assert.match(error, /boom/);
  assert.doesNotMatch(error, /No Audio Inputs/);
});

test('a device without a software level draws no slider, and no note', () => {
  const html = Audio.BuildAudioSectionHtml(
    client({}, { Capabilities: FULL_CAPS, Endpoints: [endpoint({ Volume: null, Muted: null })] }),
    'ok',
    'output'
  );
  assert.doesNotMatch(html, /SHOWTRAK_AUDIO_LEVEL_ROW|SHOWTRAK_AUDIO_MUTE|software level/);
});
