// What window.API has beside the shared protocol's ShowTrakAPI: only this server's own
// windows and Web UI have it.
import type { NewKeyAPI } from './key-change';
import type { ShowOpenedAPI } from './show-opened';

interface MainWindowAPI {
  /** Bring the main window to the front: Multiview's menu opened something in it. */
  ShowMainWindow(): Promise<[string | null, boolean | null]>;
}

export type OwnAPI = ShowOpenedAPI & NewKeyAPI & MainWindowAPI;
