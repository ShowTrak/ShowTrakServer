const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Exercises src/UI/js/app/lib/script-targeting.ts: the rules that decide which
// machines a script is OFFERED against in the context menu.
//
// Extracted from wire-context-menu.ts, where it was a private function inside a
// 790-line DOM module and therefore untestable.
//
// The authoritative whitelist gate is server-side, in
// ScriptWhitelistManager.IsClientAllowed. This is the renderer's copy, and its
// job is to keep a restricted machine out of the menu in the first place. That
// still matters: a script offered against the wrong machine is a script an
// operator will eventually run on the wrong machine, and scripts are how you
// reboot, shut down or reconfigure a rig mid-show.
//
// Both directions are failures:
//   - too permissive: a script restricted to three machines appears against all
//     of them, and the restriction only takes effect after the operator has
//     already pressed it;
//   - too strict: a legitimate target silently disappears from the menu, and
//     the operator concludes the script is broken.

const TARGETING_PATH = path.join(
  __dirname,
  '..',
  'dist-test',
  'UI',
  'js',
  'app',
  'lib',
  'script-targeting.js'
);

const {
  GetScriptElevationBlock,
  GetScriptSkipReason,
  IsClientWhitelisted,
  IsScriptTargetable,
  ResolveScriptTargets,
} = require(TARGETING_PATH);

const client = (O = {}) => ({ UUID: 'c1', GroupID: 1, OperatingSystem: 'Windows', ...O });
const script = (O = {}) => ({ CompatiblePlatforms: ['Windows'], Whitelist: null, ...O });

// --- Whitelist admission ----------------------------------------------------

test('a script with no whitelist is unrestricted', () => {
  // The default for every script nobody has narrowed; treating absent as
  // "deny all" would make every existing script vanish from the menu.
  for (const Scope of [null, undefined]) {
    assert.equal(IsClientWhitelisted(Scope, client()), true, `scope ${JSON.stringify(Scope)}`);
  }
});

test('an explicit workspace scope is unrestricted', () => {
  assert.equal(IsClientWhitelisted({ Workspace: true }, client()), true);
  // ...and workspace wins even when the other lists are empty, which is what
  // distinguishes "everyone" from "nobody yet".
  assert.equal(IsClientWhitelisted({ Workspace: true, Clients: [], Groups: [] }, client()), true);
});

test('an empty non-workspace scope admits nobody', () => {
  // The distinction that matters: a scope narrowed to nothing must not fall
  // back to "everyone". That is how a restricted script escapes its restriction.
  assert.equal(IsClientWhitelisted({ Workspace: false }, client()), false);
  assert.equal(IsClientWhitelisted({ Workspace: false, Clients: [], Groups: [] }, client()), false);
});

test('a directly named client is admitted', () => {
  const Scope = { Workspace: false, Clients: ['c1'], Groups: [] };
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c1' })), true);
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c2' })), false);
});

test('a client in a whitelisted group is admitted', () => {
  const Scope = { Workspace: false, Clients: [], Groups: [1] };
  assert.equal(IsClientWhitelisted(Scope, client({ GroupID: 1 })), true);
  assert.equal(IsClientWhitelisted(Scope, client({ GroupID: 2 })), false);
});

test('group membership is compared numerically', () => {
  // Group ids arrive as numbers from the API and as strings from DOM datasets;
  // a strict comparison would silently deny every client on one of those paths.
  const Scope = { Workspace: false, Clients: [], Groups: [1] };
  assert.equal(IsClientWhitelisted(Scope, client({ GroupID: '1' })), true);
});

test('an ungrouped client is never admitted by a group rule', () => {
  const Scope = { Workspace: false, Clients: [], Groups: [1] };
  assert.equal(IsClientWhitelisted(Scope, client({ GroupID: null })), false);
  assert.equal(IsClientWhitelisted(Scope, client({ GroupID: undefined })), false);
});

test('either rule alone is enough', () => {
  const Scope = { Workspace: false, Clients: ['c9'], Groups: [7] };
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c9', GroupID: 1 })), true, 'by uuid');
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c1', GroupID: 7 })), true, 'by group');
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c1', GroupID: 1 })), false);
});

test('a malformed client is denied rather than admitted', () => {
  // Fail closed: an entity we cannot identify must not inherit a whitelist.
  const Scope = { Workspace: false, Clients: ['c1'], Groups: [1] };
  for (const Value of [null, undefined, {}, { UUID: '' }]) {
    assert.equal(IsClientWhitelisted(Scope, Value), false, `client ${JSON.stringify(Value)}`);
  }
});

test('a malformed scope list does not throw or admit', () => {
  for (const Scope of [
    { Workspace: false, Clients: 'c1', Groups: 1 },
    { Workspace: false, Clients: null, Groups: null },
    { Workspace: false },
  ]) {
    assert.equal(IsClientWhitelisted(Scope, client()), false, `scope ${JSON.stringify(Scope)}`);
  }
});

// --- OS compatibility + whitelist together ---------------------------------

test('a script is targetable only when BOTH conditions hold', () => {
  const Restricted = script({ Whitelist: { Workspace: false, Clients: ['c1'], Groups: [] } });

  assert.equal(
    IsScriptTargetable(Restricted, client({ UUID: 'c1', OperatingSystem: 'Windows' })),
    true
  );
  assert.equal(
    IsScriptTargetable(Restricted, client({ UUID: 'c1', OperatingSystem: 'Linux' })),
    false,
    'wrong OS must not be offered even when whitelisted'
  );
  assert.equal(
    IsScriptTargetable(Restricted, client({ UUID: 'c2', OperatingSystem: 'Windows' })),
    false,
    'right OS must not be offered when not whitelisted'
  );
});

// A disabled script is one its author switched off in the Script Manager; it
// must not be offered in the menu however well it otherwise fits the selection.
test('a disabled script is never a target', () => {
  assert.equal(IsScriptTargetable(script({ isEnabled: false }), client()), false);
  assert.deepEqual(
    ResolveScriptTargets(script({ isEnabled: false }), [client(), client({ UUID: 'c2' })]),
    []
  );
  assert.equal(IsScriptTargetable(script({ isEnabled: true }), client()), true);
});

test('a client with no reported OS is never a target', () => {
  // A client that has not reported its platform cannot be matched against
  // CompatiblePlatforms, and guessing would run a Windows script on a Mac.
  for (const OperatingSystem of ['', null, undefined]) {
    assert.equal(IsScriptTargetable(script(), client({ OperatingSystem })), false);
  }
  assert.equal(IsScriptTargetable(script(), null), false);
});

test('a script with no compatible platforms targets nothing', () => {
  // Empty means "declared for no platform", which is different from
  // "unrestricted"; the whitelist handles that axis, not this one.
  for (const CompatiblePlatforms of [[], null, undefined, 'Windows']) {
    assert.equal(
      IsScriptTargetable(script({ CompatiblePlatforms }), client()),
      false,
      `platforms ${JSON.stringify(CompatiblePlatforms)}`
    );
  }
});

test('OS matching is exact, not fuzzy', () => {
  // 'Windows' and 'Windows 11' are different values on the wire; matching
  // loosely would offer a script to a platform it was never tested on.
  const Script = script({ CompatiblePlatforms: ['Windows'] });
  assert.equal(IsScriptTargetable(Script, client({ OperatingSystem: 'Windows' })), true);
  assert.equal(IsScriptTargetable(Script, client({ OperatingSystem: 'windows' })), false);
  assert.equal(IsScriptTargetable(Script, client({ OperatingSystem: 'Windows 11' })), false);
});

test('a multi-platform script targets each of its platforms', () => {
  const Script = script({ CompatiblePlatforms: ['Windows', 'Darwin', 'Linux'] });
  for (const OperatingSystem of ['Windows', 'Darwin', 'Linux']) {
    assert.equal(IsScriptTargetable(Script, client({ OperatingSystem })), true, OperatingSystem);
  }
  assert.equal(IsScriptTargetable(Script, client({ OperatingSystem: 'FreeBSD' })), false);
});

// --- Resolving a selection --------------------------------------------------

test('only the admitted subset of a mixed selection is targeted', () => {
  // The behaviour the menu depends on: with a mix, the script shows once and
  // runs for the admitted subset only; it does not run for everyone, and it
  // does not disappear.
  const Script = script({
    CompatiblePlatforms: ['Windows'],
    Whitelist: { Workspace: false, Clients: ['a'], Groups: [7] },
  });

  const Targets = ResolveScriptTargets(Script, [
    client({ UUID: 'a', GroupID: 1 }),
    client({ UUID: 'b', GroupID: 7 }),
    client({ UUID: 'c', GroupID: 1 }),
    client({ UUID: 'd', GroupID: 7, OperatingSystem: 'Linux' }),
  ]);

  assert.deepEqual(Targets, ['a', 'b']);
});

test('a script with no admitted clients resolves to nothing', () => {
  // An empty result is how the caller knows to omit the entry entirely, rather
  // than offering something that would do nothing.
  const Script = script({ Whitelist: { Workspace: false, Clients: ['nobody'], Groups: [] } });
  assert.deepEqual(ResolveScriptTargets(Script, [client(), client({ UUID: 'c2' })]), []);
});

test('an unrestricted script targets every compatible client', () => {
  const Targets = ResolveScriptTargets(script(), [
    client({ UUID: 'a' }),
    client({ UUID: 'b' }),
    client({ UUID: 'c', OperatingSystem: 'Linux' }),
  ]);
  assert.deepEqual(Targets, ['a', 'b']);
});

test('an absent or malformed client list resolves to nothing', () => {
  for (const Clients of [null, undefined, [], 'nope', {}]) {
    assert.deepEqual(
      ResolveScriptTargets(script(), Clients),
      [],
      `clients ${JSON.stringify(Clients)}`
    );
  }
});

test('selection order is preserved, so the menu matches the tile order', () => {
  const Targets = ResolveScriptTargets(script(), [
    client({ UUID: 'third' }),
    client({ UUID: 'first' }),
    client({ UUID: 'second' }),
  ]);
  assert.deepEqual(Targets, ['third', 'first', 'second']);
});

// --- Tag-based whitelists ----------------------------------------------------
// A whitelist may admit machines by tag, and tags nest. Getting this wrong here
// hides a script from a machine that is in fact permitted: the operator sees
// no entry in the menu and no reason why.

const wlTag = (TagID, Scope) => ({
  TagID,
  Scope: { Workspace: false, Groups: [], Clients: [], Tags: [], ...Scope },
});

test('a whitelisted tag admits the machines it covers', () => {
  const Tags = [wlTag(1, { Clients: ['c1'], Groups: [4] })];
  const Scope = { Workspace: false, Groups: [], Clients: [], Tags: [1] };

  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c1' }), Tags), true, 'named by the tag');
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c9', GroupID: 4 }), Tags), true);
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'c9', GroupID: 5 }), Tags), false);
});

test('a whitelisted tag reaches through the tags it absorbs', () => {
  const Tags = [wlTag(1, { Tags: [2] }), wlTag(2, { Clients: ['deep'] })];
  const Scope = { Workspace: false, Groups: [], Clients: [], Tags: [1] };
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'deep' }), Tags), true);
  assert.equal(IsClientWhitelisted(Scope, client({ UUID: 'other' }), Tags), false);
});

test('a tag-restricted script is offered on the machines the tag covers', () => {
  const Tags = [wlTag(1, { Clients: ['c1'] })];
  const Script = {
    CompatiblePlatforms: ['Windows'],
    Whitelist: { Workspace: false, Groups: [], Clients: [], Tags: [1] },
  };
  const Windows = (UUID) => client({ UUID, OperatingSystem: 'Windows' });

  assert.equal(IsScriptTargetable(Script, Windows('c1'), Tags), true);
  assert.equal(IsScriptTargetable(Script, Windows('c2'), Tags), false);
  assert.deepEqual(ResolveScriptTargets(Script, [Windows('c1'), Windows('c2')], Tags), ['c1']);
});

// --- Skip reasons (the context menu's info popover) -------------------------

test('a skip reason names the OS before the whitelist before the machine', () => {
  const Script = script({ Whitelist: { Workspace: false, Groups: [], Clients: ['c1'], Tags: [] } });
  const Reason = (O) => GetScriptSkipReason(Script, client({ Online: true, ...O }));

  assert.equal(Reason({}), null);
  assert.equal(Reason({ Online: false }), 'Offline');
  assert.equal(Reason({ UUID: 'c2' }), 'Disabled');
  assert.equal(Reason({ UUID: 'c2', Online: false }), 'Disabled');
  assert.equal(Reason({ OperatingSystem: 'Linux', UUID: 'c2', Online: false }), 'Unsupported');
  assert.equal(Reason({ OperatingSystem: undefined }), 'Unsupported');
});

// --- Scripts that run as administrator ---------------------------------------

const CAN = { Available: true, Reason: null, Mode: 'helper' };
const cannot = (Reason) => ({ Available: false, Reason, Mode: null });

test('a client that cannot give administrator rights is a skip reason for a script that needs them', () => {
  const Admin = script({ Elevated: true });
  const Reason = (O) => GetScriptSkipReason(Admin, client({ Online: true, ...O }));

  assert.equal(Reason({ Elevation: CAN }), null);
  assert.equal(Reason({ Elevation: cannot('not-installed') }), 'No admin helper');
  assert.equal(Reason({ Elevation: cannot('start-failed') }), 'Admin helper not started');
  assert.equal(Reason({ Elevation: cannot('unencrypted') }), 'Not encrypted');
  assert.equal(Reason({ Elevation: cannot('unsupported') }), 'No admin rights');
  // A client that never reported is one that predates the setting.
  assert.equal(Reason({}), 'Client too old');
  assert.equal(Reason({ Online: false, Elevation: CAN }), 'Offline');
  // An ordinary script asks nothing of it.
  assert.equal(
    GetScriptSkipReason(script(), client({ Online: true, Elevation: cannot('not-installed') })),
    null
  );
});

test('an administrator script is greyed out only when no target can run it', () => {
  const Admin = script({ Elevated: true });
  const Able = client({ UUID: 'a', Online: true, Elevation: CAN });
  const NoHelper = client({ UUID: 'b', Online: true, Elevation: cannot('not-installed') });
  const Plain = client({ UUID: 'c', Online: true, Elevation: cannot('unencrypted') });
  const Off = client({ UUID: 'd', Online: false, Elevation: CAN });

  assert.equal(GetScriptElevationBlock(Admin, [Able]), null);
  assert.equal(GetScriptElevationBlock(Admin, [NoHelper, Able, Off]), null);
  assert.equal(GetScriptElevationBlock(Admin, []), null);
  assert.equal(GetScriptElevationBlock(Admin, null), null);
  // Never an ordinary script, whatever its targets can do.
  assert.equal(GetScriptElevationBlock(script(), [NoHelper, Off]), null);
  assert.equal(GetScriptElevationBlock(script({ Elevated: 'yes' }), [NoHelper]), null);

  assert.match(
    GetScriptElevationBlock(Admin, [NoHelper]),
    /helper is not installed on this client/
  );
  assert.match(GetScriptElevationBlock(Admin, [Off]), /This client is offline/);
  assert.match(
    GetScriptElevationBlock(Admin, [NoHelper, { ...NoHelper, UUID: 'e' }]),
    /none of the selected clients can run it: the administrator helper is not installed on any/
  );
  assert.match(GetScriptElevationBlock(Admin, [NoHelper, Plain, Off]), /The info icon says why/);
});

test('no reason an administrator script is greyed out for has an em dash in it', () => {
  const Admin = script({ Elevated: true });
  for (const Reason of ['not-installed', 'start-failed', 'unencrypted', 'unsupported']) {
    const One = client({ Online: true, Elevation: cannot(Reason) });
    for (const Targets of [[One], [One, One]]) {
      assert.doesNotMatch(GetScriptElevationBlock(Admin, Targets), /\u2014/);
    }
  }
});
