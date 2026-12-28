// Another show was opened. Monitors, groups and tags are numbered from 1 in every
// show file, so a selection or an editor left open from the last show would act on
// whatever has the same number in this one. (A browser reloads instead: web-main.ts.)
import { ClearSelection } from './selection';
import { ForgetIconPicker } from './icon-picker';
import { ForgetScopePicker } from './scope-picker';
import { ForgetTagManagerReturn } from './tag-manager';
import { ForgetVariableManagerReturn } from './variable-manager';
import { ForgetListHistory } from './list-view';
import { CloseAllModals } from './modals';

export function LeaveOldShow(): void {
  // First, so that closing them opens nothing else in their place.
  ForgetScopePicker();
  ForgetIconPicker();
  ForgetTagManagerReturn();
  ForgetVariableManagerReturn();
  $('#SHOWTRAK_CONTEXT_MENU').hide();
  ClearSelection();
  void CloseAllModals();
  ForgetListHistory();
}

export function InitShowOpened(): void {
  window.API.OnShowOpened(() => LeaveOldShow());
}
