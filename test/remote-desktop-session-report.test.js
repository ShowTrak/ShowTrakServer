const test = require('node:test');
const assert = require('node:assert/strict');

// The line in the log that says what a Remote Desktop session was like
// (RemoteDesktopManager/session-report).

const { SessionReport } = require('../dist/Modules/RemoteDesktopManager/session-report.js');

const FOH = { UUID: 'client-1', ClientName: 'FOH', ScreenNumber: 1 };
const line = (Report, Reason, Error = null, Now = 10_000) =>
  Report.Line(FOH, { SessionID: 's', Reason, Error }, Now);

test('a session that never had a picture says so, and what was wrong', () => {
  const Report = new SessionReport(4000);
  Report.Quality('auto', 'minimal', 5000);
  Report.Settled(3, 3, 6000); // came, and could not be drawn
  assert.equal(
    line(Report, 'failed', 'No picture came from the client.'),
    'FOH (client-1), screen 1, lasted 6s, no picture was shown. Ended (failed): No picture came from the client.'
  );
});

test('the median and the worst delay are right however long it lasts', () => {
  const Report = new SessionReport(0);
  Report.Quality('sharp', 'sharp', 0);
  Report.Settled(1, 0, 250);
  for (let Index = 0; Index < 50_000; Index++) Report.Delay(20 + (Index % 21));
  Report.Delay(4321.4);
  assert.match(line(Report, 'closed'), /delay 30 ms median and 4321 ms worst, /);
  assert.match(line(Report, 'closed'), /a picture that stood still/);
});

test('each quality is named once, with all the time it was used', () => {
  const Report = new SessionReport(0);
  Report.Settled(1, 0, 100);
  Report.Quality('auto', 'minimal', 0);
  Report.Quality('auto', 'balanced', 1000);
  Report.Quality('auto', 'low', 3000);
  Report.Quality('auto', 'balanced', 4000);
  Report.Quality('low', 'low', 6000);
  assert.match(
    line(Report, 'closed'),
    /quality Auto \(Very Low for 1s, Medium for 4s, Low for 1s\), Low for 4s, /
  );
});

test('who ended it is said for every reason, also for one nobody knows here', () => {
  const By = (Reason) => line(new SessionReport(0), Reason).replace(/^.*\. Ended /, '');
  assert.equal(By('closed'), 'by the operator');
  assert.equal(By('ended-on-client'), 'by somebody at the client');
  assert.equal(By('feature-disabled'), 'by this server, Remote Desktop was switched off');
  assert.equal(By('constructor'), '(constructor)');
});
