// The first bytes of a program for a platform and processor, and nothing else:
// enough for what scripts/build-native.js checks.
function fakeProgram(Target) {
  const Bytes = Buffer.alloc(512);
  const [Platform, Arch] = Target.split('-');
  if (Platform === 'linux') {
    Bytes.write('\x7fELF', 0, 'latin1');
    Bytes.writeUInt16LE(Arch === 'x64' ? 0x3e : 0xb7, 18);
  } else if (Platform === 'darwin') {
    Bytes.writeUInt32LE(0xfeedfacf, 0);
    Bytes.writeUInt32LE(Arch === 'x64' ? 0x01000007 : 0x0100000c, 4);
  } else {
    Bytes.write('MZ', 0, 'latin1');
    Bytes.writeUInt32LE(0x80, 0x3c);
    Bytes.write('PE\0\0', 0x80, 'latin1');
    Bytes.writeUInt16LE(Arch === 'x64' ? 0x8664 : 0xaa64, 0x84);
  }
  return Bytes;
}

module.exports = { fakeProgram };
