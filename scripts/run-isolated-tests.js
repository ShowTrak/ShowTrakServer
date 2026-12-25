// `npm test`: run the suite with no ShowTrak application data, several test
// files at a time, through shared/scripts/run-isolated-tests.js (shared with
// ShowTrak Timers; how it works and what it guarantees is described there).
//
// Several managers require ../DB and open a live sqlite connection when their
// module is first loaded. Run against a developer's real app-data directory,
// that connection succeeds against (and migrates) the real working database,
// and a test that forgot to stub such a manager passes in milliseconds. CI has
// no such database, and the same test fails or hangs. So HOME (and the
// Windows/XDG equivalents) point at an empty sandbox, one for every test file.
// Every test file gets an empty temp folder as well, deleted when it has
// ended: what the tests create in os.tmpdir() does not pile up on the machine.
//
// Test files or glob patterns replace the suite (`npm test -- test/db.test.js`);
// options go to node for every test file (`npm test -- --test-name-pattern=...`);
// `npm test -- --test-concurrency=1` runs one file at a time.
//
// Not named test-*.js: that matches node --test's default file pattern, so a
// bare `node --test` would run this script as a test file of its own.
require('../shared/scripts/run-isolated-tests').main({
  // Started first, longest first. A run cannot be shorter than its longest
  // file, so these must not be left to start when their turn in the alphabet
  // comes (the first one alone takes half a minute: it waits out the MX-8A's
  // 1 s connection release between sessions). A file missing from this list
  // costs seconds, nothing else.
  first: [
    'test/monitoring-methods-tascam-mx8a-live-levels.test.js',
    'test/monitoring-methods-ptz-camera.test.js',
    'test/monitoring-methods-allen-heath-console.test.js',
    'test/monitoring-methods-tascam-mx8a.test.js',
    'test/renderer-dummy-and-alerts.test.js',
    'test/monitoring-methods-atem-live.test.js',
    'test/monitoring-methods-dbaudio-ds100.test.js',
    'test/monitoring-methods-sennheiser.test.js',
  ],
  // Never at the same moment as each other.
  apart: [
    // Each starts the real Art-Net receiver, which listens on udp/6454 and
    // shares the port. Two receivers at once both bind it, a packet sent to
    // 127.0.0.1 reaches only one of them, and the test in the other file skips
    // itself ("loopback delivery not available") instead of failing.
    [
      'test/monitoring-methods-artnet.test.js',
      'test/monitoring-methods-artnet-node.test.js',
      'test/monitoring-methods-artnet-timecode.test.js',
    ],
  ],
});
