// An identity import that fails with some of the files already replaced.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const DIST = path.join(__dirname, '..', 'dist', 'Modules');
function load(Dir) {
  const logs = [];
  const say =
    (k) =>
    (...a) =>
      logs.push([k, ...a]);
  const Evict = [
    path.join(DIST, 'ServerIdentity', 'index.js'),
    path.join(DIST, 'SecureTransport', 'index.js'),
  ];
  const Transfer = loadWithMocks(
    path.join(DIST, 'IdentityTransfer', 'index.js'),
    {
      '../AppData': { Manager: { GetStorageDirectory: () => Dir, Initialize: () => {} } },
      '../Logger': {
        CreateLogger: () => ({
          log: say('log'),
          warn: say('warn'),
          error: say('error'),
          debug: () => {},
        }),
      },
    },
    { alsoEvict: Evict }
  ).Manager;
  return { Transfer, Identity: require(Evict[0]).Manager, Secure: require(Evict[1]).Manager, logs };
}

test('an import that fails part way leaves this run on ONE identity, old or new', (t) => {
  const dir = () => {
    const D = fs.mkdtempSync(path.join(os.tmpdir(), 'st-enc-'));
    t.after(() => fs.rmSync(D, { recursive: true, force: true }));
    return D;
  };
  const OldDir = dir();
  const NewDir = dir();
  const Old = load(OldDir).Transfer.ReadCurrent('Required');
  const First = load(NewDir);
  const Own = First.Transfer.ReadCurrent();
  First.Transfer.StageImport(Old);
  const Target = path.join(NewDir, 'server-identity.json');
  const Real = fs.renameSync;
  const Mock = t.mock.method(fs, 'renameSync', (From, To) => {
    if (To === Target)
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    return Real.call(fs, From, To);
  });
  const Run = load(NewDir);
  Run.Transfer.ApplyPendingImport();
  Mock.mock.restore();
  const Now = Run.Transfer.ReadCurrent();
  const Mix = {
    token:
      Now.Identity.Token === Old.Identity.Token
        ? 'imported'
        : Now.Identity.Token === Own.Identity.Token
          ? 'own'
          : '?',
    certificate:
      Now.Tls.Certificate === Old.Tls.Certificate
        ? 'imported'
        : Now.Tls.Certificate === Own.Tls.Certificate
          ? 'own'
          : '?',
  };
  assert.equal(Mix.token, Mix.certificate, JSON.stringify(Mix));
});
