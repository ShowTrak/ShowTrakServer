// What the released Clients (3.21.0 to 3.32) report for the catalog below. They hash it
// without the icon, so the Server must know that form as "has these scripts".
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BuildDeploymentFingerprint,
} = require('../dist/Modules/ScriptManager/deployment-fingerprint.js');

const REPORTED = '13c413ae078f681e26919f2224af8cd14408faa5a000fd37912a4c455c9aca1a';
const Common = {
  Description: '',
  Colour: 6,
  Weight: 10,
  Confirmation: false,
  Timeout: 20000,
  isEnabled: true,
  isValid: true,
  Platforms: { Windows: 'w.bat' },
  Arguments: { Windows: '' },
  ConsoleFilter: { Mode: 'none', Pattern: '', Strip: false },
  Files: [
    { Path: 'w.bat', Type: 'file', Checksum: 'abc' },
    { Path: 'Script.json', Type: 'file', Checksum: 'def' },
  ],
};
const Catalog = [
  { ...Common, ID: 'b', Name: 'B', Icon: 'hdd' },
  { ...Common, ID: 'A', Name: 'A' },
];

test('the form without the icon is what the released clients report', () => {
  assert.equal(BuildDeploymentFingerprint(Catalog, { WithIcon: false }), REPORTED);
  assert.notEqual(BuildDeploymentFingerprint(Catalog), REPORTED);
});
