const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DENIED,
  SILENT,
  RECONNECT_MS,
  hamlet,
  settle,
  waitFor,
  withCheck,
} = require('../test-support/qlab5-harness');

// A QLab 5 check that is to watch running cues, when QLab does not tell it which
// cues are running: it denies the question, leaves it open, or has not answered
// yet. The fake QLab is described in test-support/qlab5-harness.js.

const CUE_5 = { uniqueID: 'C5', number: '5', name: 'Walk in' };
const cueSettings = { CheckRunningCues: true, RunningCues: ['5'] };
const cueDetail = (check) => {
  const result = check.run();
  const sub = (result.SubChecks || []).find((entry) => entry.Key === 'cues');
  return [sub && sub.Detail, result.Degraded];
};

test('qlab5 says so when QLab denies it the running cues it is to watch', async (t) => {
  // The passcode is wrong from the start. Cue 5 is running, and the check cannot know.
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '9999' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the refusal to be shown');
    const result = check.run();
    assert.deepEqual(
      [result.Success, result.Degraded, result.DegradedReason],
      [true, true, DENIED]
    );
    assert.deepEqual(result.SubChecks[0], {
      Key: 'cues',
      Label: 'Cues running',
      Ok: false,
      Detail: DENIED,
    });
    // It stays so, heartbeat after heartbeat, and the passcode is not sent again.
    for (let i = 0; i < 3; i++) await check.heartbeat();
    assert.deepEqual(cueDetail(check), [DENIED, true]);
    assert.deepEqual(qlab.passcodes(), [['/connect', '9999']]);
  });
});

// The connection belongs to the target and the passcode: with the passcode left out,
// the corrected one was not used until the Server or QLab was restarted.
test('qlab5 uses a passcode that is corrected on the check at once', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '9999' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the refusal to be shown');
    assert.equal((await check.act('go')).Success, false);
    check.target.Settings.Passcode = '1111';
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the corrected passcode to be used');
    assert.equal(check.run().Degraded, undefined);
    assert.equal((await check.act('go')).Success, true);
    assert.deepEqual(qlab.passcodes(), [
      ['/connect', '9999'],
      ['/connect', '1111'],
    ]);
  });
});

// The form saves while a passcode is being typed, so each beginning of it would be a
// connection of its own that hands QLab a wrong passcode, and QLab counts those.
// QLab's passcodes are four digits: nothing shorter is sent.
test('qlab5 sends no passcode that is still being typed', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '1' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the refusal to be shown');
    for (const typed of ['11', '111', ' 111 ']) {
      check.target.Settings.Passcode = typed;
      check.run();
      await settle();
      assert.deepEqual(cueDetail(check), [DENIED, true], typed);
    }
    assert.deepEqual(qlab.passcodes(), []);
    check.target.Settings.Passcode = ' 1111 ';
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the whole passcode to be used');
    assert.deepEqual(qlab.passcodes(), [['/connect', '1111']]);
    // One that is longer than QLab's own is whole too, and is sent as it stands.
    check.target.Settings.Passcode = '11111';
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the longer passcode to be refused');
    assert.deepEqual(qlab.passcodes().at(-1), ['/connect', '11111']);
  });
});

// Whatever differs in the passcode makes it another connection, and nothing of the
// passcode can be read from the name a connection is kept under.
test('qlab5 keeps a connection for each passcode, under a name that does not hold it', () => {
  const { BuildKey } = require('../dist/Modules/MonitoringMethods/_qlab-connection.js');
  const key = (Passcode) =>
    BuildKey({ Address: 'QLab.local', Port: 53000, Workspace: 'A', Passcode });
  const passcodes = ['', '1234', '1235', '2234', 'abcd', 'ABCD', ' 1234', '12345'];
  const keys = passcodes.map(key);
  assert.equal(new Set(keys).size, passcodes.length);
  assert.deepEqual(passcodes.map(key), keys, 'the same passcode is the same connection');
  for (const [at, passcode] of passcodes.entries()) {
    if (passcode.trim().length < 4) continue;
    assert.equal(keys[at].toLowerCase().includes(passcode.trim().toLowerCase()), false, keys[at]);
  }
  assert.match(keys[1], /^qlab\.local\|53000\|/);
});

// The mode is denied to the same passcodes as the running cues. A check that watches
// it and is not told must not be green either.
test('qlab5 says so for the mode as well when QLab denies it the workspace', async (t) => {
  const settings = { Passcode: '9999', CheckMode: true, ExpectedMode: 'show' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ check }) => {
    await waitFor(() => check.run().Degraded, 'the refusal to be shown');
    const result = check.run();
    assert.deepEqual([result.Success, result.DegradedReason], [true, DENIED]);
    assert.deepEqual(result.SubChecks, [
      { Key: 'mode', Label: 'Workspace mode', Ok: false, Detail: DENIED },
    ]);
  });
});

test('qlab5 that watches neither is as it was when QLab denies it the workspace', async (t) => {
  const settings = { Passcode: '9999' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ check }) => {
    await waitFor(() => check.run().Success, 'the workspace to be found');
    await check.heartbeat();
    const result = check.run();
    assert.deepEqual([result.Success, result.Degraded, result.SubChecks], [true, undefined, []]);
  });
});

// The workspace was in edit mode and the check said so. Then QLab stops answering
// this connection (the workspace was closed and opened again between two looks at
// the list, and has not had the passcode since). Forgetting the mode must not turn
// the check green: that was announced as a recovery, with GO refused.
test('qlab5 at fault for the mode does not look recovered when QLab starts to deny it', async (t) => {
  const settings = { Passcode: '1111', CheckMode: true, ExpectedMode: 'show' };
  const open = [{ ...hamlet('1111'), mode: 'edit' }];
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    const state = () => [check.run().Degraded, check.run().DegradedReason];
    await waitFor(() => check.run().Degraded, 'the wrong mode to be shown');
    assert.deepEqual(state(), [true, 'In edit mode (expected show)']);
    qlab.state.open[0].passcode = '2222';
    qlab.reopen('WS');
    await check.heartbeat();
    assert.deepEqual(state(), [true, DENIED]);
    assert.equal(check.run().ShowMode, null, 'what it said before no longer counts');
    await check.heartbeat();
    assert.deepEqual(state(), [true, DENIED]);
  });
});

test('qlab5 takes a refusal back once QLab answers, and ignores one about another workspace', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '1111' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    const given = () => qlab.count('/workspace/WS/connect');
    // Another workspace, named in the address or beside it. And only a refusal
    // counts, and only one of this question: QLab answers `error` for a cue it does
    // not have, and denies a command to a passcode that may only view.
    qlab.say('/workspace/OTHER/runningOrPausedCues', 'denied');
    qlab.say('/runningOrPausedCues', 'denied', undefined, 'OTHER');
    qlab.say('/workspace/WS/runningOrPausedCues', 'error');
    qlab.say('/workspace/WS/cue/5/start', 'denied');
    qlab.say('/workspace/WS/showMode', 'denied');
    await settle();
    assert.deepEqual([...cueDetail(check), given()], ['1/1 running', undefined, 0]);
    // The workspace is opened again with another passcode: it denies the question,
    // and does so again after it was given the one this check has.
    qlab.state.open[0].passcode = '2222';
    qlab.reopen('WS');
    await check.heartbeat();
    assert.deepEqual([...cueDetail(check), given()], [DENIED, true, 1]);
    assert.deepEqual(check.run().RunningCues, [], 'what it said before no longer counts');
    // QLab is set to ask for no passcode: the next answer takes the refusal back.
    qlab.state.open[0].passcode = undefined;
    await check.heartbeat();
    assert.deepEqual([...cueDetail(check), given()], ['1/1 running', undefined, 1]);
    // A refusal that names no workspace at all counts too.
    qlab.say('/runningOrPausedCues', 'denied');
    await settle();
    assert.deepEqual([...cueDetail(check), given()], ['1/1 running', undefined, 2]);
  });
});

// Closed and opened again between two looks at the list: nothing told this
// connection, and the workspace has had neither the passcode nor the request for its
// updates from it. That it denies the question is the first that is heard of it.
test('qlab5 joins a workspace again that was closed and opened without a list showing it', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '1111' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    const before = qlab.passcodes().length;
    qlab.reopen('WS');
    qlab.state.open[0].cues = [];
    assert.equal((await check.act('go')).Success, false, 'until the next heartbeat');
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['Not running: 5', true], 'what it says now');
    assert.equal((await check.act('go')).Success, true);
    assert.deepEqual(qlab.passcodes().slice(before), [['/workspace/WS/connect', '1111']]);
    assert.equal(qlab.count('/workspace/WS/updates'), 2);
    // And the next time it happens.
    qlab.reopen('WS');
    await check.heartbeat();
    assert.equal((await check.act('go')).Success, true);
    assert.equal(qlab.passcodes().length, before + 2);
  });
});

// However often a workspace changes its mind, the passcode is given once more only
// once between two heartbeats: QLab counts every wrong one. And the first refusal
// is not yet held against the workspace: it is being joined again.
test('qlab5 gives the passcode once more only once between two heartbeats', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '1111' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    const given = () => qlab.count('/workspace/WS/connect');
    const says = () => [...cueDetail(check), check.run().RunningCues.length, given()];
    const cues = '/workspace/WS/runningOrPausedCues';
    qlab.state.mute = (address) => address === cues;
    qlab.say(cues, 'denied');
    await settle();
    assert.deepEqual(says(), ['1/1 running', undefined, 1, 1], 'joined again, not yet answered');
    // It answers, and denies again before the next heartbeat.
    qlab.say(cues, 'ok', [CUE_5]);
    qlab.say(cues, 'denied');
    await settle();
    assert.deepEqual(says(), [DENIED, true, 0, 1], 'no second passcode');
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(says(), ['1/1 running', undefined, 1, 1]);
    qlab.say(cues, 'denied');
    await settle();
    assert.equal(given(), 2, 'again after a heartbeat');
  });
});

test('qlab5 sends nothing for a refusal that comes when its workspace has closed', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '1111' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    qlab.closeQuietly('WS');
    await check.heartbeatAndRecheck();
    await check.waitForError(/^Workspace not open in QLab$/);
    const sent = qlab.received.length;
    qlab.say('/runningOrPausedCues', 'denied');
    await settle();
    assert.equal(qlab.received.length, sent);
    assert.match(check.run().Error, /^Workspace not open in QLab$/);
  });
});

test('qlab5 waits for the first answer about the running cues, but not for ever', async (t) => {
  const open = [{ ...hamlet(), cues: [CUE_5] }];
  await withCheck(t, { open, settings: cueSettings, clock: true }, async ({ qlab, check }) => {
    // QLab answers everything but this one question.
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    await waitFor(() => check.run().Success, 'the workspace to be found');
    await settle();
    // The moment before the first answer is no fault: a slow QLab would otherwise
    // be announced as degraded and recovered each time it is joined.
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined]);
    await check.heartbeat();
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined], 'twenty seconds');
    t.mock.timers.tick(1);
    assert.deepEqual(cueDetail(check), [SILENT, true]);
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), [SILENT, true]);
    // It answers after all.
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
  });
});

// What QLab said about the cues is old once it has left the question open as long: a
// cue that has stopped since would otherwise be shown as running for good.
test('qlab5 says so too when a workspace that had answered leaves the question open', async (t) => {
  const open = [{ ...hamlet(), cues: [CUE_5] }];
  await withCheck(t, { open, settings: cueSettings, clock: true }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    // Asked again at the first heartbeat, and twenty seconds have passed at the third.
    for (let i = 0; i < 3; i++) await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined], 'twenty seconds');
    t.mock.timers.tick(1);
    assert.deepEqual(cueDetail(check), [SILENT, true]);
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
  });
});

// A check that says so must not look recovered because the network dropped as well:
// that was announced as a recovery, and twenty seconds later as degraded again.
test('qlab5 goes on saying so when the connection is lost and made again', async (t) => {
  const open = [{ ...hamlet(), cues: [CUE_5] }];
  await withCheck(t, { open, settings: cueSettings, clock: true }, async ({ qlab, check }) => {
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    await waitFor(() => check.run().Success, 'the workspace to be found');
    await settle();
    await check.heartbeat();
    await check.heartbeat();
    t.mock.timers.tick(1);
    assert.deepEqual(cueDetail(check), [SILENT, true]);
    qlab.drop();
    await settle();
    assert.deepEqual(cueDetail(check), [SILENT, true], 'while the connection is lost');
    t.mock.timers.tick(RECONNECT_MS);
    await waitFor(
      () => qlab.count('/workspace/WS/updates') === 2,
      'the workspace to be joined again'
    );
    await settle();
    assert.deepEqual(cueDetail(check), [SILENT, true], 'joined again, still not answered');
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
  });
});

// The same for a check that QLab denies: the new connection is denied as well, and
// the moment before QLab says so again is no recovery.
test('qlab5 goes on saying that QLab denies it while the connection is made again', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '9999' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the refusal to be shown');
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    qlab.drop();
    await settle();
    assert.deepEqual(cueDetail(check), [DENIED, true], 'while the connection is lost');
    t.mock.timers.tick(RECONNECT_MS);
    await waitFor(
      () => qlab.count('/workspace/WS/updates') === 2,
      'the workspace to be joined again'
    );
    await settle();
    assert.deepEqual(cueDetail(check), [DENIED, true], 'joined again, not yet answered');
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), [DENIED, true]);
    // Each connection opened with the passcode, and neither repeated it when the
    // workspace denied the question: it had only just been given it.
    assert.deepEqual(qlab.passcodes(), [
      ['/connect', '9999'],
      ['/connect', '9999'],
    ]);
  });
});

// A check that QLab has denied goes on saying so when QLab then leaves the question
// open: the passcode is what the operator has to put right first.
test('qlab5 goes on saying that QLab denies it when QLab no longer answers the question', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '9999' };
  await withCheck(t, { open, settings, clock: true }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the refusal to be shown');
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    for (let i = 0; i < 4; i++) await check.heartbeat();
    t.mock.timers.tick(1);
    assert.deepEqual(cueDetail(check), [DENIED, true]);
  });
});

// QLab says nothing at all for a while (it hangs, or the network is gone): every
// question is left open, and then the connection is cut. On the next connection the
// moment before the first answer is no fault, although the old question was open for
// longer than twenty seconds: this connection has only just asked. That moment was
// announced as degraded, and the answer as a recovery.
test('qlab5 does not say so for a QLab that said nothing at all and is back', async (t) => {
  const open = [{ ...hamlet(), cues: [CUE_5] }];
  await withCheck(t, { open, settings: cueSettings, clock: true }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    // The last that is heard of it: its answers to a heartbeat, without the one
    // about the running cues.
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    await check.heartbeat();
    qlab.state.silent = true;
    for (let i = 0; i < 3; i++) await check.heartbeat();
    assert.equal(check.run().Success, false, 'no word for thirty seconds');
    qlab.drop();
    await settle();
    qlab.state.silent = false;
    t.mock.timers.tick(RECONNECT_MS);
    await waitFor(
      () => qlab.count('/workspace/WS/updates') === 2,
      'the workspace to be joined again'
    );
    await settle();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined], 'only just asked');
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
  });
});

// The wait is for an answer over the connection there is now: after a long loss of
// the network, the moment before the first answer on the new connection is the same
// moment again, and no fault.
test('qlab5 starts that wait again on a new connection', async (t) => {
  const open = [{ ...hamlet(), cues: [CUE_5] }];
  await withCheck(t, { open, settings: cueSettings, clock: true }, async ({ qlab, check }) => {
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    await waitFor(() => check.run().Success, 'the workspace to be found');
    await settle();
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined]);
    // Thirty seconds without QLab, then it is back.
    qlab.state.refuse = true;
    qlab.drop();
    for (const wait of [2000, 4000, 8000, 16000]) {
      await settle();
      t.mock.timers.tick(wait);
    }
    await settle();
    assert.equal(check.run().Success, false);
    qlab.state.refuse = false;
    t.mock.timers.tick(30000);
    await waitFor(
      () => qlab.count('/workspace/WS/updates') === 2,
      'the workspace to be joined again'
    );
    await settle();
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined]);
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
  });
});

// A check that is degraded keeps what QLab said last while the connection is lost.
// Joined again over the new connection it must not look recovered for the moment
// until QLab has answered: that was announced as a recovery, and as degraded again.
test('qlab5 does not look recovered while it joins its workspace again', async (t) => {
  await withCheck(t, { open: [hamlet()], settings: cueSettings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === 'Not running: 5', 'the cue to be missed');
    assert.deepEqual(cueDetail(check), ['Not running: 5', true]);
    // QLab is slow to say which cues are running on the new connection.
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    qlab.drop();
    await settle();
    assert.deepEqual(cueDetail(check), ['Not running: 5', true], 'while the connection is lost');
    t.mock.timers.tick(RECONNECT_MS);
    await waitFor(
      () => qlab.count('/workspace/WS/updates') === 2,
      'the workspace to be joined again'
    );
    await settle();
    assert.deepEqual(cueDetail(check), ['Not running: 5', true], 'joined, not yet answered');
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['Not running: 5', true]);
  });
});

// With no workspace named the check moves to another one when its own has closed.
// That one has said nothing yet: the mode and the cues of the first are not its.
test('qlab5 forgets what a workspace said when it moves to another one', async (t) => {
  const settings = { ...cueSettings, Workspace: '', CheckMode: true, ExpectedMode: 'show' };
  const first = { ...hamlet(), cues: [CUE_5] };
  await withCheck(t, { open: [first], settings }, async ({ qlab, check }) => {
    const details = () => (check.run().SubChecks || []).map((sub) => sub.Detail);
    await waitFor(() => details().includes('1/1 running'), 'the running cue');
    assert.deepEqual(details(), ['In show mode', '1/1 running']);
    // The other workspace is slow to answer.
    qlab.state.mute = (address) => address.startsWith('/workspace/NEXT/');
    qlab.closeQuietly('WS');
    qlab.state.open.push({ uniqueID: 'NEXT', displayName: 'Macbeth.qlab5', mode: 'edit' });
    await check.heartbeatAndRecheck();
    await waitFor(() => check.run().WorkspaceName === 'Macbeth.qlab5', 'the other workspace');
    assert.deepEqual(details(), ['Mode unknown', 'Running cues unknown']);
    assert.deepEqual([check.run().ShowMode, check.run().RunningCues], [null, []]);
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(details(), ['In edit mode (expected show)', 'Not running: 5']);
  });
});

// Nor what QLab denied the first, or how long the first had left its question open.
test('qlab5 does not hold a refusal against the workspace it moves to', async (t) => {
  const settings = { ...cueSettings, Workspace: '' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === DENIED, 'the refusal to be shown');
    qlab.state.mute = (address) => address.startsWith('/workspace/NEXT/');
    qlab.closeQuietly('WS');
    qlab.state.open.push({ uniqueID: 'NEXT', displayName: 'Macbeth.qlab5', cues: [CUE_5] });
    await check.heartbeatAndRecheck();
    await waitFor(() => check.run().WorkspaceName === 'Macbeth.qlab5', 'the other workspace');
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined]);
    qlab.state.mute = null;
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
  });
});

test('qlab5 starts the wait for an answer again for the workspace it moves to', async (t) => {
  const settings = { ...cueSettings, Workspace: '' };
  await withCheck(t, { open: [hamlet()], settings, clock: true }, async ({ qlab, check }) => {
    qlab.state.mute = (address) => address.endsWith('/runningOrPausedCues');
    await waitFor(() => check.run().Success, 'the workspace to be found');
    await settle();
    await check.heartbeat();
    await check.heartbeat();
    t.mock.timers.tick(1);
    assert.deepEqual(cueDetail(check), [SILENT, true]);
    qlab.closeQuietly('WS');
    qlab.state.open.push({ uniqueID: 'NEXT', displayName: 'Macbeth.qlab5', cues: [CUE_5] });
    await check.heartbeatAndRecheck();
    await waitFor(() => check.run().WorkspaceName === 'Macbeth.qlab5', 'the other workspace');
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined]);
    await check.heartbeat();
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['Running cues unknown', undefined], 'twenty seconds');
    t.mock.timers.tick(1);
    assert.deepEqual(cueDetail(check), [SILENT, true]);
  });
});
