// 7thsense-delta against a fake Delta server: the STATUS session and its
// framing (fragments, line endings, telnet negotiation, no banner), unhappy
// replies and offline answers, the pure parsers, Debug and the settings. The
// optional checks are in monitoring-methods-7thsense-delta-checks.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  load,
  BANNER_LINES,
  STATUS_FIELDS,
  freePort,
  runAgainst,
} = require('../test-support/7thsense-delta-harness');

// --- Happy path / framing ------------------------------------------------------

test('7thsense-delta happy path parses STATUS and sends only STATUS', async () => {
  const { result, received } = await runAgainst({});
  assert.equal(result.Success, true);
  assert.ok(!result.Degraded, result.DegradedReason);
  assert.equal(result.IsDelta, true);
  assert.equal(result.StatusReply, 'ok');
  assert.equal(result.ServerName, 'ServerNode1');
  assert.equal(result.Role, 'Leader');
  assert.equal(result.ShowFile, 'Main Show.xml');
  assert.equal(result.Mode, 'Stopped');
  assert.equal(result.CurrentFrame, 2646);
  assert.equal(result.FrameRate, 30);
  assert.equal(result.Licence, 'Permanent');
  assert.equal(result.Graphics, '1920 X 1080 60 HZ');
  assert.equal(result.Smpte, 'OFF');
  assert.equal(result.OtherDrives, 'C');
  assert.equal(result.StatusFields.CURRENTFRAME, '2646');
  assert.equal(result.StatusLines.length, 12);
  assert.equal(typeof result.LatencyMs, 'number');
  assert.equal(received.join(''), 'STATUS\r');
});

test('7thsense-delta reassembles 3-byte fragments with bare LF line endings', async () => {
  const { result } = await runAgainst({
    banner: BANNER_LINES.join('\n') + '\n',
    eol: '\n',
    fragment: true,
  });
  assert.equal(result.Success, true);
  assert.ok(!result.Degraded, result.DegradedReason);
  assert.equal(result.ServerName, 'ServerNode1');
  assert.equal(result.CurrentFrame, 2646);
});

test('7thsense-delta strips telnet IAC negotiation and never answers it', async () => {
  const iac = Buffer.concat([
    Buffer.from([0xff, 0xfd, 0x01]), // IAC DO ECHO
    Buffer.from([0xff, 0xfb, 0x03]), // IAC WILL SGA
    Buffer.from([0xff, 0xfa, 0x18, 0x01, 0xff, 0xf0]), // IAC SB TTYPE SEND IAC SE
    Buffer.from([0xff, 0xf1]), // IAC NOP
  ]);
  const { result, received } = await runAgainst({ preBanner: iac, fragment: true });
  assert.equal(result.Success, true);
  assert.ok(!result.Degraded, result.DegradedReason);
  assert.equal(result.ServerName, 'ServerNode1');
  assert.equal(received.join(''), 'STATUS\r');
});

test('7thsense-delta reads the Delta 2.6 variants: Master/Slave, OTHERDRIVES, no blank line, NBSP', async () => {
  const { result } = await runAgainst({
    blank: false,
    fields: {
      'SERVER  ': 'athlon2600 (Slave)',
      'FILE   ': 'TILE.xml',
      'MODE   ': 'Playing',
      CURRENTFRAME: '22',
      FRAMERATE: '37.5',
      'LICENCE ': '30.12.2006',
      MOVIEDRIVES: 'C E V W',
      OTHERDRIVES: 'C',
      GRAPHICS: '1920 X 1080 60 HZ',
    },
  });
  assert.equal(result.Success, true);
  assert.equal(result.Role, 'Follower');
  assert.equal(result.Mode, 'Playing');
  assert.equal(result.FrameRate, 37.5);
  assert.equal(result.OtherDrives, 'C');
  assert.equal(result.Graphics, '1920 X 1080 60 HZ');
  assert.equal(result.Licence, '30.12.2006');
});

test('7thsense-delta still reads a server that sends no banner (STATUS after the grace)', async () => {
  const { result, received } = await runAgainst({ banner: null }, { Timeout: 1200 });
  assert.equal(result.Success, true);
  assert.equal(result.IsDelta, true);
  assert.ok(!result.Degraded, result.DegradedReason);
  assert.equal(result.ServerName, 'ServerNode1');
  assert.equal(received.join(''), 'STATUS\r');
});

// --- Unhappy replies --------------------------------------------------------------

test('7thsense-delta BAD reply is Degraded, not a crash', async () => {
  const { result } = await runAgainst({ reply: 'BAD\r\n' });
  assert.equal(result.Success, true);
  assert.equal(result.Degraded, true);
  assert.equal(result.DegradedReason, 'Delta did not recognise STATUS (BAD)');
});

test('7thsense-delta reports external control switched off (EXTCTRLCOMMS)', async () => {
  const { result } = await runAgainst({ reply: 'External Control Comms disabled\r\n' });
  assert.equal(result.Success, true);
  assert.equal(result.Degraded, true);
  assert.match(result.DegradedReason, /External control is disabled/);
});

test('7thsense-delta unrecognised STATUS reply is Degraded', async () => {
  const { result } = await runAgainst({ reply: 'hello there\r\nfoo: bar\r\nOK\r\n' });
  assert.equal(result.Success, true);
  assert.equal(result.Degraded, true);
  assert.equal(result.DegradedReason, 'Unrecognised STATUS reply');
});

test('7thsense-delta a STATUS reply cut off by the budget reads as timed out', async () => {
  const { result } = await runAgainst(
    { reply: 'SERVER : Node (Leader)\r\nMODE : Playing\r\n' },
    { Timeout: 700 }
  );
  assert.equal(result.Success, true);
  assert.equal(result.Degraded, true);
  assert.equal(result.DegradedReason, 'Timed out reading the status');
});

test('7thsense-delta wrong device fingerprint is Degraded', async () => {
  const { result } = await runAgainst(
    { banner: 'SSH-2.0-OpenSSH_9.6\r\n', reply: '' },
    { Timeout: 800 }
  );
  assert.equal(result.Success, true);
  assert.equal(result.IsDelta, false);
  assert.equal(result.Degraded, true);
  assert.equal(result.DegradedReason, 'Responded, but does not look like a 7thSense Delta server');
});

test('7thsense-delta silent port is Offline after the budget', async () => {
  const { result, received } = await runAgainst({ silent: true }, { Timeout: 600 });
  assert.equal(result.Success, false);
  assert.ok(!result.Degraded);
  assert.match(result.Error, /No reply from the Delta server after 600ms/);
  // The grace still only ever sent STATUS.
  assert.equal(received.join(''), 'STATUS\r');
});

test('7thsense-delta refused port is Offline with Degraded', async () => {
  const m = load();
  m._internal.ResetState();
  const port = await freePort();
  const result = await m.Run({ Address: '127.0.0.1', Settings: { Port: port, Timeout: 1000 } });
  assert.equal(result.Success, false);
  assert.equal(result.Degraded, true);
  assert.match(result.Error, /ECONNREFUSED/);
});

test('7thsense-delta a connection accepted then closed at once is Degraded, not Offline', async () => {
  const { m, result } = await runAgainst({ closeImmediately: true }, { Timeout: 1000 });
  assert.equal(result.Success, true);
  assert.equal(result.Degraded, true);
  assert.equal(result.DegradedReason, m._internal.CLOSED_EARLY_REASON);
  assert.match(result.DegradedReason, /all Telnet connections may be in use/);
  assert.equal(result.ConnectionClosedEarly, true);
  const html = m.Debug(result, { Address: '127.0.0.1', Settings: {} });
  assert.ok(html.includes('Degraded'));
  assert.ok(html.includes('5 Telnet connections'));
  assert.ok(!html.includes('Mode'), 'no identity rows for a server that sent nothing');
});

test('7thsense-delta rejects a missing address and an invalid port', async () => {
  const m = load();
  assert.deepEqual(await m.Run({ Address: '', Settings: {} }), {
    Success: false,
    Error: 'No address configured',
  });
  const bad = await m.Run({ Address: '127.0.0.1', Settings: { Port: 70000 } });
  assert.equal(bad.Success, false);
  assert.match(bad.Error, /Invalid port/);
});

// --- Pure helpers ----------------------------------------------------------------------

test('7thsense-delta ParseStatusFields accepts every documented colon spacing', () => {
  const { ParseStatusFields, ParseServerValue, NormaliseMode } = load()._internal;
  assert.deepEqual(
    ParseStatusFields([
      'SERVER  : Node (Leader)',
      'FILE   :show.xml',
      'currentframe: 5',
      'SMPTE : 01:02:03:04',
      'no colon here',
      ': empty key',
    ]),
    { SERVER: 'Node (Leader)', FILE: 'show.xml', CURRENTFRAME: '5', SMPTE: '01:02:03:04' }
  );
  assert.deepEqual(ParseServerValue('My Server (Master)'), { Name: 'My Server', Role: 'Leader' });
  assert.deepEqual(ParseServerValue('Node (Follower)'), { Name: 'Node', Role: 'Follower' });
  assert.deepEqual(ParseServerValue('Node (Standalone)'), { Name: 'Node', Role: 'Standalone' });
  assert.deepEqual(ParseServerValue('Node'), { Name: 'Node', Role: null });
  assert.equal(NormaliseMode('PLAYING'), 'Playing');
  assert.equal(NormaliseMode('preparing to play'), 'Preparing to Play');
  assert.equal(NormaliseMode('Paused'), 'Paused');
});

test('7thsense-delta TelnetFilter removes sequences split across chunks and keeps IAC IAC', () => {
  const { TelnetFilter } = load()._internal;
  const f = new TelnetFilter();
  const out = Buffer.concat([
    f.Feed(Buffer.from([0x41, 0xff])),
    f.Feed(Buffer.from([0xfb, 0x01, 0x42, 0xff, 0xfa])),
    f.Feed(Buffer.from([0x18, 0xff, 0xf0, 0x43, 0xff, 0xff, 0x44])),
  ]);
  assert.deepEqual([...out], [0x41, 0x42, 0x43, 0xff, 0x44]);
});

test('7thsense-delta DecodeLine reads UTF-8 and falls back to latin1', () => {
  const { DecodeLine } = load()._internal;
  assert.equal(
    DecodeLine(Buffer.from('FILE : Café.xml', 'utf8').toString('latin1')),
    'FILE : Café.xml'
  );
  assert.equal(DecodeLine(Buffer.from([0x43, 0x61, 0x66, 0xe9]).toString('latin1')), 'Café');
  assert.equal(DecodeLine('  A B\u0007 '), 'A B');
});

// --- Debug / settings ----------------------------------------------------------------------

test('7thsense-delta Debug escapes every device string', async () => {
  const evil = '<script>alert(1)</script>';
  const { m, result } = await runAgainst({
    fields: { ...STATUS_FIELDS, 'SERVER  ': `${evil} (Leader)`, 'FILE   ': `${evil}.xml` },
  });
  const html = m.Debug(result, { Address: '127.0.0.1', Settings: {} });
  assert.ok(!html.includes('<script>'), html);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('STATUS reply'));

  const gpuHtml = m.Debug(
    {
      Success: true,
      IsDelta: true,
      Gpus: [{ Id: evil, TemperatureC: 99 }],
      StatusLines: [],
    },
    { Address: '127.0.0.1', Settings: { CheckGpuTemp: true } }
  );
  assert.ok(!gpuHtml.includes('<script>'), gpuHtml);
  assert.ok(gpuHtml.includes('99 °C'));

  const wrong = m.Debug(
    { Success: true, Degraded: true, IsDelta: false, BannerLines: [evil], StatusLines: [] },
    { Address: '127.0.0.1', Settings: {} }
  );
  assert.ok(!wrong.includes('<script>'), wrong);
  assert.ok(wrong.includes('First lines received'));

  const offline = m.Debug({ Success: false, Error: evil }, { Address: '<b>x</b>', Settings: {} });
  assert.ok(!offline.includes('<script>') && !offline.includes('<b>'), offline);
});

test('7thsense-delta settings defaults', () => {
  const m = load();
  assert.equal(m.ID, '7thsense-delta');
  assert.equal(m.Name, '7thSense Delta');
  assert.equal(m.Group, 'Video');
  const byKey = Object.fromEntries(m.Settings.map((s) => [s.Key, s]));
  assert.equal(byKey.Port.Default, 23);
  assert.equal(byKey.Port.Required, true);
  for (const key of [
    'CheckPlaying',
    'CheckAdvancing',
    'CheckShow',
    'CheckRole',
    'CheckLicence',
    'CheckGpuTemp',
  ]) {
    assert.equal(byKey[key].Default, false, key);
  }
  assert.equal(byKey.ExpectedRole.Default, 'leader');
  assert.equal(byKey.LicenceWarnDays.Default, 7);
  assert.equal(byKey.MaxGpuTempC.Default, 85);
  assert.equal(byKey.HttpPort.Default, 80);
  assert.equal(byKey.HttpPort.Advanced, true);
  assert.equal(byKey.Timeout.Default, 4000);
  assert.equal(byKey.Timeout.Advanced, true);
  assert.deepEqual(byKey.ExpectedShow.VisibleWhen, { Key: 'CheckShow', Equals: true });

  const opts = m._internal.ParseHealthOptions({ Settings: {} });
  assert.equal(opts.CheckPlaying, false);
  assert.equal(opts.ExpectedRole, 'Leader');
  assert.equal(opts.MaxGpuTempC, 85);
});
