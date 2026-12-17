// atem's pure parts: the packet codec, the command parsers (bodies from real
// switcher dumps), the health evaluation, settings and address checks, and
// Debug. The tests against a fake switcher are in
// monitoring-methods-atem-live.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadAtem,
  header,
  cmd,
  str,
  verBody,
  meBody,
  target,
  psu,
} = require('../test-support/atem-harness');

// Load the method and its shared module once, so both see one session manager.
const { atem, shared, Manager, reset } = loadAtem();

// --- Pure: packet codec ------------------------------------------------------

test('ParsePacket decodes the header and rejects short or length-mismatched datagrams', () => {
  const p = shared.ParsePacket(
    Buffer.concat([header(0x01 | 0x04, 16, 0x8001, 7, 42), Buffer.from([1, 2, 3, 4])])
  );
  assert.equal(p.Flags, 0x05);
  assert.equal(p.Length, 16);
  assert.equal(p.SessionId, 0x8001);
  assert.equal(p.AckId, 7);
  assert.equal(p.RemotePacketId, 42);
  assert.deepEqual([...p.Payload], [1, 2, 3, 4]);
  assert.equal(shared.ParsePacket(Buffer.alloc(11)), null);
  assert.equal(
    shared.ParsePacket(Buffer.concat([header(0x01, 20, 1, 0, 1), Buffer.alloc(2)])),
    null
  );
  assert.equal(shared.ParsePacket('nope'), null);
});

test('BuildHello matches atem-connection’s hello apart from the client session id', () => {
  const hello = shared.BuildHello(0x53ab);
  assert.equal(
    hello.toString('hex'),
    '101453ab00000000003a00000100000000000000' // atem-connection COMMAND_CONNECT_HELLO
  );
  const other = shared.BuildHello(0x1234);
  assert.equal(other.readUInt16BE(2), 0x1234);
  assert.equal(shared.ParsePacket(other).Flags, shared.PacketFlag.NewSessionId);
});

test('BuildAck matches the ack atem-connection sends for the hello answer', () => {
  // From atem-connection's socket-child.spec: session 0x531b, ack id 0.
  assert.equal(shared.BuildAck(0x531b, 0).toString('hex'), '800c531b0000000000000000');
  const ack = shared.ParsePacket(shared.BuildAck(0x8003, 517));
  assert.equal(ack.Flags, shared.PacketFlag.AckReply);
  assert.equal(ack.AckId, 517);
});

test('SplitCommands walks concatenated commands and stops at a bad or truncated one', () => {
  const payload = Buffer.concat([
    cmd('_ver', verBody(2, 30)),
    cmd('InCm', Buffer.from([1, 0, 0, 0])),
  ]);
  assert.deepEqual(
    shared.SplitCommands(payload).map((c) => c.Name),
    ['_ver', 'InCm']
  );
  // Length runs past the end: the truncated command is dropped.
  const truncated = Buffer.concat([
    cmd('_ver', verBody(2, 30)),
    cmd('Powr', Buffer.alloc(4)).subarray(0, 9),
  ]);
  assert.deepEqual(
    shared.SplitCommands(truncated).map((c) => c.Name),
    ['_ver']
  );
  // Length below the 8-byte header ends parsing.
  const bad = Buffer.from('0004000041424344', 'hex');
  assert.deepEqual(shared.SplitCommands(bad), []);
  assert.deepEqual(shared.SplitCommands(Buffer.alloc(5)), []);
});

// --- Pure: command parsers (bodies taken from real switcher dumps) -----------

test('_ver parses major.minor', () => {
  assert.deepEqual(shared.ParseVersion(Buffer.from('0002001e', 'hex')), { Major: 2, Minor: 30 });
  assert.equal(shared.ParseVersion(Buffer.alloc(3)), null);
});

test('_pin parses the product name and model byte', () => {
  // ATEM 2 M/E Production Studio 4K, from atem-connection's 2me4k-v8.4 dump.
  const body = Buffer.from(
    '4154454d2032204d2f452050726f64756374696f6e2053747564696f20344b00000000000000000006000000',
    'hex'
  );
  assert.deepEqual(shared.ParseProductIdentifier(body), {
    Name: 'ATEM 2 M/E Production Studio 4K',
    Model: 6,
  });
  assert.deepEqual(shared.ParseProductIdentifier(str('ATEM Mini', 12)), {
    Name: 'ATEM Mini',
    Model: null,
  });
  assert.equal(shared.ParseProductIdentifier(Buffer.alloc(0)), null);
});

test('Powr parses the two supply bits and ignores the padding', () => {
  assert.deepEqual(shared.ParsePower(Buffer.from('02000000', 'hex')), [false, true]);
  assert.deepEqual(shared.ParsePower(Buffer.from('03d1f4d0', 'hex')), [true, true]);
  assert.deepEqual(shared.ParsePower(Buffer.from('01cb20a0', 'hex')), [true, false]);
  assert.equal(shared.ParsePower(Buffer.alloc(0)), null);
});

test('PrgI / PrvI parse the ME index and source id', () => {
  assert.deepEqual(shared.ParseMeSource(Buffer.from('00652724', 'hex')), {
    MixEffect: 0,
    Source: 10020,
  });
  assert.deepEqual(shared.ParseMeSource(Buffer.from('0057177000310160', 'hex')), {
    MixEffect: 0,
    Source: 6000,
  });
  assert.equal(shared.ParseMeSource(Buffer.alloc(3)), null);
});

test('InPr parses the id and NUL-terminated names past junk padding', () => {
  // From the Television Studio 4K8 dump: junk follows the long name's NUL.
  const body = Buffer.from(
    '000143616d657261203100005f4d654300040000000c43414d31016c0001000100141f01',
    'hex'
  );
  assert.deepEqual(shared.ParseInputProperties(body), {
    Id: 1,
    LongName: 'Camera 1',
    ShortName: 'CAM1',
  });
  assert.equal(shared.ParseInputProperties(Buffer.alloc(25)), null);
});

test('StRS decodes like atem-connection', () => {
  const p = (hex) => {
    const r = shared.ParseStreamingStatus(Buffer.from(hex, 'hex'));
    return r && `${r.State}/${r.Error}`;
  };
  assert.equal(p('00010280'), 'Idle/None'); // real Mini Extreme ISO dump
  assert.equal(p('0002'), 'Connecting/None');
  assert.equal(p('0004'), 'Streaming/None');
  assert.equal(p('0024'), 'Stopping/None');
  assert.equal(p('0014'), 'Streaming/InvalidState');
  assert.equal(p('8001'), 'Idle/Unknown');
  assert.equal(p('00'), null);
});

test('RTMS decodes like atem-connection', () => {
  const p = (hex) => {
    const r = shared.ParseRecordingStatus(Buffer.from(hex, 'hex'));
    return r && `${r.State}/${r.Error}`;
  };
  assert.equal(p('0002008000008aeb'), 'Idle/None'); // real: disk present
  assert.equal(p('00000800ffffffff'), 'Idle/NoMedia'); // real: no disk
  assert.equal(p('00000000'), 'Idle/NoMedia'); // real Mini Pro: 4-byte body
  assert.equal(p('0003'), 'Recording/None');
  assert.equal(p('0023'), 'Recording/DroppingFrames');
  assert.equal(p('0007'), 'Recording/MediaFull');
  assert.equal(p('0082'), 'Stopping/None');
  assert.equal(p('00'), null);
});

test('InCm marks the dump complete; ApplyCommand ignores ME 2 and short bodies', () => {
  const st = shared.EmptyState();
  shared.ApplyCommand(st, { Name: 'PrgI', Body: meBody(0, 3) });
  shared.ApplyCommand(st, { Name: 'PrgI', Body: meBody(1, 4) });
  shared.ApplyCommand(st, { Name: 'Powr', Body: Buffer.alloc(0) });
  shared.ApplyCommand(st, { Name: 'Zzzz', Body: Buffer.alloc(4) });
  assert.equal(st.Program, 3);
  assert.equal(st.PowerBits, null);
  assert.equal(st.DumpComplete, false);
  shared.ApplyCommand(st, { Name: 'InCm', Body: Buffer.alloc(4) });
  assert.equal(st.DumpComplete, true);
});

test('PsuCountFor uses atem-connection’s dual-supply list plus what the switcher has shown', () => {
  assert.equal(shared.PsuCountFor(0x06, false), 2); // 2 M/E 4K
  assert.equal(shared.PsuCountFor(0x0b, false), 2); // Constellation
  assert.equal(shared.PsuCountFor(0x0d, false), 1); // Mini
  assert.equal(shared.PsuCountFor(0x1a, true), 2); // TVS HD8 that has reported supply 2
  assert.equal(shared.PsuCountFor(null, false), 1);
});

// --- Pure: evaluation ----------------------------------------------------------

function snap(over = {}) {
  return {
    PowerSupplies: [psu(1, true), psu(2, true)],
    Streaming: null,
    Recording: null,
    ...over,
  };
}

const ON = { CheckPower: true, CheckStreaming: false, CheckRecording: false };

test('Evaluate: power fails only for a supply that was seen OK and is now down', () => {
  const E = atem._internal.Evaluate;
  assert.deepEqual(E(snap(), ON), []);
  assert.deepEqual(E(snap({ PowerSupplies: [psu(1, true), psu(2, false, true)] }), ON), [
    'Power supply 2 failed',
  ]);
  // Never seen OK: not connected, not failed.
  assert.deepEqual(E(snap({ PowerSupplies: [psu(1, true), psu(2, false, false)] }), ON), []);
  assert.deepEqual(E(snap({ PowerSupplies: [psu(1, false, true)] }), ON), []); // single supply
  assert.deepEqual(E(snap({ PowerSupplies: null }), ON), []);
  assert.deepEqual(
    E(snap({ PowerSupplies: [psu(1, false, true), psu(2, true)] }), { ...ON, CheckPower: false }),
    []
  );
});

test('Evaluate: streaming must be live when enabled', () => {
  const E = atem._internal.Evaluate;
  const O = { ...ON, CheckStreaming: true };
  assert.deepEqual(E(snap({ Streaming: { State: 'Streaming', Error: 'None' } }), O), []);
  assert.deepEqual(E(snap({ Streaming: { State: 'Idle', Error: 'None' } }), O), ['Not streaming']);
  assert.deepEqual(E(snap({ Streaming: { State: 'Connecting', Error: 'None' } }), O), [
    'Streaming: connecting',
  ]);
  assert.deepEqual(E(snap({ Streaming: { State: 'Idle', Error: 'InvalidState' } }), O), [
    'Not streaming (invalid state)',
  ]);
  assert.deepEqual(E(snap(), O), ['Streaming status not reported by this switcher']);
});

test('Evaluate: recording must be running and fault-free when enabled', () => {
  const E = atem._internal.Evaluate;
  const O = { ...ON, CheckRecording: true };
  assert.deepEqual(E(snap({ Recording: { State: 'Recording', Error: 'None' } }), O), []);
  assert.deepEqual(E(snap({ Recording: { State: 'Recording', Error: 'NoMedia' } }), O), []);
  assert.deepEqual(E(snap({ Recording: { State: 'Recording', Error: 'DroppingFrames' } }), O), [
    'Recording: dropping frames',
  ]);
  assert.deepEqual(E(snap({ Recording: { State: 'Idle', Error: 'NoMedia' } }), O), [
    'Not recording (no media)',
  ]);
  assert.deepEqual(E(snap({ Recording: { State: 'Stopping', Error: 'None' } }), O), [
    'Recording: stopping',
  ]);
  assert.deepEqual(E(snap(), O), ['Recording status not reported by this switcher']);
});

test('settings defaults: port 9910, power on, streaming/recording off, advanced timeout', () => {
  const by = Object.fromEntries(atem.Settings.map((s) => [s.Key, s]));
  assert.equal(atem.ID, 'atem');
  assert.equal(atem.Group, 'Video');
  assert.equal(by.Port.Default, 9910);
  assert.equal(by.Port.Required, true);
  assert.equal(by.CheckPower.Default, true);
  assert.equal(by.CheckStreaming.Default, false);
  assert.equal(by.CheckRecording.Default, false);
  assert.equal(by.Timeout.Default, 4000);
  assert.equal(by.Timeout.Advanced, true);
  assert.equal(atem.SupportsLatencyThreshold, false);
  assert.deepEqual(atem._internal.ParseOptions({ Settings: {} }), ON);
});

test('Run rejects a missing address or an invalid port without opening anything', async () => {
  reset();
  assert.deepEqual(await atem.Run({ Address: '', Settings: {} }), {
    Success: false,
    Error: 'No address configured',
  });
  const r = await atem.Run({ Address: '127.0.0.1', Settings: { Port: 70000 } });
  assert.equal(r.Success, false);
  assert.match(r.Error, /Invalid port/);
  assert.equal(Manager.Count(), 0);
});

// --- Debug -------------------------------------------------------------------

test('Debug escapes device-supplied strings and shows PSU and ME 1 rows', () => {
  const html = atem.Debug(
    {
      Success: true,
      Degraded: true,
      DegradedReason: 'Power supply 2 failed',
      LatencyMs: 1.4,
      ProductName: '<script>alert(1)</script>',
      ProtocolVersion: '2.30',
      PowerSupplies: [psu(1, true), psu(2, false, true)],
      Program: { Id: 1, Name: '<img src=x onerror=1>', ShortName: 'CAM1' },
      Preview: { Id: 3010, Name: null, ShortName: null },
      Streaming: { State: 'Streaming', Error: 'None' },
      Recording: { State: 'Idle', Error: 'NoMedia' },
    },
    target(9910)
  );
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<img'));
  assert.match(html, /PSU 1 OK/);
  assert.match(html, /bg-danger[^"]*">PSU 2 failed/);
  const notConnected = atem.Debug(
    { Success: true, PowerSupplies: [psu(1, true), psu(2, false, false)] },
    target(9910)
  );
  assert.match(notConnected, /bg-ghost-light[^"]*">PSU 2 Not connected/);
  assert.ok(!notConnected.includes('failed'));
  assert.match(html, /ME 1 program/);
  assert.match(html, /Source 3010/);
  assert.match(html, /Not recording \(no media\)/);
  assert.match(html, /Degraded/);
});

test('Debug for an offline result shows the error detail', () => {
  const html = atem.Debug(
    { Success: false, Error: 'No reply from the switcher <x>' },
    { Address: '10.0.0.5', Settings: {} }
  );
  assert.match(html, /Offline/);
  assert.match(html, /10\.0\.0\.5:9910/);
  assert.ok(html.includes('&lt;x&gt;'));
});

test.after(() => {
  reset();
});
