// Native message boxes that never hold the server up. dialog.showErrorBox and the
// Sync calls stop the whole main process (every client, monitor and alert) until
// somebody presses OK, so nothing uses them.
import { dialog } from 'electron';
import type { MessageBoxOptions } from 'electron';
import { getMainWindow } from './app-window';

// The answer is the button's index. Parented to the main window once that is on
// screen; during start-up it is still hidden, and a sheet on a hidden window
// would never be seen.
export async function ShowMessageBox(Options: MessageBoxOptions): Promise<number> {
  const Window = getMainWindow();
  const { response } =
    Window && !Window.isDestroyed() && Window.isVisible()
      ? await dialog.showMessageBox(Window, Options)
      : await dialog.showMessageBox(Options);
  return response;
}

export async function ShowErrorMessage(Title: string, Message: string): Promise<void> {
  await ShowMessageBox({
    type: 'error',
    buttons: ['OK'],
    noLink: true,
    message: Title,
    detail: Message,
  });
}
