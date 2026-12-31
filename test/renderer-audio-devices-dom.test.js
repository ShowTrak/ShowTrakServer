const test = require('node:test');
const assert = require('node:assert/strict');

// The Audio Inputs and Audio Outputs sections of the client info modal: how
// client-info-audio.ts renders the sections into the page, patches levels and
// conditions in place, and wires the controls. Tested through a small recording
// jQuery fake that answers only the call shapes it uses (no jsdom, by decision;
// test-support/renderer-audio-jquery-fake.js). The markup itself is tested in
// renderer-audio-devices-markup.test.js.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const { endpoint, client, critical } = require('../test-support/renderer-audio-fixtures');
const { node, installDom } = require('../test-support/renderer-audio-jquery-fake');

global.$ = () => ({});
const Audio = require('../dist-test/UI/js/app/client-info-audio.js');

// --- client-info-audio.ts: DOM behaviour (recording jQuery fake) -----------------

const SPEAKERS = 'coreaudio:output:apple-inc:macbook-pro-speakers';
const enc = encodeURIComponent;

test('RenderClientInfoAudio rebuilds on a structural change and patches levels otherwise', () => {
  const list = node();
  const inputs = node();
  installDom({
    '#SHOWTRAK_CLIENT_INFO_AUDIO_OUTPUTS': list,
    '#SHOWTRAK_CLIENT_INFO_AUDIO_INPUTS': inputs,
  });
  Audio.RenderClientInfoAudio(client());
  assert.match(list.htmlValue, /MacBook Pro Speakers/);
  assert.match(inputs.htmlValue, /No Audio Inputs/);
  const firstKey = list.attrs['data-render-key'];

  // Same structure, new level: patched in place, not rebuilt.
  const slider = node({ value: '31' });
  const label = node();
  const icon = node();
  const mute = node({ children: { i: icon } });
  list.children[`.SHOWTRAK_AUDIO_CARD[data-endpoint="${enc(SPEAKERS)}"]`] = node({
    children: {
      '.SHOWTRAK_AUDIO_LEVEL': slider,
      '.SHOWTRAK_AUDIO_LEVEL_VALUE': label,
      '.SHOWTRAK_AUDIO_MUTE': mute,
    },
  });
  list.htmlValue = null;
  Audio.RenderClientInfoAudio(client({}, { Endpoints: [endpoint({ Volume: 64, Muted: true })] }));
  assert.equal(list.htmlValue, null, 'not rebuilt');
  assert.equal(list.attrs['data-render-key'], firstKey);
  assert.equal(slider.value, '64');
  assert.equal(label.textValue, '64%');
  assert.equal(mute.classes.has('is-muted'), true);
  assert.equal(mute.attrs['data-muted'], '1');
  assert.equal(mute.attrs.title, 'Unmute');
  assert.equal(icon.attrs.class, 'bi bi-volume-mute');

  // Unmuting flips it back.
  Audio.RenderClientInfoAudio(client({}, { Endpoints: [endpoint({ Volume: 64, Muted: false })] }));
  assert.equal(mute.classes.has('is-muted'), false);
  assert.equal(icon.attrs.class, 'bi bi-volume-up');

  // A new input rebuilds the inputs section and leaves the outputs alone.
  inputs.htmlValue = null;
  Audio.RenderClientInfoAudio(
    client({}, { Endpoints: [endpoint(), endpoint({ EndpointID: 'mic', Direction: 'input' })] })
  );
  assert.equal(list.htmlValue, null, 'outputs not rebuilt');
  assert.match(inputs.htmlValue, /SHOWTRAK_AUDIO_CARD/);
});

test('a client that has not reported yet says so in both sections, until they are cleared', () => {
  const outputs = node();
  const inputs = node();
  installDom({
    '#SHOWTRAK_CLIENT_INFO_AUDIO_OUTPUTS': outputs,
    '#SHOWTRAK_CLIENT_INFO_AUDIO_INPUTS': inputs,
  });
  Audio.RenderClientInfoAudio(client({ AudioDevices: null }));
  assert.match(inputs.htmlValue, /Waiting for Audio Inputs/);
  assert.match(outputs.htmlValue, /Waiting for Audio Outputs/);

  Audio.ClearClientInfoAudio();
  for (const list of [inputs, outputs]) {
    assert.equal(list.htmlValue, '');
    assert.equal(list.attrs['data-render-key'], '');
  }
});

test('PatchAudioLevels leaves a slider alone while the operator is holding it', () => {
  const slider = node({ value: '10', focused: true });
  const dragging = node({ value: '20', attrs: { 'data-dragging': '1' } });
  const list = node({
    children: {
      [`.SHOWTRAK_AUDIO_CARD[data-endpoint="${enc('a')}"]`]: node({
        children: { '.SHOWTRAK_AUDIO_LEVEL': slider },
      }),
      [`.SHOWTRAK_AUDIO_CARD[data-endpoint="${enc('b')}"]`]: node({
        children: { '.SHOWTRAK_AUDIO_LEVEL': dragging },
      }),
    },
  });
  installDom({});
  Audio.PatchAudioLevels(
    list,
    client(
      {},
      {
        Endpoints: [
          endpoint({ EndpointID: 'a', Volume: 90 }),
          endpoint({ EndpointID: 'b', Volume: 90 }),
          endpoint({ EndpointID: 'gone' }),
        ],
      }
    )
  );
  assert.equal(slider.value, '10');
  assert.equal(dragging.value, '20');
  // A client without audio patches nothing.
  Audio.PatchAudioLevels(list, { UUID: 'x' });
});

test('PatchAudioLevels patches ticks, readings and bounds, but not a bound being typed', () => {
  const row = (children) => node({ children });
  const check = () => node();
  const value = node();
  const muted = row({ 'input[type="checkbox"]': check(), '.SHOWTRAK_AUDIO_COND_VALUE': value });
  const minNumber = node({ value: '5' });
  const typing = node({ value: '9', focused: true });
  const min = row({ 'input[type="checkbox"]': check(), 'input[type="number"]': minNumber });
  const max = row({ 'input[type="checkbox"]': check(), 'input[type="number"]': typing });
  const card = node({
    children: {
      '[data-cond="RequireUnmuted"]': muted,
      '[data-cond="MinVolume"]': min,
      '[data-cond="MaxVolume"]': max,
      // RequireDefault/Channels/SampleRate rows absent: skipped.
    },
  });
  const list = node({
    children: { [`.SHOWTRAK_AUDIO_CARD[data-endpoint="${enc(SPEAKERS)}"]`]: card },
  });
  installDom({});
  Audio.PatchAudioLevels(
    list,
    client(
      {},
      {
        Endpoints: [
          endpoint({
            Muted: true,
            Volume: 44,
            IsCritical: true,
            Critical: critical({ RequireUnmuted: true, MinVolume: 30, MaxVolume: 80 }),
          }),
        ],
      }
    )
  );
  assert.equal(muted.children['input[type="checkbox"]'].checked, true);
  assert.equal(value.textValue, 'Yes');
  assert.equal(min.children['input[type="checkbox"]'].checked, true);
  assert.equal(minNumber.value, '30');
  assert.equal(minNumber.attrs['data-current'], '44');
  assert.equal(minNumber.attrs.placeholder, '44');
  assert.equal(typing.value, '9', 'the operator is typing here');

  // A bound row without its input (Unsupported) is left alone; cleared bounds empty.
  delete min.children['input[type="number"]'];
  Audio.PatchAudioLevels(
    list,
    client(
      {},
      {
        Endpoints: [
          endpoint({ Volume: null, IsCritical: true, Critical: critical({ MaxVolume: null }) }),
        ],
      }
    )
  );
  assert.equal(max.children['input[type="checkbox"]'].checked, false);
  assert.equal(typing.attrs['data-current'], '');
  typing.focused = false;
  Audio.PatchAudioLevels(
    list,
    client({}, { Endpoints: [endpoint({ IsCritical: true, Critical: critical() })] })
  );
  assert.equal(typing.value, '');
});

function bindHarness({ api = {}, uuid = 'c1' } = {}) {
  const list = node();
  // Both sections share one delegated binding.
  installDom({ ['#SHOWTRAK_CLIENT_INFO_AUDIO_INPUTS, #SHOWTRAK_CLIENT_INFO_AUDIO_OUTPUTS']: list });
  const calls = [];
  const notes = [];
  let refreshes = 0;
  global.window = {
    API: {
      MarkClientAudioDeviceCritical: async (...a) => (
        calls.push(['Mark', ...a]),
        api.mark || [null, true]
      ),
      RemoveClientAudioDeviceCritical: async (...a) => (
        calls.push(['Remove', ...a]),
        api.remove || [null, true]
      ),
      SetClientAudioLevel: async (...a) => (calls.push(['Set', ...a]), api.set || [null, true]),
    },
  };
  Audio.BindClientInfoAudioHandlers(
    () => uuid,
    async () => {
      refreshes += 1;
    },
    (message, type) => notes.push([message, type])
  );
  const handler = (evt, sel) => list.handlers.find((h) => h.evt === evt && h.sel === sel).fn;
  return { list, calls, notes, handler, refreshes: () => refreshes };
}

test('the critical toggle marks or unmarks and refreshes', async () => {
  const H = bindHarness();
  const toggle = H.handler('click.client-audio', '.SHOWTRAK_TOGGLE_CRITICAL_AUDIO');
  await toggle.call(node({ attrs: { 'data-endpoint': enc(SPEAKERS), 'data-critical': '0' } }));
  assert.deepEqual(H.calls[0], ['Mark', 'c1', { EndpointID: SPEAKERS }]);
  await toggle.call(node({ attrs: { 'data-endpoint': enc(SPEAKERS), 'data-critical': '1' } }));
  assert.deepEqual(H.calls[1], ['Remove', 'c1', SPEAKERS]);
  assert.equal(H.refreshes(), 2);
  assert.deepEqual(
    H.notes.map((n) => n[1]),
    ['success', 'success']
  );
});

test('the critical toggle reports a refusal and ignores a click without an id', async () => {
  const H = bindHarness({
    api: { mark: ['That audio device is not connected to this client', null] },
  });
  const toggle = H.handler('click.client-audio', '.SHOWTRAK_TOGGLE_CRITICAL_AUDIO');
  await toggle.call(node({ attrs: { 'data-endpoint': 'x', 'data-critical': '0' } }));
  assert.deepEqual(H.notes, [['That audio device is not connected to this client', 'error']]);
  await toggle.call(node({ attrs: {} }));
  assert.equal(H.calls.length, 1);
  assert.equal(H.refreshes(), 0);
});

/**
 * A conditions table as the change handler sees it. `state` maps each field to
 * a tick (or, for the level bounds, `{ checked, value, current }`); a field left
 * out is an Unsupported row with no inputs.
 */
function conditionsTable(state, endpointId = 'dvs') {
  const table = node({ attrs: { 'data-endpoint': enc(endpointId) } });
  const list = node();
  table.closestMap['[data-render-key]'] = list;
  const inputs = {};
  for (const [field, value] of Object.entries(state)) {
    const bound = typeof value === 'object';
    const row = node();
    const check = node({ attrs: { type: 'checkbox', 'data-rule': field } });
    check.checked = bound ? value.checked : value;
    row.children['input[type="checkbox"]'] = check;
    table.children[`input[type="checkbox"][data-rule="${field}"]`] = check;
    inputs[field] = { check, row };
    if (bound) {
      const number = node({
        attrs: { type: 'number', 'data-rule': field, 'data-current': value.current ?? '' },
        value: value.value,
      });
      row.children['input[type="number"]'] = number;
      table.children[`input[type="number"][data-rule="${field}"]`] = number;
      inputs[field].number = number;
    }
    for (const input of [check, inputs[field].number].filter(Boolean)) {
      input.closestMap['.SHOWTRAK_AUDIO_CONDITIONS'] = table;
      input.closestMap['[data-cond]'] = row;
    }
  }
  return { table, list, inputs };
}

const FULL_FORM = () => ({
  RequireDefault: true,
  CheckChannels: true,
  CheckSampleRate: false,
  RequireUnmuted: false,
  MinVolume: { checked: true, value: '20', current: '31' },
  MaxVolume: { checked: false, value: '', current: '31' },
});

test('ticking a condition saves the whole table at once', async () => {
  const H = bindHarness();
  const change = H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input');
  const T = conditionsTable(FULL_FORM());
  await change.call(T.inputs.RequireDefault.check);
  assert.deepEqual(H.calls, [
    [
      'Mark',
      'c1',
      {
        EndpointID: 'dvs',
        RequireDefault: true,
        RequireUnmuted: false,
        CheckChannels: true,
        CheckSampleRate: false,
        MinVolume: 20,
        MaxVolume: null,
      },
    ],
  ]);
  assert.equal(H.refreshes(), 1);
  assert.deepEqual(H.notes, [], 'no toast for a routine save');
});

test('an Unsupported row (no tick) saves as not monitored', async () => {
  const H = bindHarness();
  const T = conditionsTable({ CheckChannels: true });
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input').call(
    T.inputs.CheckChannels.check
  );
  assert.deepEqual(H.calls[0][2], {
    EndpointID: 'dvs',
    RequireDefault: false,
    RequireUnmuted: false,
    CheckChannels: true,
    CheckSampleRate: false,
    MinVolume: null,
    MaxVolume: null,
  });
});

test('ticking a level bound starts it at the current level; unticking clears it', async () => {
  const H = bindHarness();
  const change = H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input');
  const T = conditionsTable(FULL_FORM());
  T.inputs.MaxVolume.check.checked = true;
  await change.call(T.inputs.MaxVolume.check);
  assert.equal(T.inputs.MaxVolume.number.value, '31');
  assert.equal(H.calls.at(-1)[2].MaxVolume, 31);

  // No level reported: the widest bound, so ticking alone never raises an alert.
  T.inputs.MaxVolume.number.value = '';
  T.inputs.MaxVolume.number.attrs['data-current'] = '';
  await change.call(T.inputs.MaxVolume.check);
  assert.equal(H.calls.at(-1)[2].MaxVolume, 100);
  T.inputs.MinVolume.number.value = '';
  T.inputs.MinVolume.number.attrs['data-current'] = '';
  await change.call(T.inputs.MinVolume.check);
  assert.equal(H.calls.at(-1)[2].MinVolume, 0);

  T.inputs.MinVolume.check.checked = false;
  await change.call(T.inputs.MinVolume.check);
  assert.equal(T.inputs.MinVolume.number.value, '');
  assert.equal(H.calls.at(-1)[2].MinVolume, null);
});

test('typing a level bound ticks it; clearing it unticks', async () => {
  const H = bindHarness();
  const change = H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input');
  const T = conditionsTable(FULL_FORM());
  T.inputs.MaxVolume.number.value = '90';
  await change.call(T.inputs.MaxVolume.number);
  assert.equal(T.inputs.MaxVolume.check.checked, true);
  assert.equal(H.calls.at(-1)[2].MaxVolume, 90);
  T.inputs.MaxVolume.number.value = ' ';
  await change.call(T.inputs.MaxVolume.number);
  assert.equal(T.inputs.MaxVolume.check.checked, false);
  assert.equal(H.calls.at(-1)[2].MaxVolume, null);
});

test('a bad bound never leaves the renderer and the saved state is put back', async () => {
  const H = bindHarness();
  const T = conditionsTable(FULL_FORM());
  T.list.attrs['data-render-key'] = 'k';
  T.inputs.MaxVolume.number.value = '10';
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input').call(
    T.inputs.MaxVolume.number
  );
  assert.equal(H.calls.length, 0, 'crossed bounds never leave the renderer');
  assert.match(H.notes.at(-1)[0], /cannot be above/);
  assert.equal(T.list.attrs['data-render-key'], '', 'forces a rebuild from what is saved');
  assert.equal(H.refreshes(), 1);
});

test('a refused save is reported and the saved state is put back', async () => {
  const H = bindHarness({ api: { mark: ['Failed to save critical audio device', null] } });
  const T = conditionsTable(FULL_FORM());
  T.list.attrs['data-render-key'] = 'k';
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input').call(
    T.inputs.CheckChannels.check
  );
  assert.deepEqual(H.notes.at(-1), ['Failed to save critical audio device', 'error']);
  assert.equal(T.list.attrs['data-render-key'], '');
  assert.equal(H.refreshes(), 1);
});

test('quick ticks save in order, and only the last one refreshes', async () => {
  const order = [];
  const releases = [];
  const H = bindHarness();
  window.API.MarkClientAudioDeviceCritical = (UUID, Payload) => {
    order.push(Payload.RequireDefault);
    return new Promise((resolve) => releases.push(() => resolve([null, true])));
  };
  const change = H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input');
  const T = conditionsTable(FULL_FORM());
  const first = change.call(T.inputs.RequireDefault.check);
  T.inputs.RequireDefault.check.checked = false;
  const second = change.call(T.inputs.RequireDefault.check);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, [true], 'the second waits for the first');
  releases.shift()();
  await first;
  assert.equal(H.refreshes(), 0, 'the in-between state is not shown');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, [true, false]);
  releases.shift()();
  await second;
  assert.equal(H.refreshes(), 1);
  assert.equal(Audio._internal.SaveChains.size, 0, 'nothing left queued');
});

test('a conditions change without an open client or a table id does nothing', async () => {
  const none = bindHarness({ uuid: null });
  const T = conditionsTable(FULL_FORM());
  await none
    .handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input')
    .call(T.inputs.RequireDefault.check);
  const H = bindHarness();
  const orphan = conditionsTable(FULL_FORM(), '');
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_CONDITIONS input').call(
    orphan.inputs.RequireDefault.check
  );
  assert.deepEqual([none.calls, H.calls], [[], []]);
});

test('the slider shows its value while dragging and sends one change on release', async () => {
  const H = bindHarness();
  const label = node();
  const slider = node({
    value: '42.4',
    attrs: { 'data-endpoint': enc(SPEAKERS) },
    siblings: { '.SHOWTRAK_AUDIO_LEVEL_VALUE': label },
  });
  H.handler('pointerdown.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(slider);
  assert.equal(slider.attrs['data-dragging'], '1');
  H.handler('input.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(slider);
  assert.equal(label.textValue, '42%');
  assert.equal(H.calls.length, 0, 'dragging alone sends nothing');
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(slider);
  assert.equal(slider.attrs['data-dragging'], undefined);
  assert.deepEqual(H.calls, [['Set', 'c1', { EndpointID: SPEAKERS, Volume: 42 }]]);
  assert.equal(H.refreshes(), 0, 'success: the client reports the new level itself');

  slider.value = 'junk';
  H.handler('input.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(slider);
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(slider);
  assert.equal(H.calls.length, 1);
});

test('a refused level change is reported and the real level restored', async () => {
  const H = bindHarness({
    api: { set: ['macOS can only change the level of the default output', null] },
  });
  const slider = node({ value: '5', attrs: { 'data-endpoint': enc('dvs') } });
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(slider);
  assert.deepEqual(H.notes, [['macOS can only change the level of the default output', 'error']]);
  assert.deepEqual(slider.triggered, ['blur']);
  assert.equal(H.refreshes(), 1);
});

test('the mute button toggles from the state it shows', async () => {
  const H = bindHarness();
  const mute = H.handler('click.client-audio', '.SHOWTRAK_AUDIO_MUTE');
  await mute.call(node({ attrs: { 'data-endpoint': enc(SPEAKERS), 'data-muted': '0' } }));
  await mute.call(node({ attrs: { 'data-endpoint': enc(SPEAKERS), 'data-muted': '1' } }));
  assert.deepEqual(H.calls, [
    ['Set', 'c1', { EndpointID: SPEAKERS, Muted: true }],
    ['Set', 'c1', { EndpointID: SPEAKERS, Muted: false }],
  ]);
  assert.equal(H.refreshes(), 2);

  const refused = bindHarness({ api: { set: ['Client is not online', null] } });
  await refused
    .handler('click.client-audio', '.SHOWTRAK_AUDIO_MUTE')
    .call(node({ attrs: { 'data-endpoint': 'x' } }));
  assert.deepEqual(refused.notes, [['Client is not online', 'error']]);
});

test('no control acts without an open client', async () => {
  const H = bindHarness({ uuid: null });
  const el = node({
    attrs: { 'data-endpoint': 'x', 'data-critical': '0', 'data-muted': '0' },
    value: '5',
  });
  await H.handler('click.client-audio', '.SHOWTRAK_TOGGLE_CRITICAL_AUDIO').call(el);
  await H.handler('change.client-audio', '.SHOWTRAK_AUDIO_LEVEL').call(el);
  await H.handler('click.client-audio', '.SHOWTRAK_AUDIO_MUTE').call(el);
  assert.deepEqual(H.calls, []);
});

test('a thrown API error is contained rather than escaping the handler', async () => {
  const list = node();
  installDom({ ['#SHOWTRAK_CLIENT_INFO_AUDIO_INPUTS, #SHOWTRAK_CLIENT_INFO_AUDIO_OUTPUTS']: list });
  global.window = {
    API: new Proxy(
      {},
      {
        get: () => async () => {
          throw new Error('IPC down');
        },
      }
    ),
  };
  Audio.BindClientInfoAudioHandlers(
    () => 'c1',
    async () => {},
    () => {}
  );
  const el = node({
    attrs: { 'data-endpoint': 'x', 'data-critical': '0' },
    value: '5',
    closest: { '.SHOWTRAK_AUDIO_CONDITIONS': node({ attrs: { 'data-endpoint': 'x' } }) },
  });
  for (const { fn } of list.handlers) {
    await fn.call(el);
  }
});

test('both section lists exist in the modal markup, each under its own heading', () => {
  const html = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'src', 'UI', 'index.html'),
    'utf8'
  );
  for (const [direction, selector] of Object.entries(Audio.AUDIO_LISTS)) {
    assert.match(html, new RegExp(`id="${selector.slice(1)}"`), direction);
  }
  assert.match(html, /<h6 class="mb-0">Audio Inputs<\/h6>/);
  assert.match(html, /<h6 class="mb-0">Audio Outputs<\/h6>/);
  assert.doesNotMatch(html, /Audio Devices<\/h6>/);
});
