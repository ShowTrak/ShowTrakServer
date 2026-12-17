// motive's rigid body check against a fake Motive: frames over unicast and
// multicast, the NatNet 3.1 to 4.2 layouts, and the reasons given when tracking
// cannot be judged.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadMotive,
  NAT,
  cstr,
  floats,
  modelDef,
  startMotive,
  useLoopbackFrameListener,
  run,
} = require('../test-support/natnet-motive-harness');

test('motive tracks rigid bodies over unicast (NatNet 4.1) by name and by id', async () => {
  const m = loadMotive();
  const server = await startMotive({
    bodies: [
      { id: 1, name: 'Actor_Head', tracked: true },
      { id: 2, name: 'Prop', tracked: false },
      { id: 3, name: 'Wand', tracked: true, streamed: false },
    ],
    extraModel: [{ type: 0, name: 'Actor', markers: ['a', 'b'] }],
    frameOptions: { markerSets: [{ name: 'Actor', count: 2 }], others: 3 },
  });
  try {
    const result = await run(m, server, {
      CheckRigidBodies: true,
      TrackedRigidBodies: ['actor_head', 'Prop', 'Wand', 'Missing', '1', '7', 'Prop'],
    });
    assert.equal(result.Success, true);
    assert.equal(result.Degraded, true);
    assert.equal(
      result.DegradedReason,
      'Rigid body Prop: not tracked; Rigid body Wand: not streamed; ' +
        'Rigid body Missing: not found in Motive; Rigid body 7: not found in Motive'
    );
    const byEntry = Object.fromEntries(result.RigidBodies.map((r) => [r.Entry, r]));
    assert.equal(byEntry.actor_head.State, 'tracked');
    assert.equal(byEntry.actor_head.Name, 'Actor_Head');
    assert.equal(byEntry['1'].State, 'tracked');
    assert.equal(byEntry['1'].Name, 'Actor_Head');
    assert.ok(result.FramesSampled > 0);
    assert.ok(server.has(NAT.REQUEST_MODELDEF));
    assert.ok(server.has(NAT.KEEPALIVE), 'unicast clients send keep-alives');
    // The probe signs off so Motive stops streaming to a closed port.
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(server.has(NAT.DISCONNECT));
  } finally {
    await server.close();
  }
});

test('motive finishes early once every listed rigid body is tracked', async () => {
  const m = loadMotive();
  const server = await startMotive({ bodies: [{ id: 4, name: 'Cam', tracked: true }] });
  try {
    const started = Date.now();
    const result = await run(m, server, { CheckRigidBodies: true, TrackedRigidBodies: ['Cam'] });
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.ok(Date.now() - started < 450, 'does not wait out the sampling window');
  } finally {
    await server.close();
  }
});

test('motive joins the multicast group the server names (NatNet 4.2, sized model list)', async () => {
  const m = loadMotive();
  const camera = Buffer.concat([cstr('Prime 41 #1234'), floats(7)]);
  const server = await startMotive({
    natnet: [4, 2, 0, 0],
    appVersion: [3, 2, 0, 0],
    multicast: true,
    dataPort: 1600,
    group: '239.1.2.3',
    bodies: [{ id: 9, name: 'Drone', tracked: false }],
    // An unparsed description (camera) BEFORE the rigid body, skipped by size,
    // and a skeleton whose bones must not be mistaken for top-level bodies.
    extraModel: [
      { type: 5, raw: camera },
      { type: 2, name: 'Actor', id: 1, bones: [{ name: 'Hip', id: 1 }] },
    ],
  });
  const seen = useLoopbackFrameListener(m, server);
  try {
    const result = await run(m, server, {
      CheckRigidBodies: true,
      TrackedRigidBodies: ['Drone', 'Hip'],
    });
    assert.deepEqual(seen, [{ Group: '239.1.2.3', Port: 1600 }]);
    assert.equal(result.Degraded, true);
    assert.equal(
      result.DegradedReason,
      'Rigid body Drone: not tracked; Rigid body Hip: not found in Motive'
    );
    assert.ok(!server.has(NAT.KEEPALIVE), 'no keep-alive in multicast mode');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!server.has(NAT.DISCONNECT), 'no disconnect in multicast mode');
  } finally {
    m._internal.SetFrameListenerFactory(null);
    await server.close();
  }
});

test('motive reports a multicast listen failure as a rigid body reason', async () => {
  const m = loadMotive();
  const server = await startMotive({
    multicast: true,
    bodies: [{ id: 1, name: 'A', tracked: true }],
  });
  m._internal.SetFrameListenerFactory((_o, _p, onError) => {
    setTimeout(() => onError(new Error('bind EADDRINUSE 0.0.0.0:1511')), 5);
    return { Close() {} };
  });
  try {
    const result = await run(m, server, { CheckRigidBodies: true, TrackedRigidBodies: ['A'] });
    assert.equal(result.Success, true);
    assert.equal(
      result.DegradedReason,
      'Rigid bodies: failed to listen for frame data on 239.255.42.99:1511 (bind EADDRINUSE 0.0.0.0:1511)'
    );
  } finally {
    m._internal.SetFrameListenerFactory(null);
    await server.close();
  }
});

test('motive parses NatNet 3.1 frames and model lists without section sizes', async () => {
  const m = loadMotive();
  const server = await startMotive({
    natnet: [3, 1, 0, 0],
    appVersion: [2, 1, 0, 0],
    bodies: [
      { id: 1, name: 'Head', tracked: true },
      { id: 5, name: 'Late', tracked: true },
    ],
    frameOptions: { markerSets: [{ name: 'all', count: 4 }], others: 1 },
    // Pre-4.1 lists carry no size, so an unknown type ends the walk: 'Late'
    // (described after it) cannot be resolved by name, only by id.
    modelOverride: modelDef(
      [3, 1],
      [
        { type: 0, name: 'all', markers: ['m1'] },
        { type: 1, name: 'Head', id: 1, markers: 2 },
        { type: 5, raw: Buffer.alloc(40) },
        { type: 1, name: 'Late', id: 5 },
      ]
    ),
  });
  try {
    const result = await run(m, server, {
      CheckRigidBodies: true,
      TrackedRigidBodies: ['Head', 'Late', '5'],
    });
    assert.equal(result.NatNetVersion, '3.1');
    assert.equal(
      result.DegradedReason,
      'Rigid body Late: failed to resolve the name; use its Streaming ID'
    );
    const byEntry = Object.fromEntries(result.RigidBodies.map((r) => [r.Entry, r]));
    assert.equal(byEntry.Head.State, 'tracked');
    assert.equal(byEntry['5'].State, 'tracked');
  } finally {
    await server.close();
  }
});

test('motive refuses rigid body sampling on a pre-3.0 NatNet server', async () => {
  const m = loadMotive();
  const server = await startMotive({
    natnet: [2, 10, 0, 0],
    appVersion: [1, 10, 0, 0],
    connection: null,
  });
  try {
    const result = await run(m, server, { CheckRigidBodies: true, TrackedRigidBodies: ['A'] });
    assert.equal(result.Success, true);
    assert.equal(
      result.DegradedReason,
      'Rigid bodies: NatNet 2.10 is too old for rigid body tracking (needs NatNet 3.0, Motive 2.0 or later)'
    );
    assert.equal(result.Streaming, null);
    assert.ok(!server.has(NAT.REQUEST_MODELDEF));
  } finally {
    await server.close();
  }
});

test('motive rejects frames whose rigid body byte count disagrees with the version', async () => {
  const m = loadMotive();
  const server = await startMotive({
    bodies: [{ id: 1, name: 'A', tracked: true }],
    frameOptions: { badRbSize: true },
  });
  try {
    const result = await run(m, server, {
      Timeout: 1500,
      CheckRigidBodies: true,
      TrackedRigidBodies: ['A'],
    });
    assert.equal(
      result.DegradedReason,
      'Rigid bodies: frame data could not be decoded as NatNet 4.1'
    );
  } finally {
    await server.close();
  }
});

test('motive reports no frame data when Motive streams none', async () => {
  const m = loadMotive();
  const server = await startMotive({ bodies: [{ id: 1, name: 'A' }], sendFrames: false });
  try {
    const result = await run(m, server, {
      Timeout: 1000,
      CheckRigidBodies: true,
      TrackedRigidBodies: ['A'],
    });
    assert.equal(result.Success, true);
    assert.equal(result.DegradedReason, 'Rigid bodies: no frame data received');
  } finally {
    await server.close();
  }
});
