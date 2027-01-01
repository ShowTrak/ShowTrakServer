// Shared ports and timing constants that were previously inlined at their
// call sites. Keep values here so a change lands everywhere at once.

// HTTP + Socket.IO server port (desktop bridge, Web UI, client agents).
export const APP_PORT = 3000;

// UDP port the inbound OSC control server listens on.
export const OSC_PORT = 3333;

// The setting that lets an OSC message or an HTTP request close this server.
export const SHUTDOWN_SETTING_KEY = 'SYSTEM_ALLOW_SHUTDOWN_OVER_OSC_HTTP';

// UDP port sACN (ANSI E1.31) streaming DMX is transmitted on. A single shared
// receiver binds here and joins the multicast group for each monitored universe.
export const SACN_PORT = 5568;

// UDP port Art-Net is transmitted on. Unlike sACN, Art-Net is broadcast/unicast
// (no multicast), so a single shared receiver binds here and simply listens.
export const ARTNET_PORT = 6454;

// Fallback timeout for a queued script execution when the script does not
// declare its own `Timeout`.
export const SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS = 15000;

// Added to a script's timeout when it is sent to run as administrator through
// a client's helper. The helper may have to be started first, which the client
// does not count against the script (it gives the helper up to 40 seconds and
// says so itself when that fails), so the server waits that much longer before
// deciding the client has gone silent.
export const SCRIPT_ELEVATED_START_ALLOWANCE_MS = 45000;

// Fallback handler timeout for an integrated event when the client's SDK does
// not declare its own `TimeoutMs`, plus the bounds a declared one is clamped to.
export const INTEGRATED_EVENT_DEFAULT_TIMEOUT_MS = 15000;
export const INTEGRATED_EVENT_MIN_TIMEOUT_MS = 1000;
export const INTEGRATED_EVENT_MAX_TIMEOUT_MS = 600000;

// Grace added to a client's own timeout before the server's watchdog fires.
// The client is the better reporter (it knows why its handler stalled), so the
// server only steps in once the client has clearly gone silent.
export const INTEGRATED_EVENT_TIMEOUT_GRACE_MS = 5000;

// Longest progress line an integrated event may push into the execution UI.
export const INTEGRATED_EVENT_MAX_FEEDBACK_LENGTH = 255;

// Debounce between a script-folder change and redeploying to adopted clients.
export const SCRIPT_DEPLOY_DEBOUNCE_MS = 450;

// How much of what a client says of a task that failed is kept and shown.
export const EXECUTION_ERROR_MAX_LENGTH = 2048;

// How much of a client's answer to a deployment is read for the scripts it names. A
// client lists every file it could not deploy, some 160 characters each on Windows,
// so a script with a few dozen files in use is far past what is kept and shown.
export const DEPLOYMENT_ANSWER_MAX_LENGTH = 256 * 1024;

// Minimum gap between automatic deploys to a client that just came online.
export const ONLINE_DEPLOY_COOLDOWN_MS = 10000;

// How long after a client connects its critical applications, USB devices and
// displays are allowed to still be missing before that counts as a fault.
//
// A machine that has just powered on connects long before it has finished
// starting up: the ShowTrak client is running (so it heartbeats and reports
// honestly) while the show software is still launching and hardware is still
// enumerating. Every one of those gaps is a real observation of a state that is
// about to fix itself, and at rig power-up they arrive from every machine at
// once. Inside this window the tile reads "Starting Up" rather than degraded
// and the alert is held; the moment it closes, whatever is still missing is a
// genuine fault and is reported as one.
export const CLIENT_STARTUP_GRACE_MS = 20000;

// How long after a script that restarts or shuts down the computer its client may go
// offline and have that taken for the script's doing (see ClientManager/expected-offline).
export const POWER_ACTION_WINDOW_MS = 2 * 60 * 1000;

// How long a client that went offline to restart may stay away before its offline alert
// is raised after all.
export const EXPECTED_RESTART_MS = 5 * 60 * 1000;

// How long the server waits for a client to apply a level change and say so. The
// client re-samples before acknowledging (~0.4s on macOS), so this is generous.
export const AUDIO_LEVEL_TIMEOUT_MS = 10000;

// The same for starting, stopping or restarting a service. The client gives up
// waiting for its system after a minute and says so, which has to get here first.
export const SERVICE_CONTROL_TIMEOUT_MS = 75000;

// And for an application, which the client gives 10 seconds to close: it answers
// within 25 seconds, also when it has to start its administrator helper first.
export const APPLICATION_CONTROL_TIMEOUT_MS = 35000;

// Window within which repeat requests to play the SAME alert sound (built-in
// tone or custom asset) collapse to a single audible playback. Overridable at
// runtime by the ALERT_SOUND_DEDUPE_WINDOW_MS setting; 0 disables the collapse.
export const ALERT_AUDIO_DEDUPE_DEFAULT_MS = 500;
export const ALERT_AUDIO_DEDUPE_MAX_MS = 10000;

// Minimum time the preloader window stays visible before the main window swaps
// in, counted from when it appeared, so it never just flickers.
export const PRELOADER_MIN_DISPLAY_MS = 800;

// The preloader only appears if the main window is not ready this long after the
// preloader itself is: a fast start goes straight to the main window.
export const PRELOADER_SHOW_DELAY_MS = 300;

// Longest the main window waits for the renderer's initial data before it is
// shown anyway (a renderer that failed to initialise must not stay hidden).
export const MAIN_WINDOW_READY_TIMEOUT_MS = 5000;

// Stagger between per-client dispatches during a bulk script deployment.
export const BULK_DISPATCH_DELAY_MS = 150;

// Interval between monitoring target check ticks.
export const MONITORING_TICK_INTERVAL_MS = 1500;

// Window over which monitors' first checks are spread when the monitor list is
// (re)built. Monitors all used to start together and, sharing the default
// interval, kept probing in one burst per interval for as long as the server
// ran. Each monitor gets a stable offset inside this window (never longer than
// its own interval), so the bursts are spread out from the start.
export const MONITORING_START_SPREAD_MS = 10000;

// Most probes that may run at once across every monitor. A probe waiting for a
// slot has not started its own timeout yet, so queueing can only delay a check,
// never fail it; a monitor's next check is timed from when its last one ended.
export const MONITORING_MAX_CONCURRENT_PROBES = 64;

// How often a healthy check's LastSuccessAt is written to the database. It is
// kept current in memory (the UI reads that) and written on the first success
// and the first after a failure, and the last one is written when a failure
// follows, so "offline since" stays exact; otherwise at most this often, and
// once more at shutdown. Writing it on every successful
// probe was one autocommit per probe (~100/s for 300 checks at 3 s).
export const MONITORING_LAST_SUCCESS_PERSIST_MS = 5 * 60 * 1000;

// Tighter cap for ping, which starts an OS process per probe (costly on
// Windows, and the process start-up runs on the main thread).
export const MONITORING_MAX_CONCURRENT_PINGS = 24;

// How long a fault that was already true the first time we looked at something
// must persist before it is announced.
//
// Alerts are transition-driven, so a device that was dead before the server
// started is not an event and is not announced as one; that is what stops a
// restart mid-show from firing for every machine still coming up. It is not
// forgotten either: anything still faulty this long after the server (or the
// entity) was first seen gets one alert, so a genuinely dead device is not
// discoverable only by looking at the screen. Long enough for a rig to finish
// powering up.
export const ALERT_BASELINE_SETTLE_MS = 3 * 60 * 1000;

// How often the settle sweep runs. Only the age above decides whether a fault
// is announced; this just bounds how late that announcement can be.
export const ALERT_BASELINE_SWEEP_INTERVAL_MS = 30 * 1000;

// How often every client's and dummy client's current status is written to its
// history, whether or not anything happened. Status samples are otherwise only
// recorded when an update arrives, and an offline client sends none, so without
// this its timeline drew one red block at the disconnect and grey after it.
// Matches the history store's steady-state cadence (one reading per 15s, four
// per one-minute block); repeats inside that window are absorbed.
export const STATUS_HISTORY_SAMPLE_INTERVAL_MS = 15 * 1000;

// Default polling interval applied to a monitoring target / dummy client / check
// method when none is configured (or the configured value is invalid).
export const DEFAULT_MONITORING_INTERVAL_MS = 30000;

// Longest polling interval a monitoring target may be given.
export const MAX_MONITORING_INTERVAL_MS = 5 * 60 * 1000;

// How long a monitoring method keeps a process-wide listener or persistent
// session alive after the last check that asked for it. Interest is only ever
// refreshed by a check's own Run(), so this MUST outlast the longest interval:
// shorter, and a slow check finds its listener reaped (and its cache empty)
// every time it runs, reading Offline forever.
export const MONITORING_INTEREST_TTL_MS = 2 * MAX_MONITORING_INTERVAL_MS;

// How long DB shutdown waits for in-flight SQLite operations to drain.
export const DB_PENDING_OPERATION_TIMEOUT_MS = 15000;

// The longest anything is remembered for: status timelines, metric history,
// alert history, finished script executions, finished FOG tasks. Twelve hours
// covers a show day plus its get-in; nothing older is ever looked at, and
// keeping it only costs memory and DB size on a server that runs for weeks.
export const HISTORY_RETENTION_MS = 12 * 60 * 60 * 1000;

// How often the retention sweep runs. Stores are also trimmed when they are
// read or written; the sweep is what reaches the ones nothing touches any more
// (a deleted client stops recording, but its readings still age out).
export const HISTORY_RETENTION_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// The audit log (status changes, edits, actions) keeps 30 days, far longer than
// the history window: it is what answers "has this happened before?" across a
// run of shows. It lives on disk in its own database in app data, never in
// memory or in the show file.
export const AUDIT_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// How often entries older than the retention window are purged.
export const AUDIT_LOG_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// Entries are written in batches: a burst (every client reconnecting after a
// network blip) lands as one transaction rather than hundreds.
export const AUDIT_LOG_FLUSH_INTERVAL_MS = 250;

// A hard ceiling on stored entries, whatever their age, so a device flapping
// many times a second cannot grow the file without bound inside the 30 days.
// An entry is around 500 bytes on disk, so this is roughly 500 MB at the most;
// it leaves room for some 33,000 entries a day before the oldest go early.
export const AUDIT_LOG_MAX_ENTRIES = 1000000;
