// The NatNet codec (_natnet-shared) the motive method uses: the SDK sample
// layouts, and parsers that never throw on random or truncated input.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadShared,
  NAT,
  packet,
  i32,
  f32,
  cstr,
  serverInfo,
  modelDef,
  frame,
} = require('../test-support/natnet-motive-harness');

test('natnet codec parses the sample layouts', () => {
  const nn = loadShared();
  const info = nn.ParseServerInfo(
    serverInfo({
      name: 'Motive',
      appVersion: [3, 0, 1, 0],
      natnet: [4, 0, 0, 0],
      connection: { dataPort: 1511, multicast: true, group: '239.255.42.99' },
    })
  );
  assert.equal(info.AppName, 'Motive');
  assert.equal(nn.FormatVersion(info.AppVersion), '3.0.1');
  assert.equal(nn.FormatVersion(info.NatNetVersion), '4.0');
  assert.deepEqual(info.Connection, {
    DataPort: 1511,
    Multicast: true,
    MulticastGroup: '239.255.42.99',
  });
  // 264-byte (pre-3.0 shaped) info has no connection block.
  assert.equal(
    nn.ParseServerInfo(serverInfo({ name: 'M', appVersion: [3, 0, 0, 0], natnet: [4, 0, 0, 0] }))
      .Connection,
    null
  );
  assert.equal(nn.DecodeResponse(i32(1), 'int'), 1);
  assert.equal(nn.DecodeResponse(f32(119.88), 'float').toFixed(2), '119.88');
  assert.equal(nn.DecodeResponse(cstr('C:/x/'), 'string'), 'C:/x/');
  assert.equal(nn.DecodeResponse(f32(1), 'string'), null);
  assert.equal(nn.DecodeResponse(cstr('abcdef'), 'float'), null);
  // Encoders match the samples.
  assert.deepEqual([...nn.EncodeRequest('FrameRate').subarray(0, 4)], [2, 0, 10, 0]);
  assert.deepEqual([...nn.EncodeSimple(10)], [10, 0, 0, 0]);
  const connect = nn.EncodeConnect();
  assert.equal(connect.readUInt16LE(2), 273);
  assert.ok(connect.subarray(4).every((b) => b === 0));
  // NatNet 4.0 frame (no sizes) and model list with marker names.
  const f = nn.ParseFrameRigidBodies(
    frame([4, 0], 42, [{ id: 3, tracked: true }], { markerSets: [{ name: 'x', count: 1 }] }),
    4,
    0
  );
  assert.deepEqual(f, { FrameNumber: 42, Bodies: [{ Id: 3, Tracked: true }] });
  const defs = nn.ParseModelDefs(modelDef([4, 0], [{ type: 1, name: 'R', id: 3 }]), 4, 0);
  assert.deepEqual(defs, { RigidBodies: [{ Id: 3, Name: 'R' }], Complete: true });
  // A 4.1+ description whose size disagrees with the parse stops the walk.
  const lying = nn.ParseModelDefs(
    modelDef(
      [4, 1],
      [
        { type: 1, name: 'R', id: 3, size: 5 },
        { type: 1, name: 'S', id: 4 },
      ]
    ),
    4,
    1
  );
  assert.equal(lying.Complete, false);
  assert.deepEqual(lying.RigidBodies, [{ Id: 3, Name: 'R' }]);
  assert.equal(nn.ParseFrameRigidBodies(frame([2, 10], 1, []), 2, 10), null);
});

test('natnet parsers never throw on random or truncated input', () => {
  const nn = loadShared();
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const good = [
    packet(NAT.FRAMEOFDATA, frame([4, 1], 1, [{ id: 1, tracked: true }], { others: 2 })),
    packet(NAT.MODELDEF, modelDef([4, 2], [{ type: 1, name: 'R', id: 1 }])),
    packet(
      NAT.SERVERINFO,
      serverInfo({ name: 'Motive', appVersion: [3, 1, 0, 0], natnet: [4, 1, 0, 0] })
    ),
  ];
  const inputs = [];
  for (const g of good) for (let n = 0; n <= g.length; n++) inputs.push(g.subarray(0, n));
  for (let i = 0; i < 1500; i++) {
    const b = Buffer.alloc(rand() % 600);
    for (let j = 0; j < b.length; j++) b[j] = rand() & 0xff;
    inputs.push(b);
  }
  for (const buf of inputs) {
    const pkt = nn.ParsePacket(buf);
    const payload = pkt ? pkt.Payload : buf;
    for (const [maj, min] of [
      [3, 0],
      [4, 0],
      [4, 1],
      [4, 2],
    ]) {
      nn.ParseFrameRigidBodies(payload, maj, min);
      nn.ParseModelDefs(payload, maj, min);
    }
    nn.ParseServerInfo(payload);
    nn.DecodeResponse(payload, 'int');
    nn.DecodeResponse(payload, 'string');
  }
  assert.equal(nn.ParsePacket(Buffer.from([1, 0])), null);
  assert.equal(nn.ParsePacket(null), null);
});
