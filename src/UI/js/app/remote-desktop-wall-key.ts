// A client in Multiview whose encryption key is not the one on record: its tile says so,
// over the picture it cannot have, with the button that accepts the new key. From there
// until the client is back the tile waits for it, and then goes on as it was.
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import type { WallTile } from './lib/remote-desktop-wall-model';

/** A client is back within seconds. After this long it is shown as whatever it then is. */
const BACK_WITHIN_MS = 30_000;
const TITLE = 'Different Encryption Key';

export interface WallKeys {
  /** Its key was reset, and it is still to come back. */
  IsResetting(UUID: string): boolean;
  /** What lies over a client's tile while its key is a different one. */
  CreatePanel(UUID: string): HTMLElement;
  /** The tiles as they now are: one that is back is not waited for any more. */
  Follow(Tiles: readonly WallTile[]): void;
}

/** `Render` draws the wall again: a tile has changed by what was done here. */
export function CreateWallKeys(Render: () => void): WallKeys {
  const Resetting = new Map<string, ReturnType<typeof setTimeout>>();

  const Forget = (UUID: string): void => {
    clearTimeout(Resetting.get(UUID));
    Resetting.delete(UUID);
  };
  const Reset = async (UUID: string, Title: HTMLElement): Promise<void> => {
    if (Resetting.has(UUID)) return;
    const GiveUp = (): void => {
      Forget(UUID);
      Render();
    };
    Title.textContent = TITLE;
    Resetting.set(UUID, setTimeout(GiveUp, BACK_WITHIN_MS));
    Render();
    try {
      const [Err] = await window.API.ResetClientEncryptionKey(UUID);
      if (!Err) return;
      Title.textContent = `The key was not reset: ${Err}`;
    } catch (Err) {
      HandleNonFatalError('Multiview:ResetKey', Err);
      Title.textContent = 'The key was not reset.';
    }
    GiveUp();
  };

  return {
    IsResetting: (UUID) => Resetting.has(UUID),
    CreatePanel(UUID) {
      const Panel = document.createElement('div');
      Panel.className = 'screen-tile-key';
      Panel.innerHTML = `
        <i class="bi bi-key-fill" aria-hidden="true"></i>
        <span class="screen-tile-key-title"></span>
        <button type="button" class="btn btn-sm btn-light">Reset<span> Encryption</span> Key</button>`;
      const Title = Panel.querySelector<HTMLElement>('.screen-tile-key-title')!;
      Title.textContent = TITLE;
      Panel.querySelector('button')!.addEventListener('click', () => void Reset(UUID, Title));
      return Panel;
    },
    Follow(Tiles) {
      for (const UUID of [...Resetting.keys()]) {
        if (!Tiles.some((Tile) => Tile.UUID === UUID && Tile.Key === 'reset')) Forget(UUID);
      }
    },
  };
}
