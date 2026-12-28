// The ShowOpened push, on top of the shared protocol's window.API: only this
// server's own window and Web UI receive it.
export interface ShowOpenedAPI {
  /** Another show was opened: nothing kept from the last one may be used on it. */
  OnShowOpened(Callback: (ShowID: number) => void): () => void;
}
