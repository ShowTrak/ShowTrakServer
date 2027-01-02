// What Multiview and the main window say to each other. The main window has the selection,
// and everything the right-click menu is made of; Multiview shows both, and says what was
// clicked. They are two windows of one app, so it goes straight from page to page.
import type { ContextMenuRow } from '../context-menu-options';
import type { CriticalConfirmationOptions } from './critical-confirm';

const CHANNEL = 'showtrak.multiview';

/** A question an action asks before it runs. */
export type LinkQuestion =
  { Critical: CriticalConfirmationOptions } | { Message: string; ConfirmLabel: string };

export type FromMultiview =
  /** It is there, and knows nothing yet. */
  | { Kind: 'hello' }
  | { Kind: 'toggle'; UUID: string }
  | { Kind: 'select'; UUIDs: string[] }
  /** As Escape does in the main window: clients stop identifying as well. */
  | { Kind: 'clear' }
  /** A right click: on a client, or beside them all. */
  | { Kind: 'menu'; Menu: number; UUID: string | null }
  | { Kind: 'run'; Menu: number; Row: number }
  | { Kind: 'answer'; Question: number; Yes: boolean };

export type FromMainWindow =
  | { Kind: 'selection'; UUIDs: string[] }
  | { Kind: 'menu'; Menu: number; Rows: ContextMenuRow[] }
  | { Kind: 'question'; Question: number; Ask: LinkQuestion };

export interface LinkEnd<Said> {
  Say(Message: Said): void;
}

/** One end of it. Each side only ever hears the other: there is one of both. */
function Open<Said, Heard>(Self: string, OnHeard: (Message: Heard) => void): LinkEnd<Said> {
  const Channel = new BroadcastChannel(CHANNEL);
  Channel.onmessage = ({ data }: MessageEvent<{ From: string; Message: Heard }>) => {
    if (data.From !== Self) OnHeard(data.Message);
  };
  return { Say: (Message) => Channel.postMessage({ From: Self, Message }) };
}

export const LinkToMultiview = (OnHeard: (Message: FromMultiview) => void) =>
  Open<FromMainWindow, FromMultiview>('main', OnHeard);

export const LinkToMainWindow = (OnHeard: (Message: FromMainWindow) => void) =>
  Open<FromMultiview, FromMainWindow>('multiview', OnHeard);
