// The Server's native program, `showtrak-ping` (native/ping, written in Rust), which
// sends every ping: builds it, and puts it into the packaged app.
//
//   node scripts/build-native.js [platform] [arch]   build it into prebuilt/
//
// Only packaging needs it, so nobody has to have Rust for `npm ci`, `npm run build` or
// `npm test`: without it the Server pings with the system's own `ping`. Packaging
// (forge.config.ts, packageAfterCopy) builds it with cargo when there is one that can
// build for the platform being packaged, and otherwise takes what is in
// native/ping/prebuilt/<platform>-<arch>/.
//
// It goes beside the archive, into the app's resources folder, because it is started as
// a program. On macOS it is signed there with the rest of the app. And then it is proved
// to be there, for this platform and this processor: nobody would notice a Server that
// shipped without it, only that it is slower than it should be.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CRATE = path.join(__dirname, '..', 'native', 'ping');
/** Another folder to take the binaries from, instead of building. For CI and the tests. */
const PREBUILT_VARIABLE = 'SHOWTRAK_NATIVE_PREBUILT';

const TARGETS = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

function programName(Platform) {
  return Platform === 'win32' ? 'showtrak-ping.exe' : 'showtrak-ping';
}

/** What a program file is for, as `platform-arch`, from its first bytes. Null when it is none. */
function identify(File) {
  const Handle = fs.openSync(File, 'r');
  const Head = Buffer.alloc(4096);
  try {
    fs.readSync(Handle, Head, 0, Head.length, 0);
  } finally {
    fs.closeSync(Handle);
  }
  if (Head.toString('latin1', 0, 4) === '\x7fELF') {
    return { 0x3e: 'linux-x64', 0xb7: 'linux-arm64' }[Head.readUInt16LE(18)] ?? null;
  }
  if (Head.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: 'darwin-x64', 0x0100000c: 'darwin-arm64' }[Head.readUInt32LE(4)] ?? null;
  }
  if (Head.toString('latin1', 0, 2) === 'MZ') {
    const At = Head.readUInt32LE(0x3c);
    if (At > Head.length - 6 || Head.toString('latin1', At, At + 4) !== 'PE\0\0') return null;
    return { 0x8664: 'win32-x64', 0xaa64: 'win32-arm64' }[Head.readUInt16LE(At + 4)] ?? null;
  }
  return null;
}

/** cargo, from the PATH or from where rustup puts it. Null when there is none. */
function findCargo() {
  const Name = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  const Home = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  for (const Candidate of ['cargo', path.join(Home, 'bin', Name)]) {
    if (spawnSync(Candidate, ['--version'], { stdio: 'ignore' }).status === 0) return Candidate;
  }
  return null;
}

/** Whether cargo here can be expected to build for it. macOS builds for both its processors. */
function canBuildFor(Platform, Arch) {
  if (Platform !== process.platform || !TARGETS[`${Platform}-${Arch}`]) return false;
  return Arch === process.arch || Platform === 'darwin';
}

/** Build it, and return the file. */
function buildWithCargo(Cargo, Platform, Arch) {
  const Target = TARGETS[`${Platform}-${Arch}`];
  const Result = spawnSync(Cargo, ['build', '--release', '--locked', '--target', Target], {
    cwd: CRATE,
    stdio: 'inherit',
    // Next to the crate whatever the machine's own setting is, so it is found below.
    env: { ...process.env, CARGO_TARGET_DIR: path.join(CRATE, 'target') },
  });
  if (Result.status !== 0) {
    throw new Error(
      `Building showtrak-ping for ${Platform}-${Arch} failed. ` +
        `If the target is missing: rustup target add ${Target}`
    );
  }
  return path.join(CRATE, 'target', Target, 'release', programName(Platform));
}

/** The program for a platform, built or prebuilt. Throws when there is neither. */
function obtainProgram(Platform, Arch) {
  const Override = process.env[PREBUILT_VARIABLE];
  if (!Override && canBuildFor(Platform, Arch)) {
    const Cargo = findCargo();
    if (Cargo) return buildWithCargo(Cargo, Platform, Arch);
  }
  const Prebuilt = path.join(
    Override || path.join(CRATE, 'prebuilt'),
    `${Platform}-${Arch}`,
    programName(Platform)
  );
  if (!fs.existsSync(Prebuilt)) {
    throw new Error(
      `Packaging aborted: there is no showtrak-ping for ${Platform}-${Arch}. ` +
        `Install Rust (https://rustup.rs) to build it, or put the binary at ${Prebuilt}.`
    );
  }
  return Prebuilt;
}

/** Put the program into `Directory`, and fail unless the right one is really there. */
function placeProgram(Source, Directory, Platform, Arch) {
  const File = path.join(Directory, programName(Platform));
  fs.mkdirSync(Directory, { recursive: true });
  if (path.resolve(Source) !== path.resolve(File)) fs.copyFileSync(Source, File);
  fs.chmodSync(File, 0o755);
  const Found = identify(File);
  if (Found !== `${Platform}-${Arch}`) {
    throw new Error(
      `Packaging aborted: ${Source} is ${Found ? `for ${Found}` : 'not a program'}, not for ${Platform}-${Arch}.`
    );
  }
  return File;
}

/** Packaging: build or fetch the program, and put it in the app's resources folder. */
function stageNative(ResourcesPath, Platform, Arch) {
  return placeProgram(obtainProgram(Platform, Arch), ResourcesPath, Platform, Arch);
}

module.exports = { identify, stageNative };

if (require.main === module) {
  const [Platform = process.platform, Arch = process.arch] = process.argv.slice(2);
  try {
    const Directory = path.join(CRATE, 'prebuilt', `${Platform}-${Arch}`);
    console.log(placeProgram(obtainProgram(Platform, Arch), Directory, Platform, Arch));
  } catch (Err) {
    console.error(Err.message);
    process.exit(1);
  }
}
