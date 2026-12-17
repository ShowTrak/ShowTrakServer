// The script registrar's catalog channels (src/main/registrars/scripts.ts): the
// manager list projection, config, order and creation, and the sample
// templates. Split out of main-registrar-scripts.test.js; the shared setup is
// in test-support/script-registrar-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {
  ScriptsDir,
  state,
  scriptMgr,
  samplesMgr,
  restore,
  GetHandler,
  reset,
} = require('../test-support/script-registrar-harness');

test.after(() => fs.rmSync(ScriptsDir, { recursive: true, force: true }));
test.after(() => restore());
test.beforeEach(reset);

// --- Catalog projection -----------------------------------------------------

test('Scripts:GetManagerList projects each script with defaults filled in', async () => {
  state.scripts = [{ ID: 'a', Name: 'A' }];
  const [Row] = await GetHandler('Scripts:GetManagerList')(null);

  assert.equal(Row.id, 'a');
  assert.equal(Row.description, '');
  assert.equal(Row.colour, 6);
  assert.equal(Row.icon, 'terminal');
  assert.equal(Row.weight, 0);
  assert.equal(Row.confirm, false);
  assert.equal(typeof Row.timeoutMs, 'number');
  assert.equal(Row.enabled, false);
  assert.equal(Row.valid, false);
  assert.equal(Row.parseError, null);
  assert.deepEqual(Row.platforms, {});
  assert.deepEqual(Row.issues, []);
  // Only a script that says so runs as administrator.
  assert.equal(Row.elevated, false);
});

test('Scripts:GetManagerList keeps supplied values and includes invalid scripts', async () => {
  // Invalid scripts MUST appear; the manager is where they get fixed.
  state.scripts = [
    {
      ID: 'b',
      Name: 'B',
      Description: 'desc',
      Colour: 2,
      Icon: 'gear',
      Weight: 5,
      Confirmation: true,
      Timeout: 1234,
      isEnabled: true,
      isValid: false,
      ParseError: 'bad yaml',
      ValidationErrors: ['missing platform'],
      Elevated: true,
    },
  ];
  const [Row] = await GetHandler('Scripts:GetManagerList')(null);
  assert.equal(Row.elevated, true);
  assert.equal(Row.colour, 2);
  assert.equal(Row.icon, 'gear');
  assert.equal(Row.timeoutMs, 1234);
  assert.equal(Row.valid, false);
  assert.equal(Row.parseError, 'bad yaml');
  assert.deepEqual(Row.issues, ['missing platform']);
});

test('Scripts:GetManagerList tolerates a null catalog', async () => {
  state.scripts = null;
  assert.deepEqual(await GetHandler('Scripts:GetManagerList')(null), []);
});

test('Scripts:GetConfig validates the id and passes errors through', async () => {
  assert.deepEqual(await GetHandler('Scripts:GetConfig')(null, 'my-script'), [
    null,
    { id: 'my-script', name: 'My Script' },
  ]);

  const [IDErr] = await GetHandler('Scripts:GetConfig')(null, '../escape');
  assert.equal(typeof IDErr, 'string');

  state.editable = ['not found', null];
  assert.deepEqual(await GetHandler('Scripts:GetConfig')(null, 'my-script'), ['not found', null]);
  state.editable = [null, { id: 'my-script', name: 'My Script' }];
});

test('Scripts:SetOrder validates the list and reports failure', async () => {
  const Handler = GetHandler('Scripts:SetOrder');
  assert.deepEqual(await Handler(null, ['a', 'b']), [null, true]);

  const [Err] = await Handler(null, 'not-a-list');
  assert.equal(typeof Err, 'string');

  state.setOrder = ['write failed'];
  assert.deepEqual(await Handler(null, ['a']), ['write failed', null]);
});

test('Scripts:Create returns the new script id', async () => {
  assert.deepEqual(await GetHandler('Scripts:Create')(null), [null, { id: 'script-2' }]);

  state.createBlank = ['disk full', null];
  assert.deepEqual(await GetHandler('Scripts:Create')(null), ['disk full', null]);

  // Defensive: success with no data.
  state.createBlank = [null, null];
  assert.deepEqual(await GetHandler('Scripts:Create')(null), ['Failed to create script', null]);
});

// --- Sample templates -------------------------------------------------------

test('Scripts:GetSampleList returns the catalog and degrades on a network error', async () => {
  assert.deepEqual(await GetHandler('Scripts:GetSampleList')(null), [null, [{ id: 'sample-1' }]]);

  state.sampleListThrows = true;
  assert.deepEqual(await GetHandler('Scripts:GetSampleList')(null), [
    'Failed to load sample scripts',
    null,
  ]);
});

test('Scripts:RefreshSamples refreshes then re-lists', async () => {
  assert.deepEqual(await GetHandler('Scripts:RefreshSamples')(null), [null, [{ id: 'sample-1' }]]);
  assert.equal(samplesMgr.__callsTo('Refresh').length, 1);

  state.refresh = { ok: false, error: 'github unreachable' };
  assert.deepEqual(await GetHandler('Scripts:RefreshSamples')(null), ['github unreachable', null]);

  state.refresh = { ok: false };
  assert.deepEqual(await GetHandler('Scripts:RefreshSamples')(null), [
    'Failed to refresh sample scripts',
    null,
  ]);
});

test('Scripts:CreateFromTemplate creates from a known sample', async () => {
  const [Err, Data] = await GetHandler('Scripts:CreateFromTemplate')(null, 'sample-1', 'my-new-id');
  assert.equal(Err, null);
  assert.deepEqual(Data, { ok: true, id: 'from-template' });
  assert.deepEqual(scriptMgr.__callsTo('CreateFromTemplate')[0].args, [
    { id: 'sample-1' },
    'my-new-id',
  ]);
});

test('Scripts:CreateFromTemplate reports an unknown template', async () => {
  state.sample = null;
  assert.deepEqual(await GetHandler('Scripts:CreateFromTemplate')(null, 'sample-9', 'my-new-id'), [
    'Template not found',
    null,
  ]);
  assert.equal(scriptMgr.__callsTo('CreateFromTemplate').length, 0);
});

test('Scripts:CreateFromTemplate surfaces the first creation error with the result', async () => {
  // The result is returned ALONGSIDE the error so the renderer can show the
  // per-field validation detail rather than just a message.
  state.createFromTemplate = { ok: false, errors: ['ID already exists', 'and another'] };
  const [Err, Data] = await GetHandler('Scripts:CreateFromTemplate')(null, 'sample-1', 'dupe');
  assert.equal(Err, 'ID already exists');
  assert.deepEqual(Data, state.createFromTemplate);

  state.createFromTemplate = { ok: false };
  const [FallbackErr] = await GetHandler('Scripts:CreateFromTemplate')(null, 'sample-1', 'dupe');
  assert.equal(FallbackErr, 'Failed to create script');
});

test('Scripts:CreateFromTemplate rejects a malformed sample id', async () => {
  const [Err] = await GetHandler('Scripts:CreateFromTemplate')(null, '', 'my-new-id');
  assert.equal(typeof Err, 'string');
  assert.equal(samplesMgr.__callsTo('GetSample').length, 0);
});
