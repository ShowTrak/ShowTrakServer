// Clients fetch the files of a script over HTTP. One the catalog lists and the
// server will not hand out fails the whole deployment. Nobody has to log in for that,
// so what is not part of a script and has a name starting with a dot is kept back.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const quiet = new Proxy({}, { get: () => () => {} });

// The server's own request handler over this Scripts folder, behind a listener of the
// test. `Get` sends the path as it is written, which fetch() would tidy up first, and
// `Get.Folder` is where the files are.
async function Serve(t, Files, ScriptIDs) {
  const Scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'st-dot-'));
  t.after(() => fs.rmSync(Scripts, { recursive: true, force: true }));
  for (const [Name, Text] of Object.entries(Files)) {
    fs.mkdirSync(path.dirname(path.join(Scripts, Name)), { recursive: true });
    fs.writeFileSync(path.join(Scripts, Name), Text);
  }

  let OnRequest = null;
  loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'index.js'), {
    '../Logger': { CreateLogger: () => quiet },
    '../Config': { Config: { Application: { Version: '9.9.9' } } },
    '../AppData': { Manager: { GetScriptsDirectory: () => Scripts } },
    '../VariableManager': { Manager: {} },
    '../ScriptExecutionManager': { Manager: {}, SetDispatchHandler: () => {} },
    '../ClientManager': { Manager: {} },
    '../UpdateManager': { Manager: { RegisterRoutes: () => {} } },
    '../ScriptManager': {
      Manager: { Get: async (ID) => (ScriptIDs.includes(ID) ? { ID } : null) },
    },
    '../ScriptWhitelistManager': { Manager: {} },
    '../FreeKioskManager': { Manager: {} },
    '../DummyClientManager': { Manager: {} },
    '../MonitoringTargetManager': { Manager: {} },
    '../SecureTransport/listener': { AttachSecureListener: () => {} },
    '../DB': { Manager: { on: () => {} } },
    '../AlertsManager': { Manager: {} },
    '../TagManager': { Manager: {} },
    '../Broadcast': { Manager: { on: () => {}, emit: () => {} } },
    '../IdentifyManager': { Manager: { RegisterIO: () => {} } },
    '../OSC': { OSC: { GetRoutes: () => [] } },
    'socket.io': {
      Server: function FakeServer() {
        return { on: () => {}, of: () => ({ use: () => {}, on: () => {} }) };
      },
    },
    './client-namespace': { SetupClientNamespace: () => {} },
    './webui-namespace': { SetupWebUiNamespace: () => {} },
    './sdk-namespace': { SetupSdkNamespace: () => {} },
    '../Utils': require('../dist/Modules/Utils'),
    http: {
      createServer: () => ({
        on: (Event, Handler) => {
          if (Event === 'request') OnRequest = Handler;
        },
        listen: () => {},
        close: () => {},
        address: () => ({ port: 0 }),
      }),
    },
  });
  const Listener = http.createServer(OnRequest).listen(0, '127.0.0.1');
  t.after(() => Listener.close());
  await new Promise((resolve) => Listener.once('listening', resolve));
  const Get = (Path) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: Listener.address().port, path: Path }, (Reply) => {
          let Body = '';
          Reply.on('data', (Chunk) => (Body += Chunk));
          Reply.on('end', () => resolve({ Status: Reply.statusCode, Body }));
        })
        .on('error', reject);
    });
  Get.Folder = Scripts;
  return Get;
}

// The second, short name Windows gives a file or folder (GIT~1 for .git), or null where
// the drive makes none. `%~sI` is the whole path in short names.
function ShortNameOf(Target) {
  const Line = execFileSync(
    'cmd.exe',
    ['/d', '/s', '/c', `"for %I in ("${Target}") do @echo %~sI"`],
    {
      windowsVerbatimArguments: true,
      encoding: 'utf8',
    }
  ).trim();
  const Name = path.win32.basename(Line);
  return Name && Name.toLowerCase() !== path.win32.basename(Target).toLowerCase() ? Name : null;
}

test('a script file whose name starts with a dot is handed out', async (t) => {
  const Get = await Serve(
    t,
    { 'show/.env': 'STAGE=main\n', 'show/.config/a b.txt': 'one', 'show/sub/.keep': 'two' },
    ['show']
  );
  assert.deepEqual(await Get('/show/.env'), { Status: 200, Body: 'STAGE=main\n' });
  assert.deepEqual(await Get('/show/%2Eenv'), { Status: 200, Body: 'STAGE=main\n' });
  assert.deepEqual(await Get('/show/.config/a%20b.txt'), { Status: 200, Body: 'one' });
  assert.deepEqual(await Get('/show/sub/.keep'), { Status: 200, Body: 'two' });
});

test('a name starting with a dot outside the scripts is not handed out, however it is asked for', async (t) => {
  const Get = await Serve(
    t,
    {
      'show/run.sh': 'run',
      '.git/config': 'SECRET',
      '.env': 'SECRET',
      '.ssh/id_ed25519': 'SECRET',
      'old/.env': 'SECRET',
      'old/.git/config': 'SECRET',
    },
    ['show']
  );
  for (const Path of [
    '/.git/config',
    '/.GIT/config',
    '//.git/config',
    '/%2egit/config',
    '/%2Egit%2Fconfig',
    '/%2egit%5cconfig',
    '/.env',
    '/.ssh/id_ed25519',
    '/old/.env',
    '/old/.git/config',
    '/show/../.env',
    '/show/..%2f.env',
    '/show/%2e%2e/.env',
    '/show/%2e%2e%2f%2egit%2fconfig',
    '/show/..%5c.env',
    '/show%2f..%2f.env',
    '/show/../old/.env',
    '/show//../../.env',
  ]) {
    const Reply = await Get(Path);
    assert.equal(Reply.Status, 404, Path);
    assert.doesNotMatch(Reply.Body, /SECRET/, Path);
  }
});

test('files without such a name are handed out as before, in a script or not', async (t) => {
  const Get = await Serve(
    t,
    { 'show/run.sh': 'run', 'old/run.sh': 'old', 'notes.txt': 'notes', 'show/a.b#1.txt': 'x' },
    ['show']
  );
  for (const [Path, Body] of [
    ['/show/run.sh', 'run'],
    ['/old/run.sh', 'old'],
    ['/notes.txt', 'notes'],
    ['/show/../notes.txt', 'notes'],
    ['/show/a.b%231.txt', 'x'],
  ])
    assert.deepEqual(await Get(Path), { Status: 200, Body }, Path);
});

// On Windows .git is also GIT~1 and .env is ENV~1, and a request by that name opens the
// same file. Files with exactly those names stand in for them here: such a request is
// kept back for its spelling, whatever is behind it.
test('what may be the short name of such a file is not handed out outside the scripts', async (t) => {
  const Get = await Serve(
    t,
    {
      'show/run.sh': 'run',
      'GIT~1/config': 'SECRET',
      'ENV~1': 'SECRET',
      'SSH~1/ID_ED2~1': 'SECRET',
      'old/ENV~1': 'SECRET',
      'GI1A2B~1/config': 'SECRET',
      'ENV~12': 'SECRET',
    },
    ['show']
  );
  for (const Path of [
    '/GIT~1/config',
    '/GIT%7E1/config',
    '/GIT%7e1%2Fconfig',
    '/GIT~1%5cconfig',
    '//GIT~1/config',
    '/GIT~1',
    '/GIT~1/',
    '/ENV~1',
    '/ENV~1::$DATA',
    '/ENV%7E%31',
    '/SSH~1/ID_ED2~1',
    '/SSH~1/../ENV~1',
    '/old/ENV~1',
    '/old/../ENV~1',
    '/GI1A2B~1/config',
    '/ENV~12',
    '/show/../ENV~1',
    '/show/..%2fENV~1',
    '/show/%2e%2e/GIT~1/config',
    '/show/..%5cENV~1',
    '/show%2f..%2fENV~1',
    '/show/../old/ENV~1',
  ]) {
    const Reply = await Get(Path);
    assert.equal(Reply.Status, 404, Path);
    assert.doesNotMatch(Reply.Body, /SECRET/, Path);
  }
});

test('a file of a script with "~" and a number in its name is handed out, and so is any other "~"', async (t) => {
  const Get = await Serve(
    t,
    {
      'show/backup~1.txt': 'kept',
      'show/data~1/.inner~2': 'inner',
      'show/run.sh': 'run',
      'notes~draft.txt': 'notes',
      'old~/run.sh': 'old',
    },
    ['show']
  );
  for (const [Path, Body] of [
    ['/show/backup~1.txt', 'kept'],
    ['/show/backup%7E1.txt', 'kept'],
    ['/show/data~1/.inner~2', 'inner'],
    ['/show/run.sh', 'run'],
    ['/notes~draft.txt', 'notes'],
    ['/old~/run.sh', 'old'],
  ])
    assert.deepEqual(await Get(Path), { Status: 200, Body }, Path);
});

test(
  'on Windows the short name of a file whose name starts with a dot is no way round',
  { skip: process.platform !== 'win32' && 'only Windows gives a file a short name' },
  async (t) => {
    const Get = await Serve(
      t,
      {
        'show/run.sh': 'run',
        'show/.env': 'OWN',
        '.git/config': 'SECRET',
        '.env': 'SECRET',
        '.ssh/id_ed25519': 'SECRET',
        'old/.env': 'SECRET',
      },
      ['show']
    );
    const Short = (...Parts) => ShortNameOf(path.join(Get.Folder, ...Parts));
    const Git = Short('.git');
    const Env = Short('.env');
    const Ssh = Short('.ssh');
    const Key = Short('.ssh', 'id_ed25519');
    const OldEnv = Short('old', '.env');
    if (!Git || !Env || !Ssh || !Key || !OldEnv) {
      t.skip('this drive gives files no short names');
      return;
    }
    t.diagnostic(`short names: ${[Git, Env, Ssh, Key, OldEnv].join(', ')}`);
    for (const Path of [
      `/${Git}/config`,
      `/${Git.toLowerCase()}/config`,
      `/${Git.replace('~', '%7E')}/config`,
      `/${Git}%5cconfig`,
      `/${Git}`,
      `/${Env}`,
      `/${Env.toLowerCase()}`,
      `/${Env}::$DATA`,
      `/${Ssh}/${Key}`,
      `/${Ssh}/id_ed25519`,
      `/old/${OldEnv}`,
      `/show/../${Env}`,
      `/show/..%5c${Env}`,
    ]) {
      const Reply = await Get(Path);
      assert.equal(Reply.Status, 404, Path);
      assert.doesNotMatch(Reply.Body, /SECRET/, Path);
    }
    // A script's own file stays reachable, by its name and by its short one.
    assert.deepEqual(await Get('/show/.env'), { Status: 200, Body: 'OWN' });
    const Own = Short('show', '.env');
    assert.deepEqual(await Get(`/show/${Own}`), { Status: 200, Body: 'OWN' });
  }
);
