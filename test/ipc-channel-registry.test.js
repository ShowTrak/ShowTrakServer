const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  INVOKE_CHANNELS,
  SUBSCRIBE_CHANNELS,
  SEND_CHANNELS,
} = require('../dist/Modules/IPCRegistry/channels');

const SRC_DIR = path.join(__dirname, '..', 'dist');

// Recursively collect .js files under a directory.
function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

// Extract the string literal channel names passed to a given call form, e.g.
// RPC.handle('X', ...) -> ['X'].
function extractCallChannels(source, callPattern) {
  const names = new Set();
  const regex = new RegExp(`${callPattern}\\(\\s*'([^']+)'`, 'g');
  let match;
  while ((match = regex.exec(source)) !== null) {
    names.add(match[1]);
  }
  return names;
}

// Main process source: main.js plus any registrar modules under src/main, and
// the shared self-updater (@showtrak/protocol/electron-main), which registers
// the AppUpdate:* channels on the RPC object it is handed.
function readMainProcessSource() {
  const files = [
    path.join(SRC_DIR, 'main.js'),
    ...collectJsFiles(path.join(SRC_DIR, 'main')),
    path.join(__dirname, '..', 'shared', 'dist', 'electron-main', 'app-updater.js'),
  ];
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

test('every RPC.handle channel is declared in the INVOKE registry', () => {
  const source = readMainProcessSource();
  const handlerChannels = extractCallChannels(source, 'RPC\\.handle');
  const registry = new Set(INVOKE_CHANNELS);

  const undeclared = [...handlerChannels].filter((name) => !registry.has(name)).sort();
  assert.deepEqual(
    undeclared,
    [],
    `RPC.handle channels missing from IPCRegistry INVOKE_CHANNELS (renderer would be blocked): ${undeclared.join(', ')}`
  );
});

test('every INVOKE registry channel has a matching RPC.handle handler', () => {
  const source = readMainProcessSource();
  const handlerChannels = extractCallChannels(source, 'RPC\\.handle');

  const dead = INVOKE_CHANNELS.filter((name) => !handlerChannels.has(name)).sort();
  assert.deepEqual(
    dead,
    [],
    `INVOKE_CHANNELS entries with no RPC.handle handler (dead allowlist entries): ${dead.join(', ')}`
  );
});

test('the one-way channels listened to are exactly the ones declared', () => {
  const listened = extractCallChannels(readMainProcessSource(), 'RPC\\.on');
  assert.deepEqual([...listened].sort(), [...SEND_CHANNELS].sort());
});

test('IPC registry channel lists contain no duplicates', () => {
  assert.equal(new Set(SEND_CHANNELS).size, SEND_CHANNELS.length, 'duplicate SEND channel');
  assert.equal(new Set(INVOKE_CHANNELS).size, INVOKE_CHANNELS.length, 'duplicate INVOKE channel');
  assert.equal(
    new Set(SUBSCRIBE_CHANNELS).size,
    SUBSCRIBE_CHANNELS.length,
    'duplicate SUBSCRIBE channel'
  );
});

test('preload bridge only invokes/subscribes channels declared in the registry', () => {
  const bridge = fs.readFileSync(path.join(SRC_DIR, 'bridge_main.js'), 'utf8');
  const invokeRegistry = new Set(INVOKE_CHANNELS);
  const subscribeRegistry = new Set(SUBSCRIBE_CHANNELS);

  const bridgeInvokes = extractCallChannels(bridge, 'invoke');
  const bridgeSubscribes = extractCallChannels(bridge, 'subscribe');

  const badInvokes = [...bridgeInvokes].filter((name) => !invokeRegistry.has(name)).sort();
  const badSubscribes = [...bridgeSubscribes].filter((name) => !subscribeRegistry.has(name)).sort();

  assert.deepEqual(
    badInvokes,
    [],
    `bridge invoke() channels not in registry: ${badInvokes.join(', ')}`
  );
  assert.deepEqual(
    badSubscribes,
    [],
    `bridge subscribe() channels not in registry: ${badSubscribes.join(', ')}`
  );
});

// The preload bridge is sandboxed and cannot require the registry at runtime, so
// it inlines the allowlists (as `<NAME>_LIST` arrays that feed Sets; drift is
// also a compile error via the type-only registry imports in bridge_main.ts).
// These assertions re-check at runtime that the inline copies stay
// byte-for-set identical to the registry.
function extractInlineList(source, varName) {
  const block = source.match(new RegExp(`${varName}_LIST = \\[([\\s\\S]*?)\\]`));
  if (!block) return null;
  return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('bridge inline INVOKE allowlist matches the registry exactly', () => {
  const bridge = fs.readFileSync(path.join(SRC_DIR, 'bridge_main.js'), 'utf8');
  const inline = extractInlineList(bridge, 'INVOKE_CHANNEL');
  assert.ok(inline, 'could not find inline INVOKE_CHANNEL_LIST array in bridge_main.js');
  assert.deepEqual([...inline].sort(), [...INVOKE_CHANNELS].sort());
});

test('bridge inline SUBSCRIBE allowlist matches the registry exactly', () => {
  const bridge = fs.readFileSync(path.join(SRC_DIR, 'bridge_main.js'), 'utf8');
  const inline = extractInlineList(bridge, 'SUBSCRIBE_CHANNEL');
  assert.ok(inline, 'could not find inline SUBSCRIBE_CHANNEL_LIST array in bridge_main.js');
  assert.deepEqual([...inline].sort(), [...SUBSCRIBE_CHANNELS].sort());
});

// One-way channels have no list in the bridge: there is no generic "send this" a
// page could reach, only calls that name their channel (typed SendChannel).
test('the bridge sends one way on exactly the declared channels', () => {
  const bridge = fs.readFileSync(path.join(SRC_DIR, 'bridge_main.js'), 'utf8');
  const sent = extractCallChannels(bridge, '[^.\\w]send');
  assert.deepEqual([...sent].sort(), [...SEND_CHANNELS].sort());
});
