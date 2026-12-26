// Opening the user guide in the browser, from the help buttons and the gear menu.
import { HelpUrl } from './lib/help-links';
import { Notify } from './lib/toasts';

/** Open a page of the user guide (one from lib/help-links). */
export async function OpenHelp(Page: string): Promise<void> {
  try {
    await window.API.OpenExternalUrl(HelpUrl(Page));
  } catch {
    void Notify('The user guide could not be opened. It is at showtrak.co.uk/docs.', 'error');
  }
}
