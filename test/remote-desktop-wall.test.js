const test = require('node:test');
const assert = require('node:assert/strict');

// The wall's scheduler: who is asked for a picture, when, and what the window hears
// of it. On a mocked clock, with clients that answer when the test says so.

const {
  CreateWallScheduler,
  MAX_RUNNING,
  MAX_BACKOFF_MS,
} = require('../dist/Modules/RemoteDesktopManager/wall');

const JPEG = new Uint8Array([0xff, 0xd8, 0xff]);
const flush = async () => {
  for (let Index = 0; Index < 5; Index++) await new Promise((Done) => setImmediate(Done));
};

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const asked = [];
  const told = [];
  const state = {
    blocked: new Map(),
    /** Answers a request: at once unless a test holds it back. */
    answer: (_UUID, Request, Count) => ({
      Ok: true,
      Hash: `h${Count}`,
      Image: JPEG,
      Width: Request.MaxWidth,
      Height: Request.MaxHeight,
    }),
  };
  let Out = 0;
  let MostOut = 0;
  const Wall = CreateWallScheduler({
    Now: () => Date.now(),
    Resolve: async (UUID, ScreenNumber) =>
      state.blocked.has(UUID)
        ? [state.blocked.get(UUID), null]
        : [null, { ScreenNumber: ScreenNumber ?? 1, SessionID: null }],
    Fetch: async (UUID, Request) => {
      asked.push({ UUID, Request, At: Date.now() - 1_000_000 });
      Out += 1;
      MostOut = Math.max(MostOut, Out);
      try {
        return await state.answer(UUID, Request, asked.length);
      } finally {
        Out -= 1;
      }
    },
  });
  /** Let time pass in small steps, so that answers arrive in between. */
  const pass = async (Ms, Step = 10) => {
    for (let Left = Ms; Left > 0; Left -= Step) {
      t.mock.timers.tick(Math.min(Step, Left));
      await flush();
    }
  };
  const sink = (Still) => told.push(Still);
  const tiles = (Count) =>
    Array.from({ length: Count }, (_, Index) => ({ UUID: `c${Index}`, ScreenNumber: null }));
  const request = (Count, IntervalMs = 1000, Size = 320) => ({
    Tiles: typeof Count === 'number' ? tiles(Count) : Count,
    IntervalMs,
    MaxWidth: Size,
    MaxHeight: Size,
  });
  t.after(() => Wall.Clear());
  return { Wall, asked, told, state, pass, sink, request, mostOut: () => MostOut };
}

test('every client is asked once an interval, spread over it', async (t) => {
  const H = setup(t);
  H.Wall.Set('w', H.request(40), H.sink, true);
  await H.pass(1000);
  assert.equal(new Set(H.asked.map((Ask) => Ask.UUID)).size, 40, 'all of them within the first');
  H.asked.length = 0;
  await H.pass(10_000, 5);
  assert.ok(H.asked.length >= 390 && H.asked.length <= 410, `${H.asked.length} in ten seconds`);
  // No burst: 40 a second is four in a tenth of one.
  const PerTenth = new Map();
  for (const { At } of H.asked) {
    const Slot = Math.floor(At / 100);
    PerTenth.set(Slot, (PerTenth.get(Slot) || 0) + 1);
  }
  assert.ok(Math.max(...PerTenth.values()) <= 6, `${Math.max(...PerTenth.values())} at once`);
});

test('a client is never asked while its last answer is outstanding', async (t) => {
  const H = setup(t);
  let Answer;
  H.state.answer = () => new Promise((Done) => (Answer = Done));
  H.Wall.Set('w', H.request(1), H.sink, true);
  await H.pass(8000, 100);
  assert.equal(H.asked.length, 1);
  Answer({ Ok: true, Hash: 'h', Image: JPEG, Width: 1, Height: 1 });
  await H.pass(1000, 100);
  assert.equal(H.asked.length, 2);
  assert.equal(H.told.length, 1);
});

test('only so many are waited for at once, and hung ones give their place up', async (t) => {
  const H = setup(t);
  H.state.answer = () => new Promise(() => {});
  H.Wall.Set('w', H.request(20), H.sink, true);
  await H.pass(1500, 50);
  assert.equal(H.asked.length, MAX_RUNNING);
  // The rest get their turn all the same.
  await H.pass(6000, 50);
  assert.equal(new Set(H.asked.map((Ask) => Ask.UUID)).size, 20);
});

test('the client is told what the window has, and no change is no message', async (t) => {
  const H = setup(t);
  H.state.answer = (_UUID, Request) =>
    Request.Since === 'same'
      ? { Ok: true, Hash: 'same', Image: null, Width: 0, Height: 0 }
      : { Ok: true, Hash: 'same', Image: JPEG, Width: 320, Height: 180 };
  H.Wall.Set('w', H.request(1), H.sink, true);
  await H.pass(5000, 50);
  assert.ok(H.asked.length >= 5);
  assert.deepEqual(
    H.asked.slice(0, 3).map((Ask) => Ask.Request.Since),
    [null, 'same', 'same']
  );
  assert.equal(H.told.length, 1);
  const { At, ...Still } = H.told[0];
  assert.equal(typeof At, 'number');
  assert.deepEqual(Still, {
    UUID: 'c0',
    ScreenNumber: 1,
    Image: JPEG,
    Width: 320,
    Height: 180,
    Error: null,
  });
});

test('a failing client is asked less and less, told of once, and picked up again', async (t) => {
  const H = setup(t);
  const Good = H.state.answer;
  H.state.answer = () => ({ Ok: false, Error: 'No picture.' });
  H.Wall.Set('w', H.request(1), H.sink, true);
  await H.pass(300_000, 500);
  const Gaps = H.asked.slice(1).map((Ask, Index) => Ask.At - H.asked[Index].At);
  assert.ok(Gaps[0] >= 2000 && Gaps[1] >= 4000 && Gaps[2] >= 8000, Gaps.join());
  assert.ok(Math.max(...Gaps) <= MAX_BACKOFF_MS + 1000, 'but never given up on');
  assert.equal(H.told.length, 1, 'the same failure is said once');
  assert.equal(H.told[0].Error, 'No picture.');
  assert.equal(H.told[0].Image, null);
  H.state.answer = Good;
  // The client came back, or changed: no need to sit the wait out.
  H.asked.length = 0;
  H.Wall.Nudge('c0');
  await H.pass(20);
  assert.equal(H.asked.length, 1);
  assert.equal(H.asked[0].Request.Since, null, 'the window shows the error, not the picture');
  assert.equal(H.told.length, 2);
  assert.equal(H.told[1].Error, null);
});

test('a client whose screen cannot be shown is not asked at all', async (t) => {
  const H = setup(t);
  H.state.blocked.set('c0', 'This client is offline.');
  H.Wall.Set('w', H.request(2), H.sink, true);
  await H.pass(3000, 50);
  assert.deepEqual([...new Set(H.asked.map((Ask) => Ask.UUID))], ['c1']);
  const Errors = H.told.filter((Still) => Still.Error);
  assert.deepEqual(
    Errors.map((Still) => [Still.UUID, Still.Error]),
    [['c0', 'This client is offline.']]
  );
  H.state.blocked.clear();
  H.Wall.Nudge('c0');
  await H.pass(20);
  assert.ok(H.asked.some((Ask) => Ask.UUID === 'c0'));
});

test('a hidden window asks for nothing and holds no timer', async (t) => {
  const H = setup(t);
  H.Wall.Set('w', H.request(5), H.sink, true);
  await H.pass(1000);
  H.Wall.SetVisible('w', false);
  await H.pass(50);
  assert.equal(H.Wall._idle(), true);
  H.asked.length = 0;
  await H.pass(60_000, 1000);
  assert.equal(H.asked.length, 0);
  // Back in sight: every tile soon, and not all in one go.
  H.Wall.SetVisible('w', true);
  await H.pass(10);
  assert.ok(H.asked.length < 5);
  await H.pass(500);
  assert.equal(new Set(H.asked.map((Ask) => Ask.UUID)).size, 5);
  // One that starts out hidden is the same.
  H.Wall.Set('w', null, H.sink, true);
  H.Wall.Set('x', H.request(5), H.sink, false);
  assert.equal(H.Wall._idle(), true);
});

test('a wall that asks for nothing any more leaves nothing behind', async (t) => {
  const H = setup(t);
  let Answer;
  H.state.answer = () => new Promise((Done) => (Answer = Done));
  H.Wall.Set('w', H.request(1), H.sink, true);
  await H.pass(20);
  H.Wall.Set('w', null, H.sink, true);
  Answer({ Ok: true, Hash: 'h', Image: JPEG, Width: 1, Height: 1 });
  await flush();
  assert.equal(H.told.length, 0, 'an answer nobody waits for goes nowhere');
  assert.equal(H.Wall._idle(), true);
  H.Wall.Set('w', { ...H.request(1), Tiles: [] }, H.sink, true);
  assert.equal(H.Wall._idle(), true);
});

test('asked for again with other tiles, those already shown carry on', async (t) => {
  const H = setup(t);
  H.Wall.Set('w', H.request(2), H.sink, true);
  await H.pass(200);
  assert.equal(H.asked.length, 2);
  H.asked.length = 0;
  // Scrolled: c1 stays, c0 is gone, c9 is new.
  H.Wall.Set(
    'w',
    H.request([
      { UUID: 'c1', ScreenNumber: null },
      { UUID: 'c9', ScreenNumber: 2 },
    ]),
    H.sink,
    true
  );
  await H.pass(100);
  assert.deepEqual(
    H.asked.map((Ask) => [Ask.UUID, Ask.Request.Display.ScreenNumber]),
    [['c9', 2]]
  );
  await H.pass(1500);
  const Again = H.asked.find((Ask) => Ask.UUID === 'c1');
  assert.notEqual(Again.Request.Since, null, 'its picture is still in the window');
  // Larger tiles need new pictures, soon.
  H.asked.length = 0;
  H.Wall.Set('w', H.request([{ UUID: 'c1', ScreenNumber: null }], 1000, 640), H.sink, true);
  await H.pass(100);
  assert.deepEqual([H.asked[0].Request.Since, H.asked[0].Request.MaxWidth], [null, 640]);
});

test('the same screen twice is one tile, and a window that went away does no harm', async (t) => {
  const H = setup(t);
  const Same = { UUID: 'c0', ScreenNumber: 1 };
  H.Wall.Set(
    'w',
    H.request([Same, { ...Same }]),
    () => {
      throw new Error('Sender destroyed');
    },
    true
  );
  await H.pass(500);
  assert.equal(H.asked.length, 1);
  await H.pass(1000);
  assert.ok(H.asked.length >= 2);
});

test('two monitors of one client, or two windows, still ask it one thing at a time', async (t) => {
  const H = setup(t);
  let Open = 0;
  let Most = 0;
  H.state.answer = async () => {
    Open += 1;
    Most = Math.max(Most, Open);
    await new Promise((Done) => setTimeout(Done, 200));
    Open -= 1;
    return { Ok: true, Hash: 'h', Image: JPEG, Width: 1, Height: 1 };
  };
  const Both = [1, 2].map((ScreenNumber) => ({ UUID: 'c0', ScreenNumber }));
  H.Wall.Set('w', H.request(Both), H.sink, true);
  H.Wall.Set('x', H.request(Both), H.sink, true);
  await H.pass(4000, 50);
  assert.equal(Most, 1);
  assert.deepEqual(
    [...new Set(H.told.map((Still) => Still.ScreenNumber))].sort(),
    [1, 2],
    'and both get their turn'
  );
});

test('a client whose pictures take long is asked for smaller ones, until they come quickly', async (t) => {
  const H = setup(t);
  let Takes = 1500;
  H.state.answer = async (_UUID, Request, Count) => {
    if (Takes) await new Promise((Done) => setTimeout(Done, Takes));
    return {
      Ok: true,
      Hash: `h${Count}`,
      Image: JPEG,
      Width: Request.MaxWidth,
      Height: Request.MaxHeight,
    };
  };
  H.Wall.Set('w', H.request(1), H.sink, true);
  await H.pass(8000);
  const Widths = () => H.asked.map((Ask) => Ask.Request.MaxWidth);
  assert.deepEqual(Widths().slice(0, 4), [320, 160, 80, 80], 'never less than a quarter');
  // Neither slow nor quick enough to be sure of a larger one.
  Takes = 500;
  await H.pass(4000);
  assert.equal(Widths().at(-1), 80);
  Takes = 100;
  await H.pass(5000);
  assert.equal(Widths().at(-1), 320);
});

test('the time of day being set back does not stop the wall', async (t) => {
  const H = setup(t);
  // As the server makes it: on a clock of its own.
  let Asked = 0;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const Wall = CreateWallScheduler({
    Resolve: async () => [null, { ScreenNumber: 1, SessionID: null }],
    Fetch: async () => {
      Asked += 1;
      return { Ok: true, Hash: 'h', Image: JPEG, Width: 1, Height: 1 };
    },
  });
  t.after(() => Wall.Clear());
  Wall.Set('w', H.request(1, 20), H.sink, true);
  await new Promise((Done) => setTimeout(Done, 60));
  t.mock.timers.setTime(1);
  const Before = Asked;
  await new Promise((Done) => setTimeout(Done, 200));
  assert.ok(Asked > Before + 1, `${Asked - Before} more pictures were asked for`);
});
