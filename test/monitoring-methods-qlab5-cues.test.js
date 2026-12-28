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

test('qlab5 without a check on running cues is as it was when QLab denies them', async (t) => {
  const settings = { Passcode: '9999', CheckMode: true, ExpectedMode: 'show' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ check }) => {
    await waitFor(() => check.run().Success, 'the workspace to be found');
    await settle();
    const result = check.run();
    assert.deepEqual([result.Success, result.Degraded], [true, undefined]);
    assert.deepEqual(
      result.SubChecks.map((sub) => sub.Detail),
      ['Mode unknown']
    );
  });
});

test('qlab5 takes a refusal back once QLab answers, and ignores one about another workspace', async (t) => {
  const open = [{ ...hamlet('1111'), cues: [CUE_5] }];
  const settings = { ...cueSettings, Passcode: '1111' };
  await withCheck(t, { open, settings }, async ({ qlab, check }) => {
    await waitFor(() => cueDetail(check)[0] === '1/1 running', 'the running cue');
    // Another workspace, named in the address or beside it.
    qlab.say('/workspace/OTHER/runningOrPausedCues', 'denied');
    qlab.say('/runningOrPausedCues', 'denied', undefined, 'OTHER');
    await settle();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
    // The workspace itself denies it once (QLab forgot this connection for a moment).
    qlab.say('/workspace/WS/runningOrPausedCues', 'denied');
    await settle();
    assert.deepEqual(cueDetail(check), [DENIED, true]);
    assert.deepEqual(check.run().RunningCues, [], 'what it said before no longer counts');
    await check.heartbeat();
    assert.deepEqual(cueDetail(check), ['1/1 running', undefined]);
    // A refusal that names no workspace at all counts too.
    qlab.say('/runningOrPausedCues', 'denied');
    await settle();
    assert.deepEqual(cueDetail(check), [DENIED, true]);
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
