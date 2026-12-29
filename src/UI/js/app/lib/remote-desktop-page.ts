// Remote Desktop: what the viewer asks of the page it is on - the whole screen, the
// keys the system keeps for itself, the clipboard, and what it remembers.
import type { RemoteDesktopQuality } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import { PASTE_LIMIT_CHARS } from './remote-desktop-input';
import { ParseQuality } from './remote-desktop-model';

const QUALITY_STORAGE_KEY = 'showtrak.ui.remoteDesktopQuality';

export function StoredQuality(): RemoteDesktopQuality {
  try {
    return ParseQuality(localStorage.getItem(QUALITY_STORAGE_KEY));
  } catch {
    return 'auto';
  }
}

export function StoreQuality(Quality: RemoteDesktopQuality): void {
  try {
    localStorage.setItem(QUALITY_STORAGE_KEY, Quality);
  } catch {
    /* intentional: it is chosen for now, and not remembered */
  }
}

/**
 * Escape, the Windows key and Alt+Tab go to the client too, but only while the viewer
 * has the whole screen: that is the only time a page may ask for them.
 */
export function KeepSystemKeys(Keep: boolean): void {
  const { keyboard: Keyboard } = navigator as Navigator & {
    keyboard?: { lock(): Promise<void>; unlock(): void };
  };
  if (!Keyboard) return;
  if (!Keep) {
    Keyboard.unlock();
    return;
  }
  Keyboard.lock().catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:KeyLock', Err));
}

/** Into full screen, or out of it. False when the page may not. */
export async function ToggleFullScreen(Root: HTMLElement): Promise<boolean> {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await Root.requestFullscreen();
    return true;
  } catch (Err) {
    HandleNonFatalError('RemoteDesktop:FullScreen', Err);
    return false;
  }
}

/** The clipboard's text to be typed on the client, or why there is none. */
export async function ReadPaste(): Promise<{ Text: string } | { Why: string }> {
  let Text = '';
  try {
    Text = await navigator.clipboard.readText();
  } catch (Err) {
    HandleNonFatalError('RemoteDesktop:Paste', Err);
    return { Why: 'The clipboard could not be read.' };
  }
  if (!Text) return { Why: 'There is no text on the clipboard.' };
  if (Text.length <= PASTE_LIMIT_CHARS) return { Text };
  const Limit = PASTE_LIMIT_CHARS.toLocaleString('en-GB');
  return { Why: `The clipboard has more than ${Limit} characters.` };
}
