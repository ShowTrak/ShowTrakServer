# Developing ShowTrak Server

The technical reference for building and working on ShowTrak Server. For what it does and how to get it, see the [README](README.md) or [showtrak.co.uk](https://showtrak.co.uk).

## What This Project Is

ShowTrak Server is the desktop control plane for ShowTrak. It is an Electron app that runs on an operator machine and manages many ShowTrak Client nodes on a local network.

Core outcomes:

- Observe machine status in near real time: vitals, hardware, applications, power and temperatures
- Adopt and organize clients by group and tag
- Execute scripted actions across single or bulk targets
- Monitor show devices and services (network probes, show control, lighting, video, audio, UPS, projectors)
- Trigger alert actions from rule-based events
- Control systems through OSC and Wake-on-LAN
- Expose a browser-based companion Web UI for remote dashboards and actions

Companion client agent repository: <a href="https://github.com/ShowTrak/ShowTrakClient"><strong>ShowTrak Client</strong></a>

## Scope Overview

ShowTrak Server includes all of the following in a single app/runtime:

- Desktop UI (Electron renderer in `src/UI`)
- Main process orchestration and IPC bridge (`src/main.ts`, `src/bridge_main.ts`)
- Client socket server and Web UI socket namespace (`src/Modules/Server`)
- Persistent local data (SQLite + show file workflow)
- Monitoring targets and history
- Alerting engine + pluggable action handlers
- Script catalog + execution queue
- Network discovery and adoption flows
- Auto-update hooks for packaged desktop builds

## Key Features

### Device and Group Management

- Client adoption queue for unmanaged devices
- Full client list sync and update broadcasts
- Group creation, deletion, and ordering
- Per-client updates and unadopt workflow

### Client Monitoring

Each ShowTrak Client reports, and the server judges:

- **Vitals:** CPU and memory usage (every second), operating-system uptime and
  boot time. On macOS, memory reads as Activity Monitor's "Memory Used" from
  client 3.27.0.
- **Hardware:** USB devices (port, firmware, Windows device errors), displays
  (mode, rotation, position, primary), audio endpoints (format, default, level,
  mute) and network interfaces (addresses, router).
- **Applications:** what is running, which instances are hung ("Not
  Responding", Windows only), and which application holds the foreground
  (Windows, macOS, and Linux with `xdotool` on X11). They can be started, stopped,
  force stopped and restarted from here (`src/Modules/Server/application-control.ts`)
  on the same terms as services, below. Only the application's name is sent, and an
  application that has not closed 10 seconds after a stop is left open.
- **Services:** Windows services, systemd units and launchd jobs, with their state
  and start type. The full list stays on the server and is asked for when it is
  looked at; the client's view carries only the monitored ones.
  Services can be started, stopped and restarted from here, in Show mode too
  (`src/Modules/Server/service-control.ts`). What needs administrator rights (every
  service on Windows, the machine's own on Linux and macOS) goes only to a client
  that can run a script as administrator. In the Web UI it takes the script
  permission.
- **Remote Desktop:** see and control one monitor of a client, in its window or a window
  of its own (`src/Modules/RemoteDesktopManager`; the contract is `docs/remote-desktop.md`
  in ShowTrak-Protocol). Files dropped on it are sent with
  `src/Modules/FileTransferManager`, which knows nothing of Remote Desktop and can move
  files either way for other features (`docs/file-transfer.md`).
- **Files:** browse the drives of a client and work with its files, in the Files tab of its
  window (`src/Modules/FilesManager`; the contract is `docs/file-browser.md` in
  ShowTrak-Protocol). What is sent and fetched goes through `FileTransferManager`. In the
  desktop app only.
- **Power:** battery charge, mains or battery power, and sleep/wake.
- **Temperatures:** CPU/GPU/system sensors where the platform exposes them
  (Windows via LibreHardwareMonitor/OpenHardwareMonitor or ACPI thermal zones,
  Linux via sysfs, NVIDIA GPUs via `nvidia-smi`), and macOS thermal pressure.

Anything a platform cannot report is shown as "not available on <OS>" rather
than treated as a fault.

A client reads **degraded** when any of the following holds:

- a monitored item breaks one of its conditions: a USB device, display, audio
  endpoint, network interface or application. Monitored applications can also be
  required to stay responding and to hold the foreground.
- a monitored service is not in the state it should be in (running, or stopped).
  One that is starting or stopping has a minute to get there, and one that cannot
  be read is not judged.
- a threshold is breached:
  - CPU or memory usage stays at or above its threshold for the sustain time
    (default 90% for 60 s);
  - the hottest sensor reaches the temperature threshold (default 85 °C), or
    macOS reports thermal throttling;
  - the battery falls to the low-battery threshold (default 20%) while
    discharging.

Every threshold is set server-wide in Preferences → Monitoring. CPU, memory and
temperature can also be overridden per client in the client editor, where "Off"
turns that check off for one machine.

### Supported Client Versions

This Server supports the newest minor version of ShowTrak Client and the two
before it. An older client shows as **Outdated**, in amber: nothing it reports is
used and nothing is sent to it, except an update. The rule, and the part of the
protocol that must never change for it, are in `docs/client-support.md` in
ShowTrak-Protocol.

- The oldest supported version is in `update-requirements.json`, which is
  published with every release, and in `src/common/client-support.ts`. A test
  checks that they agree
- Do not write code for a client older than that. A feature that needs a newer
  one than the minimum is still gated on what the client reports or on its
  version (`src/common/client-version.ts`)
- SDK apps and Companion modules are not covered: those keep working, whatever
  their age. So do show files and databases from older Servers

### Updating the Server

A check downloads nothing. It shows the new version, its changelog and what the
update needs, one row with a checkbox each (`src/main/update-criteria.ts`), and
waits for **Update**. The one row there is so far comes from the release's
`update-requirements.json`: no connected client may be older than the new Server
supports. Offline ones are named and do not hold it back. With "Automatic Update
Checks" on, the operator is told of an update, and nothing more.

In a development run the check is simulated, with the real clients.

### Monitoring Targets

- Monitor methods for non-ShowTrak devices:
  - Network: ICMP ping, TCP port, HTTP, HTTPS, HTTP JSON, DNS, MQTT topic
  - Show control: QLab 4/5, ETC Eos, grandMA2/MA3, Avolites Titan, ChamSys
    MagicQ, Bitfocus Companion, Art-Net timecode
  - Video and media: Resolume, Millumin, Watchout, disguise, PIXERA, 7thSense Delta,
    BrightSign, NDI sources, Blackmagic ATEM, HyperDeck and Videohub, OBS
    Studio, OptiTrack Motive
  - Sound: Shure and Sennheiser wireless (battery, RF, transmitter presence),
    Behringer X32 / Midas M32, Yamaha CL/QL/RIVAGE PM/DM7, Q-SYS Cores
  - Lighting and audio networks: sACN universes (and priority), Art-Net
    universes and node health, Dante devices
  - Power and projection: NUT and SNMP UPS, PJLink, SNMP projectors
- Monitoring target CRUD and live status updates
- Check actions: methods that can control their device (PJLink projector power,
  shutter, input) expose buttons in the monitor view, starred favourites in the
  right-click menu, and `/API/Monitor/<slug>/<method>/<action>` over OSC and HTTP.
  Over OSC, an action's values follow as OSC arguments in order (e.g.
  `/API/Monitor/qsys/qsys-core/snapshot.load "Show" 3 2.5`); the older
  `/<action>/<value>` path form still fills the first value

### History

- Status timelines for clients, monitoring checks, dummy clients and every
  monitored item, shown as the last hour in the view modal
- Nothing is kept for more than 12 hours: status timelines, FreeKiosk metric
  history, alert history, finished script executions, finished FOG tasks and the
  in-app alerts tray all age out, including entries for clients that have gone
  offline
- A steady signal is stored as about one reading every 15 seconds rather than
  one per heartbeat; any change of state is recorded the moment it happens

### Alerts and Actions

Alert rules are scoped to the workspace, groups, tags or individual clients,
and fire on any of their selected triggers:

- **Status:** online, offline, degraded, recovered (after an announced degraded
  alert), restarted, client version changed, going to sleep, woke from sleep
- **Resources & power:** CPU usage high, memory usage high, temperature high,
  disk space low (a monitored volume), battery low, running on battery, mains
  power restored
- **Applications:** started/stopped (any, monitored, unmonitored), not responding
  (any, monitored), responding again, monitored application running more than
  once, foreground application changed, monitored application lost the foreground
- **Services:** monitored service fault, monitored service recovered
- **Displays:** connected/disconnected (any, monitored), configuration changed
- **Network:** interface up, interface down (any, monitored), address changed,
  router changed
- **USB:** connected/disconnected (any, monitored, unmonitored), moved to another
  port, firmware changed, device error
- **Audio:** connected/disconnected (any, monitored, unmonitored), default device
  changed, muted, format changed, level out of range
- **Scripts & kiosks:** script execution failure, FreeKiosk metric alarm

An alert for a degraded client says what is wrong and with which monitored item
("FOH degraded (Low Disk Space: Media)"). The HTTP request carries the same as
`Context.Reasons`, a list.

Restarts of the server are quiet: a fault already present when the server starts is held for
a settle period (3 minutes) and announced once only if it is still present.
Threshold alarms and hung applications follow the same rule.

Action transports:

- In-app alert and toast
- Built-in alert sound or custom uploaded audio
- OSC message (path templated with the trigger, entity, severity and IP)
- HTTP(S) request
- Discord, Slack and Microsoft Teams webhooks
- Telegram bot

Alert history is stored in the show database (12 hours, capped at 10,000 rows),
and a live `AlertTriggered` event is broadcast.

### Scripts and Automation

- Script library management (upload/update/delete)
- Targeted or bulk execution dispatch
- Queue tracking for execution status and visibility
- A script can say that it restarts or shuts down the computer (Effect on the Computer in
  the Script Manager, `PowerAction` in Script.json). A client that goes offline while it
  runs, or within 2 minutes after it, then reads "Restarting" or "Shut Down" and raises no
  offline alert. One that is not back from a restart within 5 minutes does
  (`src/Modules/ClientManager/expected-offline.ts`). Only this server reads the setting, so
  it works with every supported client, and it is remembered only while the server runs.
- Optional Web UI remote execution gate via settings

### Web UI (Browser Access)

- Hosted directly by ShowTrak Server at `/`
- Socket namespace dedicated to browser clients
- Optional passcode protection
- Session token auth (in-memory)
- Mobile-friendly dashboard view for clients/monitors
- Optional remote run actions (scripts/WOL), disabled by default

### Show File Workflow

- `New`, `Open`, `Save`, `Save As` lifecycle for show state
- `.ShowTrak` file acts as a complete SQLite snapshot
- Autosave support to currently open show file
- Missing file recovery checks at startup

### Platform and Packaging

- Electron Forge based development and packaging
- Makers configured for:
  - Windows (Squirrel)
  - macOS (ZIP)
  - Linux (ZIP, DEB, RPM)
- Optional macOS signing and notarization through environment variables

## Tech Stack

[![Electron][Electronjs.org]][Electron-url] [![Bootstrap][Bootstrap.com]][Bootstrap-url] [![JQuery][JQuery.com]][JQuery-url]

Additional runtime components include Socket.IO, Express, SQLite, node-osc, wakeonlan, and electron-updater.

## Requirements

- Node.js 24+ (CI uses Node 24)
- npm
- macOS, Windows, or Linux

## Local Development

```bash
npm ci
npm run start
```

`npm run start` builds once, then rebuilds only what each edit touches.
Renderer, markup and CSS edits reload the window in place, so connected
clients and the open show survive them; main-process edits restart the app.
Add `-- --no-app` to build and watch without launching Electron.

### Markup and Styles

The desktop page and its stylesheet are generated from smaller sources, and
committed so the tests and the Web UI build can read them. Edit the sources,
not the generated files:

- `src/UI/index.html` is assembled by `npm run build:html`
  (`scripts/build-html.js`) from `src/UI/html/`: the skeleton `index.html` and
  a partial per bar, tray and modal, with one per pane of the Client Info
  modal under `modals/client-info/`. A partial is included by a line of its
  own, `<!-- @include modals/about.html -->`, with the path relative to
  `src/UI/html/`, and is written from column 0: the build indents it to the
  marker. Prettier formats each partial to the width it has in the assembled
  page (`src/UI/html/.prettierrc.cjs`), so the page comes out formatted.
- `src/UI/css/main.css` is the parts under `src/UI/css/parts/` concatenated in
  file-name order (`npm run build:css`). That order is the cascade, so a part's
  name decides where its rules land. Every name starts with two digits and a
  dash (`05-2-monitor-history.css`): ShowTrak Timers' `sync-server-css.js`
  copies the parts by those names.

`npm run build` and `npm run start` regenerate both, and a test fails when the
committed page and its partials disagree.

Rounded corners are drawn as squircles, and the build does it: write plain
`border-radius` in the sources, with the radius a round corner would need.
The copy into `dist/` (`shared/scripts/lib/squircle-css.js`)
adds `corner-shape: squircle` and makes the radius larger by `--squircle-scale`,
so corners look as round as before and nested ones still fit. Circles, pills and
radii up to 3px stay as they are. A shape that must stay round, such as a thin
bar, says `corner-shape: round` in the same rule.
The Web UI gets the same.

### Useful Scripts

```bash
# Run app in development
npm run start

# Build distributables for current platform
npm run make

# Build the native ping program for this machine (needs Rust)
npm run build:native

# Run test suite (builds first, then runs the test files side by side, each
# against an empty sandboxed app-data directory, never your real show data)
npm run test

# Run one test file (it prints as it runs), or the tests with a name
npm test -- test/db.test.js
npm test -- --test-name-pattern="Art-Net"

# Run one test file at a time
npm test -- --test-concurrency=1

# Run tests with coverage report
npm run test:coverage

# Lint
npm run lint

# Auto-fix lint issues
npm run lint:fix

# Format repository
npm run format

# Check formatting only
npm run format:check
```

### How the Tests Run

`npm test` hands the suite to `shared/scripts/run-isolated-tests.js` (ShowTrak
Timers uses the same runner). It starts one process per test file, as many at a
time as the machine has cores, each with an empty home and an empty temp folder
of its own (both are deleted when the file has ended, so nothing a test leaves
in `os.tmpdir()` stays on the machine), and adds up the totals from what every
file reported in full. What that asks of a test file:

- **It does not depend on another file.** Files run at the same moment and in
  no fixed order. Listen on port 0 rather than a fixed port. Files that must use
  the same fixed port are listed together under `apart` in
  `scripts/run-isolated-tests.js` and then never run at the same moment as each
  other; `alone` there is for a file that cannot share the machine at all.
- **It ends by itself.** The process of a test file ends when everything it
  started is closed. A file whose process is still there 30 seconds after its
  last test is stopped and fails the run, which says what was left open (a
  timer, a socket, a child process). Close what a test opens in `t.after()`, so
  that it also happens when the test fails. One case is Windows only: a file
  watcher (`fs.watch`) whose folder has been deleted reports that folder
  without end and keeps the process busy for good, `unref()` or not. A test
  that deletes a folder closes the watcher on it first, or loads the module
  without its watcher, as the ScriptManager tests do.
- **It reports all of its results.** A file that ends before that (a
  `process.exit()` in a test or in the code under test, a crash) fails the run
  by name, however many of its tests had passed.

The slowest files are listed under `first` in `scripts/run-isolated-tests.js`
so that they start first. A slow file missing from that list costs seconds,
nothing else.

For a session in a debugger the limits can be changed or switched off (0) with
`SHOWTRAK_TEST_LINGER_MS`, `SHOWTRAK_TEST_FILE_DEADLINE_MS` and
`SHOWTRAK_TEST_DEADLINE_MS`, each in milliseconds.

## TypeScript

All of `src/` is TypeScript; only the tests, their support code and the build
scripts are JavaScript. `npm run typecheck` checks six programs, each with only
the types its code can use at run time:

| Program                        | Covers                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `tsconfig.json`                | The main process and its modules (`src/` but the renderer and Web UI)            |
| `tsconfig.renderer.json`       | The renderer shared by the desktop and the Web UI (`src/UI/js/app`): DOM, jQuery |
| `tsconfig.common.json`         | `src/common`, compiled into both of the above: the ES library only               |
| `tsconfig.preloader.json`      | The splash window's page script: the DOM only                                    |
| `tsconfig.service-worker.json` | The Web UI's offline-splash service worker: the WebWorker library only           |
| `tsconfig.tooling.json`        | `forge.config.ts` and `eslint.config.ts`                                         |

`tsconfig.renderer.test.json` compiles the renderer again, as CommonJS modules in
`dist-test/`, for the tests to load; `npm test` builds it.

Logic that both processes need (parsing an IP or MAC address, matching a scope,
comparing client versions, formatting a size) lives once in `src/common` and is
imported by each side, rather than copied into the renderer. It may import only
its own modules and `@showtrak/protocol/common`, and uses neither Node nor the
DOM.

ESLint lints these programs with type information. Explicit `any` is an error,
and the `no-unsafe-*` rules reject any value typed `any` that is used unchecked
(an untyped `require()`, a `JSON.parse` result, a loosely typed library
callback): type it as `unknown` and narrow it (the type guards in
`@showtrak/protocol/common`).

Every type that crosses a process or network boundary comes from
`@showtrak/protocol`, the `shared/` submodule: the client wire, `/sdk`, the Web
UI socket, the preload bridges and IPC, renderer pushes, and what show files
record. Import them type-only (`import type { ClientView } from
'@showtrak/protocol'`). Where the server holds more than it sends, extend the
protocol's type rather than copying it (`OSCRouteEntry extends OSCRoute`), and
check runtime lists against the protocol's unions with
`AssertTrue<ChannelListCheck<...>>`, as `sdk-namespace.ts` does for its push
allowlists. Types used inside one module stay local. A protocol type that is
wrong or missing is fixed in ShowTrak-Protocol, then picked up by bumping the
submodule.

`shared/` also holds the code the desktop apps used to copy between them,
compiled by `npm run build:shared` (the first step of `build`, also run on
postinstall):

| Import                             | What the Server takes from it                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `@showtrak/protocol/runtime`       | The logger, the process guards, network-error classification, checksums, durable file writes, update channels                        |
| `@showtrak/protocol/common`        | Type guards (`IsArray`, `IsObject`, `IsRecord`, `ArrayOrEmpty`) and script argument parsing; isomorphic, so `src/common` may use it  |
| `@showtrak/protocol/electron-main` | The self-updater, show file associations, window guards and zoom, first paint, dev reload, the renderer push bus                     |
| `@showtrak/protocol/ui/<module>`   | The renderer kit: toasts, the confirmation dialog, the Software Update modal, Markdown, QR codes, menus, modal header, settings tabs |

The Server's own module for each is its configuration: `src/main/app-updater.ts`
names its release repository, `src/Modules/Logger` its name, logs folder and log
console feed, `src/UI/js/app/lib/toasts.ts` its icon style. The build, dev, test
and release scripts under `scripts/` are likewise the Server's settings for
`shared/scripts/`. A fix to shared code is made in ShowTrak-Protocol, with its
spec (`spec/**/*.spec.js`, run there), and picked up by bumping the submodule;
the Server's tests cover its configuration of it.

## Networking and Runtime Notes

- Main server/socket port defaults to `3000`.
- The app hosts:
  - client script/static assets
  - Web UI static assets
  - Socket.IO namespaces for clients and browser UI
- Wake-on-LAN and remote Web UI actions are setting-gated features.

### Pings

Every ping goes through one small native program, `showtrak-ping` (`native/ping`, written in
Rust), which can have hundreds under way at once and needs no administrator rights. The
alternative is a `ping` process per check, and starting each of those holds up the main process.
`src/Modules/MonitoringMethods/_ping-helper.ts` starts it, talks to it and has the protocol.

It is never needed: what it cannot answer goes to PowerShell (Windows only) and then to the
system's own `ping`. That is also what happens from source without `npm run build:native`, and on
a Linux system whose `net.ipv4.ping_group_range` leaves this account out.
`SHOWTRAK_PING_HELPER=0` turns it off.

`npm ci`, `npm run build` and `npm test` do not need Rust. Packaging does:
`scripts/build-native.js` builds the program with cargo and puts it in the app's resources
folder. Without cargo it takes the binary from `native/ping/prebuilt/<platform>-<arch>/`, or from
the folder named by `SHOWTRAK_NATIVE_PREBUILT`, and it stops the build when there is none.

## Data and Storage

Application data root:

- Windows: `%APPDATA%/ShowTrakServer`
- macOS: `~/Library/Application Support/ShowTrakServer`
- Linux: `$XDG_DATA_HOME/ShowTrakServer` or `~/.local/share/ShowTrakServer`

Inside app data:

- `Logs/`
- `Scripts/`
- `Storage/` (runtime DB storage)
- `state.json` (current open show file pointer)

## Security Model (Desktop)

- Electron renderer isolation enabled
- Node integration disabled in renderer
- Sandboxed renderer
- Navigation/window-open guards for external URLs
- IPC bridge allowlists exposed channels (`window.API`)

## Build and Release Workflow

GitHub Actions workflows:

- `.github/workflows/build-and-draft-release.yml` starts the build and release
  pipeline the ShowTrak desktop apps share:
  `.github/workflows/electron-release.yml` in ShowTrak-Protocol, as it is on
  that repository's `main` (not the copy under `shared/`). What a build or a
  release does is changed there
- `.github/workflows/rerun-unstarted.yml` re-runs a CI or Build run, once, when
  the only jobs that did not pass never got a runner (GitHub's macOS runners
  are sometimes full)

What it does:

- Waits for a green CI run on the commit. A CI run that fails has its failed
  jobs run once more before the release is refused
- Refuses a version that is already published, or whose tag is on another
  commit. A published release is never rebuilt or changed: to replace one,
  publish a new version number
- Refuses a pre-release that is not numbered with two digits and no dot
  (`3.39.0-beta01`, up to `3.39.0-beta99`), or that does not come after the
  earlier ones of its version: on Windows the shortcuts would keep starting the
  old one. A version that began as `beta.1` keeps that spelling, up to `beta.9`
- Refuses a release whose `update-requirements.json` does not say what the
  support rule asks for (see Supported Client Versions), and says which version
  to write
- Builds on Ubuntu, macOS, and Windows. The ARM64 Linux packages (Raspberry Pi)
  are built in an Ubuntu 22.04 container, so they run on Raspberry Pi OS 12
- Runs the cross-repo end-to-end checks from ShowTrak-Protocol: a pre-release
  with the Client's pre-release line, a stable release with the stable Client
- Supports macOS variants:
  - unsigned
  - signed
  - signed + notarized
- Uploads build artifacts
- Optionally creates a draft GitHub release (or finishes the draft an earlier
  attempt left), and publishes it once every file is uploaded
- Generates `latest-mac.yml` for macOS auto-update metadata

### App Icon

A version with a pre-release part (`3.39.0-beta01`) is a beta and has its own
icon. Nothing has to be switched: the files in `src/beta/` take the place of the
ones of the same name in `src/` when the app is built and packaged
(`shared/scripts/lib/beta-art.js`). They are the app icon and the pictures on the splash screen and in the About window.

The icons are made from the square artwork with
`python3 shared/scripts/make-app-icons.py <artwork folder> <folder with the app repositories>`,
which rounds them and leaves the corners transparent.

### macOS Signing/Notarization Environment Variables

Used by packaging and CI when signing/notarization is enabled:

- `APPLE_SIGN_IDENTITY`
- `APPLE_KEYCHAIN_PATH`
- `APPLE_API_KEY_PATH`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER_ID`

## Repository Layout

- `src/main.ts` - Electron main process and lifecycle orchestration
- `src/main/` - main-process wiring: broadcast bridge, history stores, retention sweep, IPC registrars
- `src/bridge_main.ts` - preload bridge and IPC channel allowlists
- `shared/` - `@showtrak/protocol`: the wire and every other cross-boundary type, and the code and build scripts the desktop apps share (git submodule)
- `src/UI/` - desktop renderer UI (markup in `src/UI/html/`, styles in `src/UI/css/parts/`)
- `src/WebUI/` - browser-based companion UI
- `src/Modules/` - domain modules and infrastructure
- `native/ping/` - the native program that sends the pings (Rust)
- `test/` - Node test runner suite for managers, integrations, and behavior
- `forge.config.ts` - Electron Forge packaging/maker/signing configuration

## Support

- Discord: [ShowTrak Discord](https://discord.gg/DACmwsbSGW)
- Issues: [GitHub Issues](https://github.com/ShowTrak/ShowTrakServer/issues)

## License

Licensed under AGPL-3.0-only. See [LICENSE](LICENSE).

[Electronjs.org]: https://img.shields.io/badge/Electron-563D7C?style=for-the-badge&logo=electron&logoColor=white
[Electron-url]: https://www.electronjs.org/
[Bootstrap.com]: https://img.shields.io/badge/Bootstrap-563D7C?style=for-the-badge&logo=bootstrap&logoColor=white
[Bootstrap-url]: https://getbootstrap.com
[JQuery.com]: https://img.shields.io/badge/jQuery-0769AD?style=for-the-badge&logo=jquery&logoColor=white
[JQuery-url]: https://jquery.com
