// Additions to window.API that the shared protocol does not declare: used only
// between this server's main process and its own pages.
import type { ResultTuple, Unsubscribe } from '@showtrak/protocol';

declare module '@showtrak/protocol/preload' {
  interface ShowTrakAPI {
    /** The show file was not found at start: clear the working data and go on without it. */
    StartEmptyShow(): Promise<ResultTuple<unknown>>;
    /** The open show file's name when it is read-only, else null. */
    GetReadOnlyShowFile(): Promise<string | null>;
    OnShowFileReadOnly(callback: (FileName: string | null) => void): Unsubscribe;
  }
}
