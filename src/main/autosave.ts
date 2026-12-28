// Autosave scheduler (main process). Extracted verbatim from main.ts.
//
// Periodically snapshots the open ShowTrak file back to its path. The timer is
// rescheduled whenever the relevant settings change (main.ts wires the
// `AutosaveSettingsChanged` broadcast to `scheduleAutosave`). A tick is a no-op
// when autosave is disabled or no file is currently open. `stopAutosave` is
// called from the shutdown cleanup path.
import { CreateLogger } from '../Modules/Logger';
import { Manager as SettingsManager } from '../Modules/SettingsManager';
import { Manager as BackupManager } from '../Modules/BackupManager';
import { Manager as BroadcastManager } from '../Modules/Broadcast';

const Logger = CreateLogger('Main');

let AutosaveTimer: ReturnType<typeof setInterval> | null = null;

// The operator relies on autosave, so a failure is raised as a ShowTrak alert:
// once, not at every retry, and again only after a save has worked in between
// (by whatever way) or another show was opened.
let FailureAlerted = false;
BroadcastManager.on('ShowFileChanged', () => {
  FailureAlerted = false;
});

function AlertFailure(Err: unknown): void {
  if (FailureAlerted) return;
  FailureAlerted = true;
  const Reason = Err instanceof Error ? Err.message : String(Err);
  BroadcastManager.emit('CreateShowTrakAlert', {
    Title: 'Autosave Failed',
    Message: `Changes to the show are not being saved: ${Reason}`,
    Severity: 'error',
    TriggerType: null,
    UUID: null,
  });
}

async function RunAutosaveTick(): Promise<void> {
  try {
    const Enabled = await SettingsManager.GetValue('SYSTEM_AUTOSAVE_ENABLED');
    if (!Enabled) return;
    const CurrentPath = BackupManager.GetCurrentFilePath();
    if (!CurrentPath) return;
    // Nothing changed since the last save: the file on disk is already current.
    // Saving is a full VACUUM INTO + rename of the whole database, which every
    // tick of an idle show used to repeat (and which, on Windows, antivirus and
    // sync clients then rescan). Shutdown applies the same rule.
    if (!(await BackupManager.HasUnsavedChanges())) return;
    const [Err] = await BackupManager.Save(CurrentPath);
    if (Err) {
      Logger.error('Autosave failed:', Err);
      AlertFailure(Err);
      return;
    }
    Logger.log('Autosave completed to:', CurrentPath);
  } catch (Err) {
    Logger.error('Autosave tick error:', Err);
    AlertFailure(Err);
  }
}

async function scheduleAutosave(): Promise<void> {
  if (AutosaveTimer) {
    clearInterval(AutosaveTimer);
    AutosaveTimer = null;
  }
  const Enabled = await SettingsManager.GetValue('SYSTEM_AUTOSAVE_ENABLED');
  if (!Enabled) return;
  let Minutes = await SettingsManager.GetValue('SYSTEM_AUTOSAVE_INTERVAL_MINUTES');
  Minutes = Number(Minutes);
  if (!Number.isFinite(Minutes) || Minutes < 1) Minutes = 1;
  // A delay past 2^31 ms runs the timer every millisecond, so cap a stored
  // value from before the setting had limits.
  Minutes = Math.min(Minutes, 1440);
  AutosaveTimer = setInterval(RunAutosaveTick, Minutes * 60 * 1000);
  Logger.log(`Autosave scheduled every ${Minutes} minute(s)`);
}

// Best-effort timer teardown for the shutdown cleanup path.
function stopAutosave(): void {
  if (AutosaveTimer) {
    clearInterval(AutosaveTimer);
    AutosaveTimer = null;
  }
}

export { scheduleAutosave, stopAutosave };
