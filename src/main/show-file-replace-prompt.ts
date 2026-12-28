// Whether the show that is open now may be replaced: by File > Open or New, by an
// upgrade the operator accepts, or by a show file opened from the operating
// system (see ./file-associations). Unsaved changes are looked after first in
// every case (KeepUnsavedChanges).
//
// A double-click in Finder or Explorer is much easier to make by accident than
// File > Open, and it swaps out the show every client and monitor is running
// against. So:
// - Unsaved changes are never lost: with autosave on they are saved first, as
//   on quit; otherwise the operator is asked to save them (or not, or cancel).
// - A file opened while ShowTrak was already running asks before replacing the
//   open show, even with nothing to save.
// - A file that launched ShowTrak opens straight away when there is nothing to
//   save: launching with it is the operator asking for exactly that show.
import path from 'path';
import type { ShowFileRequest } from './file-associations';

interface MessageBoxOptions {
  type: 'question';
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
  message: string;
  detail: string;
}

export interface ReplacePromptDeps {
  GetCurrentFilePath(): string | null;
  HasUnsavedChanges(): Promise<boolean>;
  // Data in the working database with no show file behind it (a show from
  // before show files existed).
  HasUnsavedWorkingData(): Promise<boolean>;
  IsAutosaveEnabled(): Promise<boolean>;
  Save(FilePath: string): Promise<[unknown, unknown]>;
  // A location for a show that has never been saved; null when cancelled.
  PickSavePath(): Promise<string | null>;
  // Why the open show cannot be saved to its own file (read-only, or not found),
  // else null.
  GetSaveProblem(): string | null;
  ShowMessageBox(Options: MessageBoxOptions): Promise<number>;
  ShowError(Title: string, Message: string): Promise<void>;
  OnSaved(): void;
}

async function SaveCurrent(Deps: ReplacePromptDeps, CurrentPath: string | null): Promise<boolean> {
  const SavePath = CurrentPath || (await Deps.PickSavePath());
  if (!SavePath) return false;
  const [Err] = await Deps.Save(SavePath);
  if (Err) {
    await Deps.ShowError(
      'Failed to Save Show',
      `${String(Err)}\n\nThe open show has not been closed. Use Save As to save it to another file.`
    );
    return false;
  }
  Deps.OnSaved();
  return true;
}

// Unsaved changes in the open show, before what Before names ("opening B"):
// - 'Kept': there were none, or autosave is on and they are saved now;
// - 'Answered': the operator chose Save or Don't Save;
// - 'Cancelled': they backed out, or the save failed. The show must stay open.
export async function KeepUnsavedChanges(
  Before: string,
  Deps: ReplacePromptDeps
): Promise<'Kept' | 'Answered' | 'Cancelled'> {
  const CurrentPath = Deps.GetCurrentFilePath();
  const Unsaved = CurrentPath ? await Deps.HasUnsavedChanges() : await Deps.HasUnsavedWorkingData();
  if (!Unsaved) return 'Kept';
  const Problem = Deps.GetSaveProblem();
  if (CurrentPath && !Problem && (await Deps.IsAutosaveEnabled())) {
    return (await SaveCurrent(Deps, CurrentPath)) ? 'Kept' : 'Cancelled';
  }
  const Response = await Deps.ShowMessageBox({
    type: 'question',
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    message: Problem ? 'Save this show to another file?' : 'You have unsaved show changes.',
    detail: Problem
      ? `${Problem} Changes made since it was last saved are lost unless you save the show to another file before ${Before}.`
      : CurrentPath
        ? `Save changes to ${path.basename(CurrentPath)} before ${Before}?`
        : `Save this show before ${Before}?`,
  });
  if (Response === 1) return 'Answered';
  if (Response !== 0) return 'Cancelled';
  return (await SaveCurrent(Deps, Problem ? null : CurrentPath)) ? 'Answered' : 'Cancelled';
}

export async function ConfirmShowFileReplace(
  Request: ShowFileRequest,
  Deps: ReplacePromptDeps
): Promise<boolean> {
  const CurrentPath = Deps.GetCurrentFilePath();
  const NewName = path.basename(Request.FilePath);
  const Kept = await KeepUnsavedChanges(`opening ${NewName}`, Deps);
  // Once the operator has answered for the open show, don't ask a second time.
  if (Kept !== 'Kept') return Kept === 'Answered';

  if (!CurrentPath || Request.Source === 'Launch') return true;
  const Response = await Deps.ShowMessageBox({
    type: 'question',
    buttons: ['Open', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    message: `Open ${NewName}?`,
    detail: `This closes ${path.basename(CurrentPath)}, the show that is running now.`,
  });
  return Response === 0;
}
