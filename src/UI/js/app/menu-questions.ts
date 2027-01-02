// Where a context-menu action asks whether to go ahead: in the window its menu was opened
// in. That is the main window, unless the action is run for Multiview (multiview-host.ts).
import type { CriticalConfirmationOptions } from './lib/critical-confirm';
import { ConfirmationDialog, CriticalConfirmationDialog } from './selection-init';

export interface MenuQuestions {
  Confirm(Message: string, Options: { ConfirmLabel: string }): Promise<boolean>;
  ConfirmCritical(Options: CriticalConfirmationOptions): Promise<boolean>;
}

export const OWN_QUESTIONS: MenuQuestions = {
  Confirm: (Message, Options) => ConfirmationDialog(Message, Options),
  ConfirmCritical: CriticalConfirmationDialog,
};
