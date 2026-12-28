const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ScriptsDir,
  ScriptFolder,
  PlatformKey,
  MappedFile,
  ran,
  opened,
  broadcasts,
  state,
  scriptMgr,
  whitelistMgr,
  restore,
  GetHandler,
  reset,
} = require('../test-support/script-registrar-harness');

// Exercises src/main/registrars/scripts.ts: script execution, catalog
// management, and local script file open/run.
//
// Three things here decide whether a crafted renderer message can run arbitrary
// code on the operator's own machine, so they get the bulk of the attention:
//
//   1. PATH CONTAINMENT. Scripts:OpenFile and Scripts:RunLocalFile resolve a
//      renderer-supplied ID + relative path under the scripts directory. A
//      traversal that escapes it means opening or EXECUTING an arbitrary file.
//   2. THE MAPPED-EXECUTABLE RESTRICTION. Scripts:RunLocalFile will only run the
//      file the script's config maps for this platform, not any file that
//      happens to sit in the folder.
//   3. WHITELIST CONTINUITY ACROSS A RENAME. Renaming a script changes its
//      folder ID; if the whitelist row did not follow, a script restricted to
//      three machines would silently revert to "all clients".
//
// Real path helpers and a real temp scripts directory are used (only the actual
// process spawn is stubbed), because the containment logic IS the thing tested.
//
// This file covers registration and those three. Execution dispatch and retry
// are in main-registrar-scripts-execution.test.js, the catalog and sample
// templates in main-registrar-scripts-catalog.test.js; the shared setup,
// including the temp scripts directory, is in
// test-support/script-registrar-harness.js.

test.after(() => fs.rmSync(ScriptsDir, { recursive: true, force: true }));
test.after(() => restore());
test.beforeEach(reset);

test('registers a handler for every scripts channel', () => {
  for (const Channel of [
    'ExecuteScript',
    'TriggerIntegratedEvent',
    'Scripts:ClearSettledExecutions',
    'Scripts:RetryExecutions',
    'Scripts:GetExecutionOutput',
    'DeleteScripts',
    'UpdateScripts',
    'Scripts:GetManagerList',
    'Scripts:GetConfig',
    'Scripts:SaveConfig',
    'Scripts:GetWhitelist',
    'Scripts:SetWhitelist',
    'Scripts:SetOrder',
    'Scripts:Delete',
    'Scripts:Create',
    'Scripts:GetSampleList',
    'Scripts:RefreshSamples',
    'Scripts:CreateFromTemplate',
    'OpenScriptsFolder',
    'Scripts:OpenFolder',
    'Scripts:OpenFile',
    'Scripts:RunLocalFile',
  ]) {
    assert.equal(typeof GetHandler(Channel), 'function', `missing handler for ${Channel}`);
  }
});

// --- 1. Path containment ----------------------------------------------------

test('Scripts:OpenFile opens a file inside the script folder', async () => {
  assert.deepEqual(await GetHandler('Scripts:OpenFile')(null, 'my-script', MappedFile), [
    null,
    true,
  ]);
  assert.deepEqual(opened.paths, [path.join(ScriptFolder, MappedFile)]);
});

test('Scripts:OpenFile allows a nested path that stays inside the folder', async () => {
  const [Err] = await GetHandler('Scripts:OpenFile')(null, 'my-script', 'nested/deep.sh');
  assert.equal(Err, null);
  assert.deepEqual(opened.paths, [path.join(ScriptFolder, 'nested', 'deep.sh')]);
});

test('Scripts:OpenFile refuses traversal out of the script folder', async () => {
  // Each of these resolves outside the folder; opening them would hand the
  // renderer an arbitrary-file-open primitive.
  const Handler = GetHandler('Scripts:OpenFile');
  for (const Escape of [
    '../outside.sh',
    '../../etc/passwd',
    'nested/../../outside.sh',
    './../outside.sh',
  ]) {
    const [Err, Data] = await Handler(null, 'my-script', Escape);
    assert.equal(Err, 'Invalid file path', `traversal not blocked: ${Escape}`);
    assert.equal(Data, null);
  }
  assert.deepEqual(opened.paths, []);
});

test('Scripts:OpenFile refuses an absolute path', async () => {
  const Handler = GetHandler('Scripts:OpenFile');
  const Absolute = process.platform === 'win32' ? 'C:\\Windows\\notepad.exe' : '/etc/passwd';
  assert.deepEqual(await Handler(null, 'my-script', Absolute), ['Invalid file path', null]);
  assert.deepEqual(opened.paths, []);
});

test('Scripts:OpenFile refuses a script ID containing separators or dot-dot', async () => {
  const Handler = GetHandler('Scripts:OpenFile');
  for (const BadID of ['..', '../other', 'a/b', 'a\\b', '', '   ']) {
    const [Err] = await Handler(null, BadID, 'run.sh');
    assert.equal(Err, 'Invalid script ID', `bad ID not blocked: ${JSON.stringify(BadID)}`);
  }
  assert.deepEqual(opened.paths, []);
});

test('Scripts:OpenFile rejects a non-string ID or path', async () => {
  const Handler = GetHandler('Scripts:OpenFile');
  assert.deepEqual(await Handler(null, null, 'run.sh'), ['Invalid script ID', null]);
  assert.deepEqual(await Handler(null, 'my-script', null), ['Invalid file path', null]);
  assert.deepEqual(await Handler(null, 'my-script', 42), ['Invalid file path', null]);
});

test('Scripts:OpenFile reports a missing file and a directory distinctly', async () => {
  const Handler = GetHandler('Scripts:OpenFile');
  assert.deepEqual(await Handler(null, 'my-script', 'does-not-exist.sh'), ['File not found', null]);
  assert.deepEqual(await Handler(null, 'my-script', 'nested'), ['Path is not a file', null]);
  assert.deepEqual(opened.paths, []);
});

// The workspace's own editor. The command that opens it is a stand-in here (see
// the harness); when such a command has worked is in
// local-script-ends-with-its-process.test.js.

function editorCommand(File) {
  if (process.platform === 'darwin') return ['open', '-a', 'Visual Studio Code', File];
  if (process.platform === 'win32') return ['cmd', '/c', 'code', '-g', File];
  return ['code', '-g', File];
}

test('Scripts:OpenFile opens the file in Visual Studio Code when the workspace says so', async () => {
  state.editor = 'Visual Studio Code';
  const File = path.join(ScriptFolder, MappedFile);
  assert.deepEqual(await GetHandler('Scripts:OpenFile')(null, 'my-script', MappedFile), [
    null,
    true,
  ]);
  assert.deepEqual(opened.commands, [editorCommand(File)]);
  assert.deepEqual(opened.paths, [], 'the file was opened a second time, by the system');
});

test('Scripts:OpenFile falls back to the system default when the editor cannot be opened', async () => {
  // Not installed, or not on the PATH: the file is still opened, with whatever
  // the system opens it with.
  const File = path.join(ScriptFolder, MappedFile);
  for (const Message of ['spawn code ENOENT', 'Command failed: code -g run.sh\n', '']) {
    reset();
    state.editor = 'Visual Studio Code';
    state.openRun = { Failed: true, Message, StdOut: '', StdErr: '', OutputHeld: false };
    assert.deepEqual(await GetHandler('Scripts:OpenFile')(null, 'my-script', MappedFile), [
      null,
      true,
    ]);
    assert.deepEqual(opened.commands, [editorCommand(File)]);
    assert.deepEqual(opened.paths, [File]);
  }
});

test('Scripts:OpenFolder ignores an ID that could escape the scripts directory', async () => {
  const Handler = GetHandler('Scripts:OpenFolder');
  await Handler(null, 'my-script');
  assert.deepEqual(opened.paths, [path.join(ScriptsDir, 'my-script')]);

  opened.paths.length = 0;
  for (const BadID of ['../..', 'a/b', '', null]) await Handler(null, BadID);
  assert.deepEqual(opened.paths, [], 'a traversal ID reached shell.openPath');
});

test('OpenScriptsFolder opens the configured scripts directory', async () => {
  await GetHandler('OpenScriptsFolder')(null);
  assert.deepEqual(opened.paths, [ScriptsDir]);
});

// --- 2. The mapped-executable restriction -----------------------------------

test('Scripts:RunLocalFile runs the mapped platform executable', async () => {
  assert.deepEqual(await GetHandler('Scripts:RunLocalFile')(null, 'my-script', MappedFile), [
    null,
    true,
  ]);
  assert.deepEqual(ran, [{ file: path.join(ScriptFolder, MappedFile), args: [] }]);
});

test('Scripts:RunLocalFile refuses any file other than the mapped one', async () => {
  // The folder contains other real, existing, executable-looking files. Only
  // the one the script config maps for this platform may run.
  const Other = MappedFile === 'run.sh' ? 'run.ps1' : 'run.sh';
  const [Err, Data] = await GetHandler('Scripts:RunLocalFile')(null, 'my-script', Other);
  assert.match(Err, /Only the mapped .* executable can be run locally/);
  assert.equal(Data, null);
  assert.deepEqual(ran, []);
});

test('Scripts:RunLocalFile refuses traversal even before the mapping check', async () => {
  const [Err] = await GetHandler('Scripts:RunLocalFile')(null, 'my-script', '../outside.sh');
  assert.equal(Err, 'Invalid file path');
  assert.deepEqual(ran, []);
});

test('Scripts:RunLocalFile reports when no executable is mapped for this platform', async () => {
  state.script = { ID: 'my-script', Platforms: {}, Arguments: {} };
  const [Err] = await GetHandler('Scripts:RunLocalFile')(null, 'my-script', MappedFile);
  assert.match(Err, /No .* executable is configured for this script/);
  assert.deepEqual(ran, []);
});

test('Scripts:RunLocalFile reports an unknown script', async () => {
  state.script = null;
  assert.deepEqual(await GetHandler('Scripts:RunLocalFile')(null, 'my-script', MappedFile), [
    'Script not found',
    null,
  ]);
  assert.deepEqual(ran, []);
});

test('Scripts:RunLocalFile compares the mapping ignoring ./ and backslashes', async () => {
  // Config files are authored by hand and on Windows, so "./run.sh" and
  // ".\\run.sh" must match "run.sh" rather than being refused.
  state.script = { ID: 'my-script', Platforms: { [PlatformKey]: `./${MappedFile}` } };
  const [Err] = await GetHandler('Scripts:RunLocalFile')(null, 'my-script', MappedFile);
  assert.equal(Err, null);
});

test('Scripts:RunLocalFile passes the platform argument string as parsed argv', async () => {
  state.script = {
    ID: 'my-script',
    Platforms: { [PlatformKey]: MappedFile },
    Arguments: { [PlatformKey]: '--flag "quoted value" plain' },
  };
  await GetHandler('Scripts:RunLocalFile')(null, 'my-script', MappedFile);
  assert.deepEqual(ran[0].args, ['--flag', 'quoted value', 'plain']);
});

test('Scripts:RunLocalFile surfaces a run failure', async () => {
  state.runError = 'exited with code 1';
  assert.deepEqual(await GetHandler('Scripts:RunLocalFile')(null, 'my-script', MappedFile), [
    'exited with code 1',
    null,
  ]);
});

test('Scripts:RunLocalFile refuses a mapped file that is missing or a directory', async () => {
  state.script = { ID: 'my-script', Platforms: { [PlatformKey]: 'nested' } };
  assert.deepEqual(await GetHandler('Scripts:RunLocalFile')(null, 'my-script', 'nested'), [
    'Path is not a file',
    null,
  ]);

  state.script = { ID: 'my-script', Platforms: { [PlatformKey]: 'ghost.sh' } };
  assert.deepEqual(await GetHandler('Scripts:RunLocalFile')(null, 'my-script', 'ghost.sh'), [
    'File not found',
    null,
  ]);
  assert.deepEqual(ran, []);
});

// --- 3. Whitelist continuity ------------------------------------------------

test('Scripts:SaveConfig carries the whitelist across a rename', async () => {
  // Without this a script restricted to three machines silently becomes
  // runnable on every client the moment it is renamed.
  state.saveFields = [null, { id: 'renamed-script' }];
  const [Err, Data] = await GetHandler('Scripts:SaveConfig')(null, 'my-script', {
    name: 'Renamed',
  });

  assert.equal(Err, null);
  assert.deepEqual(Data, { id: 'renamed-script' });
  assert.deepEqual(whitelistMgr.__callsTo('RenameScript')[0].args, ['my-script', 'renamed-script']);
});

test('Scripts:SaveConfig takes Run on Launch along to the new ID', async () => {
  const client = (RunOnLaunchScriptID) => ({
    RunOnLaunchScriptID,
    async SetRunOnLaunchScriptID(ID) {
      this.RunOnLaunchScriptID = ID;
      return [null];
    },
  });
  state.clients = [client('my-script'), client('other'), client(null), client('my-script')];
  state.saveFields = [null, { id: 'renamed-script' }];
  await GetHandler('Scripts:SaveConfig')(null, 'my-script', { id: 'renamed-script' });
  assert.deepEqual(
    state.clients.map((C) => C.RunOnLaunchScriptID),
    ['renamed-script', 'other', null, 'renamed-script']
  );
});

test('Scripts:SaveConfig does not touch the whitelist when the ID is unchanged', async () => {
  await GetHandler('Scripts:SaveConfig')(null, 'my-script', { name: 'Same ID' });
  assert.equal(whitelistMgr.__callsTo('RenameScript').length, 0);
});

test('Scripts:SaveConfig rejects an invalid ID or payload before saving', async () => {
  const Handler = GetHandler('Scripts:SaveConfig');
  const [IDErr] = await Handler(null, '../escape', { name: 'x' });
  assert.equal(typeof IDErr, 'string');

  const [FieldsErr] = await Handler(null, 'my-script', 'not-an-object');
  assert.equal(typeof FieldsErr, 'string');

  assert.equal(scriptMgr.__callsTo('SaveFields').length, 0);
});

test('Scripts:SaveConfig surfaces a save failure without renaming the whitelist', async () => {
  state.saveFields = ['disk full', null];
  assert.deepEqual(await GetHandler('Scripts:SaveConfig')(null, 'my-script', { name: 'x' }), [
    'disk full',
    null,
  ]);
  assert.equal(whitelistMgr.__callsTo('RenameScript').length, 0);
});

test('Scripts:Delete removes the script then drops its whitelist row', async () => {
  assert.deepEqual(await GetHandler('Scripts:Delete')(null, 'my-script'), [null, true]);
  assert.deepEqual(whitelistMgr.__callsTo('DeleteForScript')[0].args, ['my-script']);
});

test('Scripts:Delete leaves the whitelist alone when the delete fails', async () => {
  state.del = ['in use'];
  assert.deepEqual(await GetHandler('Scripts:Delete')(null, 'my-script'), ['in use', null]);
  assert.equal(whitelistMgr.__callsTo('DeleteForScript').length, 0);
});

test('Scripts:GetWhitelist returns null when the script is unrestricted', async () => {
  assert.deepEqual(await GetHandler('Scripts:GetWhitelist')(null, 'my-script'), [null, null]);

  state.scope = { Workspace: false, Groups: [], Clients: ['uuid-a'] };
  assert.deepEqual(await GetHandler('Scripts:GetWhitelist')(null, 'my-script'), [
    null,
    state.scope,
  ]);
});

test('Scripts:SetWhitelist persists the scope and re-pushes the catalog', async () => {
  // The broadcast is what makes the restriction visible in every open UI
  // immediately rather than after the next reload.
  const [Err] = await GetHandler('Scripts:SetWhitelist')(null, 'my-script', {
    Workspace: false,
    Groups: [1],
    Clients: ['uuid-a'],
  });
  assert.equal(Err, null);
  assert.equal(whitelistMgr.__callsTo('SetScope').length, 1);
  assert.deepEqual(broadcasts, [['ScriptsUpdated']]);
});

test('Scripts:SetWhitelist rejects a malformed scope without broadcasting', async () => {
  const [Err] = await GetHandler('Scripts:SetWhitelist')(null, 'my-script', 'everything');
  assert.equal(typeof Err, 'string');
  assert.equal(whitelistMgr.__callsTo('SetScope').length, 0);
  assert.deepEqual(broadcasts, []);
});
