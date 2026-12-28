// "Failures Before Offline" on a FreeKiosk terminal, as monitoring checks have:
// one missed poll on Wi-Fi must not read as an outage when it is set higher.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

const MODULES = path.join(__dirname, '..', 'dist', 'Modules');
const { ParseSettings } = require(path.join(MODULES, 'FreeKioskManager', 'normalize.js'));

// A terminal whose polls answer or not as told: '+' answers, '-' does not.
function load(Settings) {
  const events = [];
  const silent = () => {};
  let answers = true;
  const { FreeKioskTerminal } = loadWithMocks(
    path.join(MODULES, 'FreeKioskManager', 'terminal.js'),
    {
      '../Logger': { CreateLogger: () => ({ debug: silent, error: silent }) },
      '../Broadcast': { Manager: { emit: (...args) => events.push(args) } },
      '../FreeKiosk/client': {
        GetStatus: async () =>
          answers ? [null, { Status: {}, LatencyMs: 12 }] : ['Connection timed out', null],
      },
    }
  );
  const terminal = new FreeKioskTerminal({ UUID: 'u', Address: '10.0.0.5', Settings });
  terminal.StartLoop();
  terminal.StopLoop();
  terminal._stopped = false;
  const poll = async (pattern) => {
    const states = [];
    for (const step of pattern) {
      answers = step === '+';
      await terminal.RunNow();
      states.push(terminal.State);
    }
    return states.join(' ');
  };
  return { terminal, poll, events };
}

test('a terminal goes offline only after its number of missed polls in a row', async () => {
  const { terminal, poll, events } = load({ FailureThreshold: 3 });
  assert.equal(await poll('--'), 'IDLE IDLE', 'never answered: unknown, not offline');
  assert.equal(await poll('+--+--'), 'ONLINE ONLINE ONLINE ONLINE ONLINE ONLINE');
  assert.equal(events.length, 2, 'a held miss is not news');
  assert.equal(terminal.ToJSON().LastError, null);
  assert.equal(terminal.LastPollError, 'Connection timed out');
  assert.equal(await poll('--+'), 'OFFLINE OFFLINE ONLINE');

  // Pointed at another device: what the old one said is not held on to.
  terminal.Address = '10.0.0.6';
  assert.equal(await poll('-'), 'OFFLINE');
});

test('without a number of its own a terminal follows the server-wide default, 1', async () => {
  assert.equal(await load('{}').poll('+-'), 'ONLINE OFFLINE');
});

test('the number is kept with the settings, within 1 to 10', () => {
  assert.deepEqual(ParseSettings('{"FailureThreshold":4}'), { FailureThreshold: 4 });
  assert.deepEqual(ParseSettings({ FailureThreshold: 99 }), { FailureThreshold: 10 });
  for (const Value of [null, '', 'x'])
    assert.deepEqual(ParseSettings({ FailureThreshold: Value }), {});
});
