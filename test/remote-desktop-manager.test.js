const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CONFIG,
  OFFER,
  load,
  makeSink,
  makeSocket,
  opened,
  settle,
} = require('../test-support/remote-desktop-harness');

// Modules/RemoteDesktopManager: who may see a client's screen, over which connection,
// for how long, and what the audit log says of it.

const WANTED = { ScreenNumber: null, Quality: null };

// --- Idle --------------------------------------------------------------------------

test('a server nobody uses it on loads none of the parts that do the work', () => {
  const H = load();
  H.Manager.SetAvailability(makeSocket(), OFFER);
  assert.deepEqual(H.loadedEarly, []);
  assert.equal(H.Manager._wallIdle(), true);
  assert.equal(H.Manager._sessionCount(), 0);
});

// --- What a client offers -----------------------------------------------------------

test('what a client offers is shown on its entry, and goes with its connection', async () => {
  const H = load();
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  assert.deepEqual(H.lastView(), { ...OFFER, Active: false });
  H.Manager.SetAvailability(Socket, { Available: false, Reason: 'disabled', Control: false });
  // Told apart from this server's own switch.
  assert.equal(H.lastView().Reason, 'client-disabled');
  H.Manager.HandleDisconnect(Socket);
  assert.equal(H.lastView(), null);
  // The client list was loaded again: said once more, for those still here.
  H.Manager.SetAvailability(Socket, OFFER);
  H.state.views.length = 0;
  H.broadcast.emit('ClientConnectionsRestored');
  assert.equal(H.lastView().Available, true);
});

test('a connection that is not proven to be the client offers nothing', async () => {
  const H = load();
  const Stranger = makeSocket({ proven: false });
  H.Manager.SetAvailability(Stranger, OFFER);
  assert.deepEqual(H.lastView(), {
    Available: false,
    Reason: 'unencrypted',
    Control: false,
    ControlReason: null,
    SecureDesktop: null,
    Active: false,
  });
  const [Err] = await H.Manager.Open('client-1', WANTED, 'desktop:1', makeSink());
  assert.match(Err, /needs Client Encryption/);
  assert.equal(Stranger.opens.length, 0, 'and is never sent a token');
  // Said for itself, and not put on record for the client.
  H.Manager.SetAvailability(Stranger, { Available: false, Reason: 'disabled', Control: false });
  assert.equal(H.lastView().Reason, 'client-disabled');
  assert.ok(H.state.views.every(([, , Remember]) => !Remember));

  // Nor can it take over, or withdraw, what the client itself offered.
  const Real = makeSocket();
  H.Manager.SetAvailability(Real, OFFER);
  H.Manager.SetAvailability(Stranger, { Available: false, Reason: 'disabled', Control: false });
  assert.equal(H.lastView().Available, true);
  assert.equal(H.state.views.at(-1)[2], true);
  H.Manager.HandleDisconnect(Stranger);
  assert.equal(H.lastView().Available, true);
  assert.equal((await H.Manager.Open('client-1', WANTED, 'desktop:1', makeSink()))[0], null);
  assert.equal(Stranger.opens.length, 0);
  await H.Manager.CloseAll();
});

// --- Opening ---------------------------------------------------------------------------

test('a session opens on the primary monitor, or on the one asked for', async (t) => {
  const H = await opened(t);
  const { Request, Ms } = H.Socket.opens[0];
  assert.equal(Ms, 10_000);
  assert.match(Request.SessionID, /^r[0-9a-f]{32}$/);
  assert.match(Request.Token, /^[0-9a-f]{64}$/);
  assert.deepEqual(Request.Display, { ScreenNumber: 2, SessionID: '1:1' });
  assert.equal(Request.Preset, 'balanced');
  assert.deepEqual(H.Session, {
    SessionID: Request.SessionID,
    UUID: 'client-1',
    ScreenNumber: 2,
    Quality: 'balanced',
    Control: true,
    ControlReason: null,
    SecureDesktop: 'available',
  });
  assert.equal(H.lastView().Active, true);

  const Other = await opened(t, { open: { ScreenNumber: 1, Quality: 'sharp' } });
  assert.equal(Other.Session.ScreenNumber, 1);
  assert.equal(Other.Socket.opens[0].Request.Preset, 'sharp');
  for (const ScreenNumber of [3, 9]) {
    const [Err] = await Other.Manager.Open(
      'client-1',
      { ScreenNumber, Quality: null },
      'desktop:1',
      makeSink()
    );
    assert.match(Err, /is not connected/);
  }
  assert.equal(Other.Sink.exits.length, 0, 'and what is open stays open');
});

test('a client that is not there, or with the feature off, is not asked', async () => {
  const Off = load({ enabled: false });
  const Socket = makeSocket();
  Off.Manager.SetAvailability(Socket, OFFER);
  const open = (H, UUID = 'client-1') => H.Manager.Open(UUID, WANTED, 'desktop:1', makeSink());
  assert.match((await open(Off))[0], /switched off in ShowTrak Preferences/);
  const On = load();
  assert.match((await open(On))[0], /newer/, 'it has not said it can');
  assert.equal((await open(On, 'nobody'))[0], 'Client not found.');
  On.Manager.SetAvailability(Socket, OFFER);
  Socket.connected = false;
  assert.match((await open(On))[0], /offline/);
  assert.equal(Socket.opens.length, 0);
});

test('a client that refuses, or answers nonsense or nothing, leaves no session', async () => {
  const Answers = [
    [(_, Reply) => Reply(null, { Ok: false, Error: 'No encoder.' }), 'No encoder.'],
    [(_, Reply) => Reply(null, 'sure'), 'The client gave no usable answer.'],
    [(_, Reply) => Reply(new Error('timeout')), 'The client did not answer in time.'],
    [
      () => {
        throw new Error('closed');
      },
      'The client did not answer in time.',
    ],
  ];
  for (const [answer, Expected] of Answers) {
    const H = load();
    const Socket = makeSocket({ answer });
    H.Manager.SetAvailability(Socket, OFFER);
    const Result = await H.Manager.Open('client-1', WANTED, 'desktop:1', makeSink());
    assert.deepEqual(Result, [Expected, null]);
    assert.equal(H.Manager._sessionCount(), 0);
    assert.equal(H.lastView().Active, false);
    assert.equal(H.connect(Socket.opens[0].Request.Token), null, 'its token is void');
    // It may have started after all.
    assert.deepEqual(Socket.sent, [['RemoteDesktopClose', Socket.opens[0].Request.SessionID]]);
    assert.deepEqual(H.state.audit, []);
  }
});

test('another session on a client ends the first, also while that is still opening', async (t) => {
  const H = await opened(t);
  const Second = makeSink();
  const [Err, Session] = await H.Manager.Open('client-1', WANTED, 'desktop:2', Second);
  assert.equal(Err, null);
  assert.deepEqual(H.Sink.exits, [{ SessionID: H.ID, Reason: 'replaced', Error: null }]);
  assert.deepEqual(H.Connection.of('stop'), [{ type: 'stop' }]);
  assert.equal(H.Manager._sessionCount(), 1);

  // The next one is asked for and overtaken before the client has answered.
  H.Socket.answer = null;
  const Third = makeSink();
  const Opening = H.Manager.Open(
    'client-1',
    { ScreenNumber: 1, Quality: null },
    'desktop:2',
    Third
  );
  await settle();
  assert.equal(Second.exits[0].SessionID, Session.SessionID);
  const Fourth = H.Manager.Open('client-1', WANTED, 'desktop:2', makeSink());
  await settle();
  H.Socket.opens.at(-1).Reply(null, { Ok: true });
  H.Socket.opens.at(-2).Reply(null, { Ok: true });
  assert.match((await Opening)[0], /ended before it could be used/);
  assert.equal((await Fourth)[0], null);
  assert.equal(H.Manager._sessionCount(), 1);
  assert.ok(
    H.Socket.sent.some((Sent) => Sent[1] === H.Socket.opens.at(-2).Request.SessionID),
    'and the client was told to stop'
  );
});

// --- The stream ----------------------------------------------------------------------------

test('a token is good for one connection to one session', async (t) => {
  const H = await opened(t);
  const { Token } = H.Socket.opens[0].Request;
  assert.equal(H.connect(Token), null, 'spent');
  assert.equal(H.connect('0'.repeat(64)), null);
  // Even with a claim that went through twice, a session has one connection.
  const { FakeConnection } = require('../test-support/remote-desktop-harness');
  const Extra = new FakeConnection();
  H.endpoint.Attach(H.ID, Extra);
  assert.equal(Extra.terminated, true);
  assert.equal(H.Connection.terminated, false);
  const Nowhere = new FakeConnection();
  H.endpoint.Attach('r-unknown', Nowhere);
  assert.equal(Nowhere.terminated, true);
});

test('the picture reaches the window that opened the session, after it knows of it', async (t) => {
  const H = load();
  t.after(() => H.Manager.CloseAll());
  // The quickest client there is: connected before it even answers.
  let Connection;
  const Socket = makeSocket({
    answer: (Request, Reply) => {
      Connection = H.connect(Request.Token);
      Reply(null, { Ok: true });
    },
  });
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const [, Session] = await H.Manager.Open('client-1', WANTED, 'desktop:1', Sink);
  assert.equal(Connection.paused, true, 'held until the answer has gone to the window');
  assert.equal(Sink.events.length, 0);
  await settle();
  assert.equal(Connection.paused, false);
  assert.deepEqual(Sink.events[0], {
    SessionID: Session.SessionID,
    Type: 'preset',
    Preset: 'balanced',
    Quality: 'balanced',
  });
});

test('frames, their acknowledgements and requests for a key frame are passed on', async (t) => {
  const H = await opened(t);
  const [Frame] = H.Sink.frames;
  assert.deepEqual([Frame.SessionID, Frame.Seq, Frame.Key], [H.ID, 1, true]);
  assert.equal(Frame.Data.length, 100);
  H.Manager.Ack(H.ID, 1, 0, 'desktop:1');
  H.Manager.RequestKeyframe(H.ID, 'desktop:1');
  assert.deepEqual(H.Connection.sent, [{ type: 'ack', seq: 1 }, { type: 'keyframe' }]);
  // The quality, changed on the way.
  H.Manager.SetQuality(H.ID, 'low', 'desktop:1');
  assert.deepEqual(H.Connection.of('preset'), [{ type: 'preset', preset: 'low' }]);
});

test('a quality picked before the stream is there is what the client is told', async (t) => {
  const H = load();
  t.after(() => H.Manager.CloseAll());
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const Wanted = { ScreenNumber: null, Quality: 'balanced' };
  const [, Session] = await H.Manager.Open('client-1', Wanted, 'desktop:1', Sink);
  H.Manager.SetQuality(Session.SessionID, 'low', 'desktop:1');
  const Connection = H.connect(Socket.opens[0].Request.Token);
  await settle();
  assert.deepEqual(Connection.of('preset'), [{ type: 'preset', preset: 'low' }]);
  assert.deepEqual(
    Sink.of('preset').map((Event) => [Event.Preset, Event.Quality]),
    [['low', 'low']]
  );
});

test('nobody but the window that opened a session can do anything with it', async (t) => {
  const H = await opened(t);
  const M = H.Manager;
  M.SetControl(H.ID, true, 'desktop:2');
  M.Input(H.ID, [{ t: 'k', c: 'KeyA', d: true }], 'desktop:2');
  M.Ack(H.ID, 1, 0, 'desktop:2');
  M.RequestKeyframe(H.ID, 'desktop:2');
  M.SetQuality(H.ID, 'low', 'desktop:2');
  M.SecureAttention(H.ID, 'desktop:2');
  M.Close(H.ID, 'desktop:2');
  M.CloseOwnedBy('desktop:2');
  for (const Bad of [null, undefined, {}, [H.ID], 'r-unknown']) M.Close(Bad, 'desktop:1');
  assert.deepEqual(H.Connection.sent, []);
  assert.equal(M._sessionCount(), 1);
});

// --- Into another window ---------------------------------------------------------------------

test('a session goes on in another window, and the client hears of no new one', async (t) => {
  const H = await opened(t);
  H.Manager.SetControl(H.ID, true, 'desktop:1');
  H.Connection.say({ type: 'control', on: true });
  H.Connection.say({ type: 'state', desktop: 'secure', visible: false });
  H.Connection.show(2);
  await settle();
  const Before = { audit: H.state.audit.length, opens: H.Socket.opens.length };
  const Sink = makeSink();
  const Taken = H.Manager.TakeOver('client-1', 'desktop:2', Sink);
  assert.deepEqual([Taken.SessionID, Taken.InControl], [H.ID, true]);
  assert.deepEqual(H.Sink.exits, [{ SessionID: H.ID, Reason: 'moved', Error: null }]);
  assert.equal(Sink.events.length, 0, 'not before the window knows the session');
  await settle();

  // All it missed, and the control it goes on with.
  assert.equal(Sink.of('config')[0].Config.codec, CONFIG.codec);
  assert.equal(Sink.of('state')[0].State.desktop, 'secure');
  assert.equal(Sink.of('preset').length, 1);
  assert.deepEqual(
    Sink.of('control').map((Event) => Event.On),
    [true]
  );
  assert.equal(H.Socket.opens.length, Before.opens);
  assert.equal(H.state.audit.length, Before.audit);
  // The client only hears that the frames in flight are done with, and that a new
  // picture must be one that can be drawn by itself.
  assert.deepEqual(H.Connection.sent.slice(1), [{ type: 'ack', seq: 2 }, { type: 'keyframe' }]);
  H.Connection.show(3);
  assert.equal(Sink.frames.length, 0, 'one that builds on what this window never saw');
  assert.deepEqual(H.Connection.sent.at(-1), { type: 'ack', seq: 3 }, 'but the client goes on');
  H.Connection.show(4, { Key: true });
  H.Connection.show(5);
  assert.deepEqual(
    Sink.frames.map((Frame) => Frame.Seq),
    [4, 5]
  );
  assert.equal(H.Sink.frames.length, 2, 'none to the window that had it');

  // It belongs to that window alone.
  H.Manager.Close(H.ID, 'desktop:1');
  H.Manager.CloseOwnedBy('desktop:1');
  H.Manager.Input(H.ID, [{ t: 'k', c: 'KeyA', d: true }], 'desktop:1');
  assert.equal(H.Manager._sessionCount(), 1);
  assert.deepEqual(H.Connection.of('input'), []);
  assert.equal(H.Manager.IsControlling('desktop:1'), false);
  assert.equal(H.Manager.IsControlling('desktop:2'), true);
  H.Manager.CloseOwnedBy('desktop:2');
  assert.equal(H.Manager._sessionCount(), 0);
});

test('control let go of just before the move stays let go of', async (t) => {
  const H = await opened(t);
  const Sink = makeSink();
  const Taken = H.Manager.TakeOver('client-1', 'desktop:2', Sink);
  assert.equal(Taken.InControl, false);
  await settle();
  assert.deepEqual(Sink.of('control'), []);
});

test('a window that has gone meanwhile is not in the way of the next', async (t) => {
  const H = await opened(t);
  H.Sink.Exit = () => {
    throw new Error('Sender destroyed');
  };
  const [First, Second] = [makeSink(), makeSink()];
  assert.ok(H.Manager.TakeOver('client-1', 'desktop:2', First));
  assert.ok(H.Manager.TakeOver('client-1', 'desktop:3', Second));
  await settle();
  assert.deepEqual([First.events.length, Second.of('config').length], [0, 1]);
});

test('how closely a session is watched counts from its first frame, and only from its own window', async (t) => {
  const H = await opened(t);
  H.Manager.SetAttention(H.ID, 'hidden', 'desktop:9');
  H.Manager.SetAttention(H.ID, 'background', 'desktop:1');
  assert.deepEqual(H.Connection.of('rate'), [{ type: 'rate', fps: 5 }]);
  const Sink = makeSink();
  assert.ok(H.Manager.TakeOver('client-1', 'desktop:2', Sink));
  H.Manager.SetAttention(H.ID, 'active', 'desktop:2');
  assert.deepEqual(H.Connection.of('rate').at(-1), { type: 'rate', fps: null });
});

test('there is nothing to take over without a picture on its way', async (t) => {
  const H = load();
  t.after(() => H.Manager.CloseAll());
  assert.equal(H.Manager.TakeOver('client-1', 'desktop:2', makeSink()), null);
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  await H.Manager.Open('client-1', WANTED, 'desktop:1', makeSink());
  assert.equal(H.Manager.TakeOver('client-1', 'desktop:2', makeSink()), null);
});

test('every window can see that a client has one of its own', async () => {
  const H = load();
  H.Manager.SetAvailability(makeSocket(), OFFER);
  H.Manager.SetPoppedOut('client-1', true);
  assert.equal(H.lastView().Popout, true);
  const Told = H.state.views.length;
  H.Manager.SetPoppedOut('client-1', true);
  assert.equal(H.state.views.length, Told);
  H.Manager.SetPoppedOut('client-1', false);
  assert.deepEqual(H.lastView(), { ...OFFER, Active: false });
});

// --- Control ---------------------------------------------------------------------------------

test('nothing is sent to the mouse and keyboard before the client says it has control', async (t) => {
  const H = await opened(t);
  const Key = [{ t: 'k', c: 'KeyA', d: true }];
  const type = () => H.Manager.Input(H.ID, Key, 'desktop:1');
  type();
  H.Manager.SetControl(H.ID, true, 'desktop:1');
  type();
  H.Manager.SecureAttention(H.ID, 'desktop:1');
  assert.deepEqual(H.Connection.sent, [{ type: 'control', on: true }]);
  H.Connection.say({ type: 'control', on: true });
  type();
  H.Manager.SecureAttention(H.ID, 'desktop:1');
  assert.deepEqual(H.Connection.sent.slice(1), [{ type: 'input', events: Key }, { type: 'sas' }]);
  // Let go: not another key, whether or not the client has heard yet.
  H.Manager.SetControl(H.ID, false, 'desktop:1');
  type();
  assert.equal(H.Connection.of('input').length, 1);
  assert.deepEqual(H.Connection.sent.at(-1), { type: 'control', on: false });
  assert.deepEqual(
    H.Sink.of('control').map((Event) => Event.On),
    [true, false]
  );
});

test('control the client does not offer is not asked for, and nobody can claim it', async (t) => {
  const View = { ...OFFER, Control: false, ControlReason: 'view-only' };
  const H = await opened(t, { offer: View });
  H.Manager.SetControl(H.ID, true, 'desktop:1');
  assert.deepEqual(H.Connection.of('control'), []);
  assert.deepEqual(H.Sink.of('control'), [
    { SessionID: H.ID, Type: 'control', On: false, Reason: 'view-only' },
  ]);
  // A source that says it is in control when nobody asked is told that it is not.
  H.Connection.say({ type: 'control', on: true });
  assert.deepEqual(H.Connection.of('control'), [{ type: 'control', on: false }]);
  H.Manager.Input(H.ID, [{ t: 'x', s: 'secret' }], 'desktop:1');
  assert.equal(H.Connection.of('input').length, 0);
});

test('control withdrawn at the client stops at once', async (t) => {
  const H = await opened(t);
  H.Manager.SetControl(H.ID, true, 'desktop:1');
  H.Connection.say({ type: 'control', on: true });
  H.Connection.say({ type: 'control', on: false, reason: 'permission' });
  H.Manager.Input(H.ID, [{ t: 'x', s: 'secret' }], 'desktop:1');
  assert.equal(H.Connection.of('input').length, 0);
  assert.equal(H.Sink.of('control').at(-1).Reason, 'permission');
});

test('control let go of and asked for again at once is not lost to the late answer', async (t) => {
  const H = await opened(t);
  const ask = (On) => H.Manager.SetControl(H.ID, On, 'desktop:1');
  const type = () => H.Manager.Input(H.ID, [{ t: 'k', c: 'KeyA', d: true }], 'desktop:1');
  // Asked, let go and asked again before the client has answered any of it.
  ask(true);
  ask(false);
  ask(true);
  H.Connection.say({ type: 'control', on: true });
  H.Connection.say({ type: 'control', on: false });
  type();
  assert.equal(H.Connection.of('input').length, 0, 'the client is not in control just now');
  H.Connection.say({ type: 'control', on: true });
  type();
  assert.equal(H.Connection.of('input').length, 1);
  assert.deepEqual(
    H.Sink.of('control').map((Event) => Event.On),
    [true, true],
    'the window never hears of the answer that is out of date'
  );
});

// --- The end ----------------------------------------------------------------------------------

test('a session ends with whatever it depends on, and everyone hears of it once', async (t) => {
  const Ways = [
    ['closed', (H) => H.Manager.Close(H.ID, 'desktop:1'), true],
    ['window-closed', (H) => H.Manager.CloseOwnedBy('desktop:1'), true],
    ['server-closed', (H) => H.Manager.CloseAll(), true],
    ['client-disconnected', (H) => H.Manager.HandleDisconnect(H.Socket), false],
    [
      'display-changed',
      (H) => H.Manager.HandleExit(H.Socket, H.ID, { Reason: 'display-changed', Error: null }),
      false,
    ],
    ['ended-on-client', (H) => H.Connection.say({ type: 'bye', reason: 'ended-on-client' }), true],
    [
      'disabled',
      (H) =>
        H.Manager.SetAvailability(H.Socket, {
          Available: false,
          Reason: 'disabled',
          Control: false,
        }),
      true,
    ],
    [
      'feature-disabled',
      (H) => {
        H.state.enabled = false;
        H.broadcast.emit('RemoteDesktopSettingChanged');
      },
      true,
    ],
    [
      'window-closed',
      (H) => {
        H.Sink.gone = true;
        H.Connection.show(2);
      },
      true,
    ],
  ];
  for (const [Reason, end, Told] of Ways) {
    const H = await opened(t);
    await end(H);
    await settle();
    assert.deepEqual(H.Sink.exits, [{ SessionID: H.ID, Reason, Error: null }], Reason);
    assert.equal(H.Manager._sessionCount(), 0, Reason);
    assert.equal(H.lastView()?.Active ?? false, false, Reason);
    assert.notEqual(H.Connection.readyState, 1, `${Reason}: the picture has stopped`);
    assert.deepEqual(H.Socket.sent, Told ? [['RemoteDesktopClose', H.ID]] : [], Reason);
    assert.equal(H.summaries().at(-1), 'Remote Desktop session on FOH ended');
    const Lines = H.state.logged.filter((Line) => Line.startsWith('Remote Desktop session: '));
    assert.equal(Lines.length, 1, Reason);
    assert.match(Lines[0], /FOH \(client-1\), screen 2, .*\. Ended (by|because) /, Reason);
    // Late words from either side change nothing.
    H.Manager.HandleExit(H.Socket, H.ID, { Reason: 'failed', Error: null });
    H.Connection.emit('close');
    assert.equal(H.Sink.exits.length, 1, Reason);
  }
});

test('a client that is removed, or not in the show that was opened, is let go of', async (t) => {
  for (const leave of [
    (H) => H.broadcast.emit('ClientDeleted', 'client-1'),
    (H) => {
      H.state.clients.clear();
      H.broadcast.emit('ClientConnectionsRestored');
    },
  ]) {
    const H = await opened(t);
    H.broadcast.emit('ClientDeleted', 'client-2');
    H.broadcast.emit('ClientConnectionsRestored');
    await settle();
    assert.equal(H.Sink.exits.length, 0, 'another client, or the same show again');
    leave(H);
    await settle();
    assert.equal(H.Sink.exits[0].Reason, 'client-removed');
    assert.deepEqual(H.Connection.of('stop'), [{ type: 'stop' }]);
  }
});

test('the setting changing without going off ends nothing', async (t) => {
  const H = await opened(t);
  H.broadcast.emit('RemoteDesktopSettingChanged');
  await settle();
  assert.equal(H.Manager._sessionCount(), 1);
});

test('only the connection a session runs on can end it', async (t) => {
  const H = await opened(t);
  H.Manager.HandleExit(makeSocket(), H.ID, { Reason: 'closed', Error: null });
  H.Manager.HandleDisconnect(makeSocket());
  assert.equal(H.Manager._sessionCount(), 1);
});

test('a stream that is cut off waits a moment for the reason, then says so itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Explained = await opened(t);
  Explained.Connection.terminate();
  assert.equal(Explained.Sink.exits.length, 0);
  Explained.Manager.HandleExit(Explained.Socket, Explained.ID, {
    Reason: 'display-changed',
    Error: null,
  });
  assert.equal(Explained.Sink.exits[0].Reason, 'display-changed');

  const H = await opened(t);
  H.Connection.terminate();
  t.mock.timers.tick(2000);
  assert.deepEqual(H.Sink.exits, [
    { SessionID: H.ID, Reason: 'failed', Error: 'The connection was lost.' },
  ]);
});

test('a client that says yes and never sends a picture does not hold a session open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const open = async () => {
    const H = load();
    const Socket = makeSocket();
    H.Manager.SetAvailability(Socket, OFFER);
    const Sink = makeSink();
    await H.Manager.Open('client-1', WANTED, 'desktop:1', Sink);
    return { ...H, Socket, Sink };
  };
  // Never connected.
  const Absent = await open();
  await settle();
  t.mock.timers.tick(20_000);
  assert.match(Absent.Sink.exits[0].Error, /No picture came/);
  // Connected, and nothing more.
  const Mute = await open();
  const Connection = Mute.connect(Mute.Socket.opens[0].Request.Token);
  await settle();
  t.mock.timers.tick(19_000);
  assert.equal(Mute.Sink.exits.length, 0);
  t.mock.timers.tick(1000);
  assert.equal(Mute.Sink.exits[0].Reason, 'failed');
  assert.deepEqual(Connection.of('stop'), [{ type: 'stop' }]);
  // Frames, but none that a picture can start from.
  const Headless = await open();
  const Stream = Headless.connect(Headless.Socket.opens[0].Request.Token);
  await settle();
  Stream.say(CONFIG);
  for (let Seq = 1; Seq <= 20; Seq++) {
    Stream.show(Seq, { Key: false });
    Headless.Manager.Ack(Headless.Socket.opens[0].Request.SessionID, Seq, 0, 'desktop:1');
    t.mock.timers.tick(1000);
  }
  assert.match(Headless.Sink.exits[0].Error, /No picture came/);
});

test('a session that ends while its opening is being recorded was never opened', async () => {
  const H = load();
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  let Recorded;
  H.state.recording = new Promise((Done) => (Recorded = Done));
  const Opening = H.Manager.Open('client-1', WANTED, 'desktop:1', Sink);
  await settle();
  H.Manager.HandleDisconnect(Socket);
  Recorded();
  // The window has had its Exit, for a session it was never told of.
  assert.match((await Opening)[0], /ended before it could be used/);
  assert.equal(Sink.exits.length, 1);
  assert.equal(H.Manager._sessionCount(), 0);
});

// --- The record -----------------------------------------------------------------------------------

test('what is recorded: opened, control taken and let go, ended; never what was seen or typed', async (t) => {
  const H = load();
  t.after(() => H.Manager.CloseAll());
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const [, Session] = await H.Source.RunWithAuditSource('Desktop', () =>
    H.Manager.Open('client-1', WANTED, 'desktop:1', Sink)
  );
  const ID = Session.SessionID;
  const { Token } = Socket.opens[0].Request;
  const Connection = H.connect(Token);
  await settle();
  Connection.say(require('../test-support/remote-desktop-harness').CONFIG);
  Connection.show(1);
  H.Manager.SetControl(ID, true, 'desktop:1');
  // Said twice, as when the desktop changes: one entry.
  Connection.say({ type: 'control', on: true });
  Connection.say({ type: 'control', on: true });
  H.Manager.Input(ID, [{ t: 'x', s: 'hunter2' }], 'desktop:1');
  H.Manager.SetControl(ID, false, 'desktop:1');
  Connection.say({ type: 'control', on: false });
  Connection.say({ type: 'bye', reason: 'closed' });
  await settle();
  assert.deepEqual(H.summaries(), [
    'Opened Remote Desktop on FOH',
    'Took control of FOH',
    'Let go of control of FOH',
    'Remote Desktop session on FOH ended',
  ]);
  assert.deepEqual(new Set(H.state.audit.map((Entry) => Entry.Source)), new Set(['Desktop']));
  assert.deepEqual(H.state.audit[0].Details, ['Screen: 2']);
  assert.deepEqual(H.state.audit[3].Details, [
    'Duration: 0s',
    'Control taken: yes',
    'Disconnected.',
  ]);
  const Everything = JSON.stringify([H.state.audit, H.state.logged, H.state.views, Sink.exits]);
  for (const Secret of ['hunter2', Token]) assert.ok(!Everything.includes(Secret));
});

// --- The wall ---------------------------------------------------------------------------------------

test('the wall asks each client over its proven connection, and shows why it cannot', async (t) => {
  const H = load({
    clients: new Map([
      ['client-1', { UUID: 'client-1', Online: true }],
      ['client-2', { UUID: 'client-2', Online: true }],
      ['client-3', { UUID: 'client-3', Online: false }],
    ]),
  });
  t.after(() => H.Manager.CloseAll());
  const One = makeSocket();
  const Two = makeSocket({ uuid: 'client-2', proven: false });
  H.Manager.SetAvailability(One, OFFER);
  H.Manager.SetAvailability(Two, OFFER);
  const Told = [];
  const Tiles = ['client-1', 'client-2', 'client-3'].map((UUID) => ({ UUID, ScreenNumber: null }));
  const Request = { Tiles, IntervalMs: 1000, MaxWidth: 320, MaxHeight: 180 };
  H.Manager.SetWall('desktop:2', Request, (Still) => Told.push(Still), true);
  await new Promise((Done) => setTimeout(Done, 200));
  assert.deepEqual(One.stills, [
    {
      Display: { ScreenNumber: 1, SessionID: null },
      MaxWidth: 320,
      MaxHeight: 180,
      Quality: 70,
      Since: null,
    },
  ]);
  assert.equal(Two.stills.length, 0);
  const By = Object.fromEntries(Told.map((Still) => [Still.UUID, Still]));
  assert.equal(By['client-1'].Image.length, 3);
  assert.match(By['client-2'].Error, /needs Client Encryption/);
  assert.match(By['client-3'].Error, /offline/);
  assert.equal(H.Manager._sessionCount(), 0, 'pictures on the wall are no session');
  assert.deepEqual(H.state.audit, []);
  H.Manager.CloseOwnedBy('desktop:2');
  assert.equal(H.Manager._wallIdle(), true);
});
