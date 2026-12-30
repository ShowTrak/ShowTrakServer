const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fakeProgram } = require('./helpers/fake-program');
const { stageNative } = require('../scripts/build-native');

// Covers scripts/build-native.js, which puts the program that pings into the packaged
// app, as far as that goes without Rust: taking a ready-made one, and refusing to ship
// none or the wrong one.

const TARGETS = [
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
];

function setup(t, Programs) {
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-native-'));
  const Before = process.env.SHOWTRAK_NATIVE_PREBUILT;
  process.env.SHOWTRAK_NATIVE_PREBUILT = path.join(Root, 'prebuilt');
  t.after(() => {
    if (Before === undefined) delete process.env.SHOWTRAK_NATIVE_PREBUILT;
    else process.env.SHOWTRAK_NATIVE_PREBUILT = Before;
    fs.rmSync(Root, { recursive: true, force: true });
  });
  for (const [Folder, Contents] of Object.entries(Programs)) {
    const Name = Folder.startsWith('win32') ? 'showtrak-ping.exe' : 'showtrak-ping';
    fs.mkdirSync(path.join(Root, 'prebuilt', Folder), { recursive: true });
    fs.writeFileSync(path.join(Root, 'prebuilt', Folder, Name), Contents, { mode: 0o644 });
  }
  return path.join(Root, 'resources');
}

test('the program is put where it can be started', (t) => {
  const Resources = setup(t, Object.fromEntries(TARGETS.map((Name) => [Name, fakeProgram(Name)])));
  for (const Target of TARGETS) {
    const [Platform, Arch] = Target.split('-');
    const File = stageNative(Resources, Platform, Arch);
    assert.equal(path.dirname(File), Resources);
    assert.equal(path.extname(File), Platform === 'win32' ? '.exe' : '');
    if (process.platform !== 'win32') assert.equal(fs.statSync(File).mode & 0o111, 0o111);
  }
});

test('packaging stops rather than ship without it, or with the wrong one', (t) => {
  const Resources = setup(t, {
    'darwin-arm64': fakeProgram('darwin-x64'),
    'linux-x64': '#!/bin/sh\necho not a program\n',
  });
  assert.throws(
    () => stageNative(Resources, 'win32', 'x64'),
    /no showtrak-ping for win32-x64.*Install Rust/
  );
  assert.throws(
    () => stageNative(Resources, 'darwin', 'arm64'),
    /is for darwin-x64, not for darwin-arm64/
  );
  assert.throws(() => stageNative(Resources, 'linux', 'x64'), /not a program/);
});
