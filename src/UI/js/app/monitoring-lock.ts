// In Show mode the view modal only shows what is monitored: the switches for it
// (displays, USB devices, applications, volumes, network, audio, system checks and
// FreeKiosk readings) and their conditions are greyed out. The server refuses the
// Web UI these changes in Show mode; on the desktop a stray click made them.
//
// The tabs redraw their cards on every report, so the lock is put on whatever is
// drawn rather than into each tab's markup.
import { AppMode } from './state';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
const CONTROLS = [
  'button.SHOWTRAK_TOGGLE_CRITICAL_USB',
  '.SHOWTRAK_AUDIO_CONDITIONS input',
  '.SHOWTRAK_AUDIO_CONDITIONS select',
].join(', ');
// Marks the ones locked here, so that unlocking leaves one alone that is disabled
// for a reason of its own.
const LOCKED = 'data-mode-locked';

type Control = HTMLButtonElement | HTMLInputElement | HTMLSelectElement;

/** Bring the monitoring switches in line with the mode. */
export function ApplyMonitoringLock(): void {
  const Modal = document.getElementById(MODAL_ID);
  if (!Modal) return;
  const Locked = AppMode !== 'EDIT';
  for (const Item of Array.from(Modal.querySelectorAll<Control>(CONTROLS))) {
    if (Locked && !Item.disabled) {
      Item.disabled = true;
      Item.setAttribute(LOCKED, '');
    } else if (!Locked && Item.hasAttribute(LOCKED)) {
      Item.disabled = false;
      Item.removeAttribute(LOCKED);
    }
  }
}

export function InitMonitoringLock(): void {
  const Modal = document.getElementById(MODAL_ID);
  if (!Modal) return;
  new MutationObserver(() => {
    if (AppMode !== 'EDIT') ApplyMonitoringLock();
  }).observe(Modal, { childList: true, subtree: true });
}
