const test = require('node:test');
const assert = require('node:assert/strict');

const { KEY_A, KEY_B, settle, setup } = require('../test-support/client-namespace-harness');

// Which connection is the client proven: the one judgement the Live Terminal and
// running as administrator go by. It is made once, when an adopted client is let
// in: the connection is encrypted and presented the key on record for the
// client, or the first key the client has shown. Before this, whatever was
// encrypted counted, and under Preferred and Off a different key simply
// replaced the one on record, so a second machine using a client's ID was the
// client as soon as it connected.
//
// What an unproven connection is kept from: terminal-proven.test.js,
// elevation-proven.test.js and administrator-runs.test.js.

const KEY_C = 'c'.repeat(64);
const PROVEN_ROOM = 'proven/client-1';

// --- Who is proven ----------------------------------------------------------------

test('a connection that presents the key on record is the client proven, whatever the setting', async () => {
  for (const mode of ['Preferred', 'Required', 'Off']) {
    const H = await setup({ mode, keys: { 'client-1': KEY_A } });
    const socket = await H.connect({ encrypted: true, key: KEY_A });
    assert.equal(socket.Proven, true, mode);
    // The room of what only a proven connection is sent.
    assert.equal(socket.rooms.has(PROVEN_ROOM), true, mode);
    assert.deepEqual(H.calls.keyChange, [], mode);
  }
});

test('so is the one that shows the first key for its client, which is on record from then on', async () => {
  for (const mode of ['Preferred', 'Required']) {
    const H = await setup({ mode });
    const socket = await H.connect({ encrypted: true, key: KEY_A });
    assert.equal(socket.Proven, true, mode);
    assert.equal(socket.rooms.has(PROVEN_ROOM), true, mode);
    assert.equal(H.store.get('client-1'), KEY_A, mode);
  }
});

// Under Off nothing is offered, and the client's own connections are plain. A first
// key there comes from whatever names the client's ID: on record it would be the
// client proven from then on, and the client itself the one with a different key.
test('not while the setting is Off: a first key is not put on record there', async () => {
  const H = await setup({ mode: 'Off' });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  assert.equal(socket.Blocked, false);
  assert.equal(socket.rooms.has('client-1'), true);
  assert.equal(socket.Proven, false);
  assert.equal(socket.rooms.has(PROVEN_ROOM), false);
  assert.equal(H.store.has('client-1'), false, 'the key of a passer-by is on record');
  assert.deepEqual(H.calls.trusted, []);
  assert.deepEqual(H.calls.keyChange, []);
});

test('a plain connection is not, whatever key it claims', async () => {
  for (const mode of ['Preferred', 'Off']) {
    for (const key of [undefined, KEY_A]) {
      const H = await setup({ mode, keys: { 'client-1': KEY_A } });
      const socket = await H.connect({ encrypted: false, key });
      // Let in as before, and in the client's own room for everything else.
      assert.equal(socket.Blocked, false, mode);
      assert.equal(socket.rooms.has('client-1'), true, mode);
      assert.equal(socket.Proven, false, mode);
      assert.equal(socket.rooms.has(PROVEN_ROOM), false, mode);
    }
  }
});

test('nor is an encrypted one without a usable key', async () => {
  for (const mode of ['Preferred', 'Off']) {
    for (const key of [undefined, 'not-a-key', 42]) {
      // With a key on record for the client, and with none.
      for (const keys of [{ 'client-1': KEY_A }, {}]) {
        const H = await setup({ mode, keys });
        const socket = await H.connect({ encrypted: true, key });
        assert.equal(socket.Blocked, false, mode);
        assert.equal(socket.Proven, false, `${mode} ${String(key)}`);
        assert.equal(socket.rooms.has(PROVEN_ROOM), false, mode);
        assert.deepEqual(H.calls.trusted, [], 'and nothing is put on record');
      }
    }
  }
});

test('nor is one with a different key from the one on record, which is kept', async () => {
  for (const mode of ['Preferred', 'Off']) {
    const H = await setup({ mode, keys: { 'client-1': KEY_A } });
    const socket = await H.connect({ encrypted: true, key: KEY_B });
    // Still let in, as it always was outside Required.
    assert.equal(socket.Blocked, false, mode);
    assert.equal(socket.rooms.has('client-1'), true, mode);
    assert.ok(socket.handlers().includes('Heartbeat'), mode);
    assert.equal(socket.Proven, false, mode);
    // Under Off the client's own connections are plain, so this one is not held
    // against it: its entry would send the operator to Reset Encryption Key, which
    // gives the record away.
    assert.equal(socket.KeyChanged, mode === 'Preferred', mode);
    assert.equal(H.calls.keyChange.length, mode === 'Preferred' ? 1 : 0, mode);
    assert.equal(socket.rooms.has(PROVEN_ROOM), false, mode);
    // The record is what it was: nothing replaced it.
    assert.equal(H.store.get('client-1'), KEY_A, mode);
    assert.deepEqual(H.calls.trusted, [], mode);
  }
});

test('the client itself stays proven beside a connection with a different key, whichever came first', async () => {
  for (const mode of ['Preferred', 'Off']) {
    const First = await setup({ mode, keys: { 'client-1': KEY_A } });
    const Client = await First.connect({ encrypted: true, key: KEY_A });
    const Other = await First.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });
    assert.deepEqual([Client.Proven, Other.Proven], [true, false], mode);

    const Second = await setup({ mode, keys: { 'client-1': KEY_A } });
    const Early = await Second.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });
    const Late = await Second.connect({ encrypted: true, key: KEY_A });
    assert.deepEqual([Early.Proven, Late.Proven], [false, true], mode);
    assert.equal(Second.store.get('client-1'), KEY_A, mode);
  }
});

test('a third key is no nearer to the record than the second was', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  await H.connect({ encrypted: true, key: KEY_B });
  const Third = await H.connect({ encrypted: true, key: KEY_C });
  assert.equal(Third.Proven, false);
  assert.equal(H.store.get('client-1'), KEY_A);
});

test('while the client keys cannot be read no connection is proven', async () => {
  for (const mode of ['Preferred', 'Required', 'Off']) {
    const H = await setup({ mode, keys: { 'client-1': KEY_A } });
    H.state.keysUnreadable = true;
    // Any key then looks like a first one, the right one and a wrong one alike.
    for (const key of [KEY_A, KEY_B]) {
      const socket = await H.connect({ encrypted: true, key });
      assert.equal(socket.Blocked, false, mode);
      assert.equal(socket.Proven, false, mode);
      assert.equal(socket.rooms.has(PROVEN_ROOM), false, mode);
    }
    assert.deepEqual(H.calls.keyChange, [], 'nor is it called a different key');
  }
});

test('Required is as it was: a different key is refused, and nothing of it is proven', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(socket.Blocked, true);
  assert.equal(socket.Proven, false);
  assert.equal(socket.rooms.has(PROVEN_ROOM), false);
  assert.equal(H.store.get('client-1'), KEY_A);
  assert.deepEqual(H.calls.keyChange, []);
});

// --- Connections that are never judged ---------------------------------------------

test('a connection that was never judged is not proven: one waiting to be adopted, or told it already is', async () => {
  // Nobody knows this machine yet.
  const Waiting = await setup({ known: [] });
  const Pending = await Waiting.connect({ adopted: false, encrypted: true, key: KEY_A });
  assert.equal(Pending.Proven, false);
  assert.equal(Pending.rooms.has(PROVEN_ROOM), false);

  // A known client's ID, on a connection that says it is not adopted: it is told
  // that it is, and from then on its terminal and administrator answers are
  // listened to. It was never judged, so they count for nothing.
  const Said = [];
  const terminal = {
    SetAvailability: (socket) => Said.push(['terminal', socket.Proven]),
    HandleOutput() {},
    HandleExit() {},
    HandleDisconnect() {},
  };
  const elevation = {
    SetAvailability: (socket) => Said.push(['elevation', socket.Proven]),
    HandleDisconnect() {},
  };
  const H = await setup({ terminal, elevation, keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ adopted: false, encrypted: true, key: KEY_A });
  await socket.trigger('AdoptionHeartbeat', { Hostname: 'copy' });
  assert.equal(socket.Adopted, true);
  assert.equal(socket.Proven, false);
  assert.equal(socket.rooms.has(PROVEN_ROOM), false);
  await socket.trigger('TerminalAvailability', {
    Available: true,
    Shells: [{ ID: 'sh', Label: 'sh' }],
  });
  await socket.trigger('ElevationAvailability', { Available: true, Mode: 'native' });
  assert.deepEqual(Said, [
    ['terminal', false],
    ['elevation', false],
  ]);
});

// --- What the client's entry is told -----------------------------------------------

test("the client's entry says a connection has a different key, and whether it is all there is of the client", async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const Other = await H.connect({ encrypted: true, key: KEY_B, address: '::ffff:10.0.0.9' });
  // Alone: it may be the client itself, reset or reinstalled.
  assert.deepEqual(H.calls.keyChange, [['client-1', { Addresses: ['10.0.0.9'], Alone: true }]]);

  // The client proven arrives: the other one is then another machine.
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(H.calls.keyChange.at(-1), [
    'client-1',
    { Addresses: ['10.0.0.9'], Alone: false },
  ]);

  // Socket.IO has taken a closing socket out of the namespace by the time its
  // disconnect is handled.
  H.sockets.delete(Client.id);
  H.rooms.set('client-1', new Set([Other.id]));
  await Client.trigger('disconnect', 'transport close');
  await settle();
  assert.deepEqual(H.calls.keyChange.at(-1), [
    'client-1',
    { Addresses: ['10.0.0.9'], Alone: true },
  ]);

  H.sockets.delete(Other.id);
  H.rooms.delete('client-1');
  await Other.trigger('disconnect', 'transport close');
  await settle();
  assert.deepEqual(H.calls.keyChange.at(-1), ['client-1', null]);
});

test('every address such a connection comes from is named once, and a plain one is not counted', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  await H.connect({ encrypted: true, key: KEY_C, address: '10.0.0.20' });
  await H.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });
  await H.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });
  await H.connect({ encrypted: false, address: '10.0.0.30' });
  assert.deepEqual(H.calls.keyChange.at(-1), [
    'client-1',
    { Addresses: ['10.0.0.20', '10.0.0.9'], Alone: true },
  ]);
});

test('a client with nothing but proven or plain connections is told nothing of the kind', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  const Plain = await H.connect({ encrypted: false });
  assert.deepEqual([Client.Proven, Plain.Proven], [true, false]);
  for (const socket of [Plain, Client]) {
    H.sockets.delete(socket.id);
    await socket.trigger('disconnect', 'transport close');
  }
  await settle();
  assert.deepEqual(H.calls.keyChange, []);
});

test('it is said again when the client list is loaded again', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  await H.connect({ encrypted: true, key: KEY_B });
  H.calls.keyChange.length = 0;
  H.broadcast.emit('ClientListLoaded');
  await settle();
  assert.deepEqual(H.calls.keyChange, [['client-1', { Addresses: ['10.0.0.5'], Alone: true }]]);
});

// --- The setting changes, the key is accepted --------------------------------------

test('switching to Required drops a connection that was let in with a different key, to be refused', async () => {
  const H = await setup({ known: ['client-1', 'client-2'], keys: { 'client-1': KEY_A } });
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  const Other = await H.connect({ encrypted: true, key: KEY_B });
  const Unrelated = await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_C });

  await H.changeMode('Required');
  assert.equal(Other.conn.closed, 1);
  assert.equal(Client.conn.closed, 0);
  assert.equal(Unrelated.conn.closed, 0);
});

test('Required also drops an encrypted connection that showed no key, once clients have had time to switch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await setup({ known: ['client-1', 'client-2'], keys: { 'client-1': KEY_A } });
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  // Let in under Preferred as a plain one would have been. Under Required it
  // would be refused, and until it comes back it is sent what the client is.
  const NoKey = await H.connect({ encrypted: true });
  const Unrelated = await H.connect({ uuid: 'client-2', encrypted: true });
  assert.deepEqual([NoKey.Proven, NoKey.KeyChanged, !!NoKey.Transport], [false, false, true]);

  await H.changeMode('Required');
  t.mock.timers.tick(14_000);
  assert.deepEqual([NoKey.conn.closed, Unrelated.conn.closed], [0, 0]);
  t.mock.timers.tick(2_000);
  assert.deepEqual([NoKey.conn.closed, Unrelated.conn.closed], [1, 1]);
  assert.equal(Client.conn.closed, 0);
});

test('switching to Off drops one too: its key is no longer held against the client', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  const Other = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(Other.KeyChanged, true);
  await H.changeMode('Off');
  assert.equal(Other.conn.closed, 1);
  assert.equal(Client.conn.closed, 0);
});

test('leaving Off, an encrypted connection that is not the client proven comes back to be judged, after the time clients get to switch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['Preferred', 'Required']) {
    const H = await setup({
      mode: 'Off',
      known: ['client-1', 'client-2'],
      keys: { 'client-1': KEY_A },
    });
    const Client = await H.connect({ encrypted: true, key: KEY_A });
    const Plain = await H.connect({ encrypted: false });
    // Neither was looked at under Off: a different key, and a first one.
    const Other = await H.connect({ encrypted: true, key: KEY_B });
    const First = await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_C });
    // And one that showed no key, which is no different key either.
    const NoKey = await H.connect({ encrypted: true });
    assert.deepEqual(
      [Other.KeyChanged, First.Proven, H.store.has('client-2'), NoKey.Proven],
      [false, false, false, false]
    );

    // Not at the switch: dropped then, whatever uses client-2's ID would be back
    // with the first key before the client itself has changed to TLS. Where a
    // different key is on record there is no first key to wait for.
    await H.changeMode(mode);
    assert.deepEqual([Other.conn.closed, First.conn.closed, NoKey.conn.closed], [1, 0, 0], mode);
    H.sockets.delete(Other.id);
    t.mock.timers.tick(14_000);
    assert.deepEqual([First.conn.closed, First.Proven, NoKey.conn.closed], [0, false, 0], mode);
    t.mock.timers.tick(2_000);
    assert.deepEqual([Other.conn.closed, First.conn.closed, NoKey.conn.closed], [1, 1, 1], mode);
    assert.equal(Client.conn.closed, 0, mode);
    // A plain one is left to the setting itself: Required drops it, to be refused.
    assert.equal(Plain.conn.closed, mode === 'Required' ? 1 : 0, mode);
  }
});

test('one that has gone by then is left alone, and so are all of them back under Off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await setup({ mode: 'Off', known: ['client-1', 'client-2'] });
  const Gone = await H.connect({ encrypted: true, key: KEY_B });
  const Stays = await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_C });
  await H.changeMode('Preferred');
  H.sockets.delete(Gone.id);
  t.mock.timers.tick(16_000);
  assert.deepEqual([Gone.conn.closed, Stays.conn.closed], [0, 1]);

  const Back = await setup({ mode: 'Off' });
  const Unjudged = await Back.connect({ encrypted: true, key: KEY_B });
  await Back.changeMode('Preferred');
  // The client itself has given its first key in the meantime. Under Off that is
  // not held against the other connection either.
  Back.store.set('client-1', KEY_A);
  await Back.changeMode('Off');
  t.mock.timers.tick(60_000);
  assert.equal(Unjudged.conn.closed, 0);
  // It is still to be judged when Off is left again, and with that key on record
  // there is nothing to wait for.
  await Back.changeMode('Required');
  assert.equal(Unjudged.conn.closed, 1);
});

test('each change of the setting starts that time again, and loses none of them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Off, Preferred and then Required: dropped once, when the time Required gives is up.
  const H = await setup({ mode: 'Off' });
  const Later = await H.connect({ encrypted: true, key: KEY_B });
  await H.changeMode('Preferred');
  t.mock.timers.tick(10_000);
  await H.changeMode('Required');
  t.mock.timers.tick(10_000);
  assert.equal(Later.conn.closed, 0);
  t.mock.timers.tick(6_000);
  assert.equal(Later.conn.closed, 1);

  // Off, Required and back to Preferred: when the time since the last of them is up.
  const Back = await setup({ mode: 'Off' });
  const Sooner = await Back.connect({ encrypted: true, key: KEY_B });
  await Back.changeMode('Required');
  t.mock.timers.tick(10_000);
  await Back.changeMode('Preferred');
  t.mock.timers.tick(14_000);
  assert.equal(Sooner.conn.closed, 0);
  t.mock.timers.tick(2_000);
  assert.equal(Sooner.conn.closed, 1);

  // Off, Preferred, then Required until after the first time would have been up,
  // and Preferred again before Required's own is: nothing else would judge it.
  const Hole = await setup({ mode: 'Off' });
  const Kept = await Hole.connect({ encrypted: true, key: KEY_B });
  await Hole.changeMode('Preferred');
  t.mock.timers.tick(10_000);
  await Hole.changeMode('Required');
  t.mock.timers.tick(6_000);
  await Hole.changeMode('Preferred');
  t.mock.timers.tick(14_000);
  assert.equal(Kept.conn.closed, 0);
  t.mock.timers.tick(2_000);
  assert.equal(Kept.conn.closed, 1);

  // Off again in between: the time runs from when Off was left the second time.
  const Twice = await setup({ mode: 'Off' });
  const Early = await Twice.connect({ encrypted: true, key: KEY_B });
  await Twice.changeMode('Preferred');
  t.mock.timers.tick(5_000);
  await Twice.changeMode('Off');
  t.mock.timers.tick(9_000);
  await Twice.changeMode('Preferred');
  t.mock.timers.tick(14_000);
  assert.equal(Early.conn.closed, 0);
  t.mock.timers.tick(2_000);
  assert.equal(Early.conn.closed, 1);

  // The same for a plain connection when Required is set a second time.
  const Again = await setup();
  const Plain = await Again.connect({ encrypted: false });
  await Again.changeMode('Required');
  t.mock.timers.tick(5_000);
  await Again.changeMode('Preferred');
  t.mock.timers.tick(5_000);
  await Again.changeMode('Required');
  t.mock.timers.tick(14_000);
  assert.equal(Plain.conn.closed, 0);
  t.mock.timers.tick(2_000);
  assert.equal(Plain.conn.closed, 1);
});

test('only a connection that was let in under Off, as a client this server knows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Waiting to be adopted: never judged, and not in any client's room.
  const H = await setup({ mode: 'Off' });
  const Pending = await H.connect({ uuid: 'new-1', adopted: false, encrypted: true, key: KEY_C });
  assert.equal(Pending.Transport, undefined);
  await H.changeMode('Preferred');
  t.mock.timers.tick(60_000);
  assert.equal(Pending.conn.closed, 0);

  // Let in under Required while the keys could not be read: judged there, and it
  // would come back no different.
  const Other = await setup({ mode: 'Required' });
  Other.state.keysUnreadable = true;
  const Unrecorded = await Other.connect({ encrypted: true, key: KEY_B });
  assert.deepEqual([!!Unrecorded.Transport, Unrecorded.Proven], [true, false]);
  await Other.changeMode('Preferred');
  t.mock.timers.tick(60_000);
  assert.equal(Unrecorded.conn.closed, 0);

  // Let in with no key once the setting was Preferred: judged there as well.
  const After = await setup({ mode: 'Off' });
  const Waits = await After.connect({ encrypted: true, key: KEY_B });
  await After.changeMode('Preferred');
  const NoKey = await After.connect({ encrypted: true });
  assert.deepEqual([NoKey.Proven, !!NoKey.Transport], [false, true]);
  t.mock.timers.tick(16_000);
  assert.deepEqual([Waits.conn.closed, NoKey.conn.closed], [1, 0]);
});

test('a connection that Required has refused is not dropped again when that time is up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await setup({ keys: { 'client-1': KEY_A } });
  await H.changeMode('Required');
  const Refused = await H.connect({ encrypted: true, key: KEY_B });
  // An older client, which keeps the connection it was refused on.
  const Plain = await H.connect({ encrypted: false });
  assert.deepEqual([Refused.Blocked, Refused.Encrypted], [true, true]);
  assert.deepEqual([Plain.Blocked, Plain.Encrypted], [true, false]);
  t.mock.timers.tick(16_000);
  assert.deepEqual([Refused.conn.closed, Plain.conn.closed], [0, 0]);
});

// All that is seen of such a drop otherwise is a client that went and came back.
test('the log says which connection is dropped to be judged, and why, and never its key', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['Preferred', 'Required']) {
    const H = await setup({
      mode: 'Off',
      known: ['client-1', 'client-2'],
      keys: { 'client-1': KEY_A },
    });
    await H.connect({ encrypted: true, key: KEY_A });
    const Other = await H.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });
    await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_C, address: '::ffff:10.0.0.7' });
    await H.changeMode(mode);
    // Dropped at the switch, it has gone by the time the others are judged.
    H.sockets.delete(Other.id);
    t.mock.timers.tick(16_000);
    assert.deepEqual(
      H.calls.logged.filter((Line) => Line.includes('dropped')),
      [
        'A connection of client client-1 from 10.0.0.9 is dropped to be judged afresh: the key it presented is not the one on record',
        'A connection of client client-2 from 10.0.0.7 is dropped to be judged afresh: it was let in without its key being checked against the record',
      ],
      mode
    );
    const Keys = [KEY_A, KEY_B, KEY_C];
    assert.deepEqual(
      H.calls.logged.filter((Line) => Keys.some((Key) => Line.includes(Key))),
      [],
      mode
    );
  }
});

test('accepting the key lets the connection that presented it come back as the client proven', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const Before = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(Before.Proven, false);

  // What Reset Encryption Key does (ClientManager.ResetEncryptionKey): the key
  // on record is forgotten, and the client's connections are dropped.
  H.store.delete('client-1');
  H.broadcast.emit('ClientEncryptionKeyReset', 'client-1');
  assert.equal(Before.conn.closed, 1);
  H.sockets.delete(Before.id);
  await Before.trigger('disconnect', 'transport close');
  await settle();
  assert.deepEqual(H.calls.keyChange.at(-1), ['client-1', null]);

  const After = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(After.Proven, true);
  assert.equal(H.store.get('client-1'), KEY_B);
  assert.equal(After.rooms.has(PROVEN_ROOM), true);
});
