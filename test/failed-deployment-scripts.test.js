// After a deployment that failed, only the scripts whose own files did not arrive are
// held back. Which those are is read from what the client answered (ScriptsNotDeployed
// in ScriptExecutionManager/deployment-hold.ts). A text that does not tell counts for
// every script: holding one back too many is safe, one too few is not.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
const { ScriptsNotDeployed } = require(
  path.join(DIST, 'ScriptExecutionManager', 'deployment-hold.js')
);
const { Manager: SocketValidation } = require(path.join(DIST, 'SocketValidation', 'index.js'));

const read = (Text) => {
  const Found = ScriptsNotDeployed(Text);
  return Found && Object.fromEntries(Found);
};

// Every failure ShowTrak Client 3.32.1-beta06 can report for one file or script
// (ScriptManager/index.ts and deploy.ts there), with the script it is about.
const CLIENT_SAYS = {
  'a file the server would not hand out':
    'Failed to download locked.dat from https://127.0.0.1:44405/Cues/locked.dat: 500 Internal Server Error',
  'a file it could not write':
    "Failed to deploy Cues/more.dat: EACCES: permission denied, open '/home/op/.config/ShowTrakClient/Scripts/Cues/more.dat'",
  'a file that arrived changed':
    'Refusing to deploy Cues/a.bin: checksum mismatch (expected 9f86d081, got e3b0c442)',
  'a file path that leads out of the script':
    'Refusing to deploy Cues/../../x.sh: path escapes the script directory',
  'a script folder that leads out of the scripts':
    'Refusing to deploy Cues: script ID escapes the scripts directory',
  'a file fetched over a connection it has left':
    'Not deploying Cues/a.bin: it came over the unencrypted connection this client has since left',
  'a folder it could not make':
    "Failed to create folder lib/sub for Cues: EACCES: permission denied, mkdir '/home/op/.config/ShowTrakClient/Scripts/Cues/lib/sub'",
  'a Script.json it was told is broken': 'Invalid command JSON (Script.json) for Cues',
  'a Script.json it was told is broken, with the reason':
    'Invalid command JSON (Script.json) for Cues (Unexpected end of JSON input)',
};

for (const [What, Text] of Object.entries(CLIENT_SAYS)) {
  test(`the script is read from ${What}`, () => {
    assert.deepEqual(read(Text), { Cues: Text });
  });
}

test('each script gets what was said of it, and a script that was not named gets nothing', () => {
  const A1 = CLIENT_SAYS['a file it could not write'];
  const B = 'Failed to download b.txt from http://10.0.40.31:3000/Lights/b.txt: 404 Not Found';
  const A2 = CLIENT_SAYS['a file that arrived changed'];
  assert.deepEqual(read([A1, B, A2].join('; ')), { Cues: `${A1}; ${A2}`, Lights: B });
});

test('one script ID that begins or ends another is not taken for it', () => {
  for (const ID of ['Cue', 'Cues_2', 'Cues-2', 'My-Cues', 'cues', 'Cues2']) {
    for (const Text of Object.values(CLIENT_SAYS)) {
      const Found = ScriptsNotDeployed(Text.replaceAll('Cues', ID));
      assert.deepEqual([...Found.keys()], [ID], Text);
    }
  }
});

test('file names with spaces, brackets, colons, "#" and "%" do not hide the script', () => {
  for (const Text of [
    'Failed to download cue #1 (take 2) [final]: 50%.txt from http://10.0.0.5:3000/Cues/cue%20%231%20(take%202)%20%5Bfinal%5D%3A%2050%25.txt: 404 Not Found',
    'Failed to deploy Cues/sub dir/take (2) [final]: v3.txt: ENOSPC: no space left on device, write',
    // A Windows server lists paths with backslashes.
    'Failed to download lib\\a b.txt from http://10.0.0.5:3000/Cues/lib/a%20b.txt: 404 Not Found',
    "Failed to deploy Cues/lib\\a.txt: EPERM: operation not permitted, open 'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Scripts\\Cues\\lib\\a.txt'",
    'Failed to download a.txt from http://[fe80::1]:3000/Cues/a.txt: 404 Not Found',
    'Failed to create folder a: b (c)/d for Cues: EEXIST: file already exists',
  ]) {
    assert.deepEqual(Object.keys(read(Text)), ['Cues'], Text);
  }
});

// The script a failure is about is never left out: it is named, or nothing is told.
const covers = (Text, ID) => {
  const Found = ScriptsNotDeployed(Text);
  return Found === null || Found.has(ID);
};

test('a file name that reads like another failure never clears the script it belongs to', () => {
  for (const Text of [
    // "; " in a name cuts the failure in two.
    'Failed to deploy Cues/a; b.txt: EACCES: permission denied',
    'Failed to create folder notes for Other: v2; final for Cues: EACCES: permission denied',
    'Failed to create folder a; Failed to deploy Other/b for Cues: EACCES: permission denied',
    'Failed to download q for Other: r; Failed to deploy Other/x from http://10.0.0.5:3000/Cues/q%20for%20Other%3A%20r%3B%20Failed%20to%20deploy%20Other/x: 404 Not Found',
    'Failed to download a; Failed to deploy Other/c from http://10.0.0.5:3000/Cues/a%3B%20Failed%20to%20deploy%20Other/c: 404 Not Found',
    // Without "; ", the other script is held back as well, which is safe.
    'Failed to create folder notes for Other: x for Cues: EACCES: permission denied',
    'Failed to download how to deploy Other/x.txt from http://10.0.0.5:3000/Cues/how%20to%20deploy%20Other/x.txt: 404 Not Found',
  ]) {
    assert.equal(covers(Text, 'Cues'), true, Text);
  }
  assert.equal(read('Failed to deploy Cues/a; b.txt: EACCES: permission denied'), null);
});

test('any made-up file name leaves the scripts that failed held back', () => {
  // The texts as the client builds them, from names made of the characters that matter.
  let Seed = 20261228;
  const next = (Below) => {
    Seed = (Seed * 1103515245 + 12345) % 2147483648;
    return Seed % Below;
  };
  const PIECES = ['a', 'B', '7', ' ', '; ', ': ', '/', '(', ')', '[', ']', '#', '%', '_', '-', '.'];
  const WORDS = [
    ' for ',
    'Failed to deploy ',
    'Refusing to deploy ',
    'Failed to create folder ',
    'Other/',
    'Other: ',
    'http://h:1/Other/',
    ': script ID escapes',
  ];
  const name = () => {
    let Out = '';
    for (let i = 0, n = 1 + next(6); i < n; i++) {
      Out += next(4) === 0 ? WORDS[next(WORDS.length)] : PIECES[next(PIECES.length)];
    }
    return Out;
  };
  const encode = (Path) => Path.split('/').map(encodeURIComponent).join('/');
  const FORMS = [
    (ID, File) =>
      `Failed to download ${File} from http://10.0.0.5:3000/${ID}/${encode(File)}: 404 Not Found`,
    (ID, File) =>
      `Failed to deploy ${ID}/${File}: EACCES: permission denied, open '/s/${ID}/${File}'`,
    (ID, File) => `Refusing to deploy ${ID}/${File}: checksum mismatch (expected aa, got bb)`,
    (ID, File) => `Refusing to deploy ${ID}/${File}: path escapes the script directory`,
    (ID, File) =>
      `Not deploying ${ID}/${File}: it came over the unencrypted connection this client has since left`,
    (ID, File) =>
      `Failed to create folder ${File} for ${ID}: EACCES: permission denied, mkdir '/s/${ID}/${File}'`,
    (ID) => `Refusing to deploy ${ID}: script ID escapes the scripts directory`,
  ];
  const IDS = ['Cues', 'Cue', 'Cues_2', 'Lights', 'A-1', 'Other'];
  let Told = 0;
  for (let Round = 0; Round < 4000; Round++) {
    const Failed = new Set();
    const Parts = [];
    for (let i = 0, n = 1 + next(3); i < n; i++) {
      const ID = IDS[next(IDS.length)];
      Failed.add(ID);
      Parts.push(FORMS[next(FORMS.length)](ID, name()));
    }
    const Text = Parts.join('; ');
    if (Text.length >= 2048) continue;
    const Found = ScriptsNotDeployed(Text);
    if (Found) Told += 1;
    for (const ID of Failed) assert.equal(covers(Text, ID), true, `${ID} cleared by: ${Text}`);
  }
  assert.ok(Told > 1000, `only ${Told} of the texts told anything`);
});

test('a text that is not a list of such failures counts for every script', () => {
  for (const Text of [
    'disk full',
    'the connection to the client was lost',
    'Client is not online',
    'Client not found in internal database',
    'Failed to deploy scripts',
    'Invalid command JSON (Script.json): missing script ID',
    'the unencrypted connection this was asked for on has been left for an encrypted one',
    // An error that ended the whole deployment, as the client passes it on.
    "EACCES: permission denied, mkdir '/home/op/.config/ShowTrakClient/Scripts/Cues'",
    "ENOTDIR: not a directory, scandir '/home/op/.config/ShowTrakClient/Scripts/Cues/lib'",
    // One part of it is understood, the other is not.
    `${CLIENT_SAYS['a file it could not write']}; something a later client says`,
    `Invalid command JSON (Script.json): missing script ID; ${CLIENT_SAYS['a file it could not write']}`,
    // It begins like a failure but names no script.
    'Failed to deploy Cues',
    'Failed to download a.txt',
  ]) {
    assert.equal(read(Text), null, Text);
  }
});

// A file that is in use on a Windows client, as Client 3.32.1-beta06 reports it there:
// some 160 characters each, so a script with a program and its libraries in use is
// far past what is kept and shown of an answer.
const IN_USE = (i) =>
  `Failed to deploy Player/bin/library-${i}.dll: EBUSY: resource busy or locked, open ` +
  `'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Scripts\\Player\\bin\\library-${i}.dll'`;

test('a long answer is read whole, whatever is kept and shown of it', () => {
  const Long = Array.from({ length: 20 }, (_, i) => IN_USE(i)).join('; ');
  const Kept = SocketValidation.ExecutionError(Long);
  assert.ok(Kept.length < Long.length, 'the answer fits what is kept: nothing to guard');
  // The scripts are read from the answer as it came.
  assert.equal(SocketValidation.DeploymentAnswer(Long), Long);
  assert.deepEqual(Object.keys(read(Long)), ['Player'], 'only the script it names is held back');
});

test('what is said of one script stays short, and says how many more failures there were', () => {
  const Reason = read(Array.from({ length: 20 }, (_, i) => IN_USE(i)).join('; ')).Player;
  assert.ok(Reason.startsWith(`${IN_USE(0)}; ${IN_USE(1)}`), Reason);
  assert.match(Reason, /; and 1[0-9] more$/);
  assert.ok(Reason.length < 620, `${Reason.length} characters`);
  // A few short ones are all given, as they came.
  const Two = `${IN_USE(0)}; ${IN_USE(1)}`;
  assert.equal(read(Two).Player, Two);
  // One that is too long by itself is cut off.
  const Endless = read(`Failed to deploy Player/${'x'.repeat(2000)}.bin: EBUSY`).Player;
  assert.equal(Endless.length, 601);
  assert.ok(Endless.endsWith('…'));
});

test('an answer that was cut off on arrival counts for every script', () => {
  const Failure = (i) => `Failed to deploy Script_${i}/data.bin: EACCES: permission denied`;
  const Endless = Array.from({ length: 6000 }, (_, i) => Failure(i)).join('; ');
  // What the queue reads the scripts from is what the socket layer let through.
  const Arrived = SocketValidation.DeploymentAnswer(Endless);
  assert.ok(Arrived.length < Endless.length, 'the answer is no longer cut off: nothing to guard');
  assert.equal(read(Arrived), null, 'the scripts named after the cut would run');
  // One that fits is read in full.
  const Many = Array.from({ length: 200 }, (_, i) => Failure(i)).join('; ');
  assert.equal(SocketValidation.DeploymentAnswer(Many), Many);
  assert.equal(Object.keys(read(Many)).length, 200);
});
