// The buttons that start and stop a client's services and applications: their
// markup, and what happens when one is pressed. Which there are and what they say
// is decided in lib/services and lib/applications, on lib/control-buttons.
import { type ControlBoard, type ControlButton, type ControlFailure } from './lib/control-buttons';
import { ConfirmationDialog } from './lib/toasts';
import { ShowReason } from './monitoring-lock';
import { HandleNonFatalError, Safe } from './utils';

export type Notifier = (Message: string, Type?: string, Duration?: number) => unknown;

// A button that cannot be pressed is not `disabled`: it could take no focus and
// not explain itself. The popover of monitoring-lock.ts reads the reason, and
// stops the press. One that failed says why in the same popover, and works.
function ButtonHtml<Action extends string>(Control: ControlButton<Action>, Key: string): string {
  const Label = Safe(Control.Label);
  let State = `title="${Label}" aria-label="${Label}"`;
  let Icon = `bi ${Control.Icon}`;
  if (Control.Blocked) {
    const Reason = Safe(Control.Blocked);
    State = `aria-disabled="true" data-blocked-reason="${Reason}" aria-label="${Label}. ${Reason}"`;
  } else if (Control.Busy) {
    State += ' aria-disabled="true" aria-busy="true"';
    Icon = 'exec-spinner';
  } else if (Control.Failed) {
    const Reason = Safe(Control.Failed);
    State = `data-failed-reason="${Reason}" aria-label="${Label}. ${Reason}"`;
    Icon = 'bi bi-exclamation-triangle-fill';
  }
  return `<button type="button" class="SHOWTRAK_CARD_CONTROL" data-key="${Safe(Key)}"
          data-control="${Control.Action}" ${State}><i class="${Icon}"></i></button>`;
}

/** The buttons of one card, or nothing when it has none. */
export function ControlsHtml<Action extends string>(
  Controls: readonly ControlButton<Action>[],
  Key: string
): string {
  return Controls.length
    ? `<div class="SHOWTRAK_CARD_CONTROLS">${Controls.map((Control) => ButtonHtml(Control, Key)).join('')}</div>`
    : '';
}

export interface ControlPress<Action extends string> {
  Board: ControlBoard<Action>;
  /** The section's element, to find the button in once it is redrawn. */
  Section: Element | undefined;
  UUID: string;
  Key: string;
  Action: Action;
  /** What is asked first, or null for what needs no question. */
  Question: { Message: string; ConfirmLabel: string } | null;
  /** Ask the server: null once it worked, else why it did not. */
  Send: () => Promise<Omit<ControlFailure<Action>, 'Action'> | null>;
  /** Fetch and draw the client again, if the window still shows it. */
  Refresh: () => Promise<void>;
  /** Settle the board and draw the cards. */
  Redraw: () => void;
  Done: string;
  /** The failure in a toast, which has to say what it is about. */
  Problem: (Reason: string) => string;
  Notify: Notifier;
}

/** Ask, do it, and say how it went: on the button itself where that can be seen. */
export async function PressControl<Action extends string>(
  Press: ControlPress<Action>
): Promise<void> {
  const { Board, UUID, Key, Action, Question } = Press;
  if (Board.Get(UUID, Key).Pending) return;
  if (Question && !(await ConfirmationDialog(Question.Message, Question))) return;
  if (!Board.Begin(UUID, Key, Action)) return;
  Press.Redraw();
  let Problem: Omit<ControlFailure<Action>, 'Action'> | null;
  try {
    Problem = await Press.Send();
  } catch (Caught) {
    HandleNonFatalError('ClientInfo:Control', Caught);
    Problem = { Reason: 'No answer from the server' };
  }
  // With what it does now, or the button for what was just done shows once more.
  await Press.Refresh().catch((Caught) => HandleNonFatalError('ClientInfo:Control', Caught));
  Board.End(UUID, Key, Problem && { ...Problem, Action });
  Press.Redraw();
  if (!Problem) return void Press.Notify(Press.Done, 'success');
  const Failed = Board.Get(UUID, Key).Failed?.Action;
  const Button = Array.from(
    Press.Section?.querySelectorAll<HTMLButtonElement>('.SHOWTRAK_CARD_CONTROL') ?? []
  ).find(
    (Item) => Item.getAttribute('data-key') === Key && Item.getAttribute('data-control') === Failed
  );
  // Nobody is looking at the button: the window shows something else by now.
  if (!Button || !ShowReason(Button)) Press.Notify(Press.Problem(Problem.Reason), 'error');
}
