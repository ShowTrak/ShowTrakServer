// The buttons that start and stop something on a client's machine, on the cards
// of its services and its applications: how they are laid out, and what is held
// between a press and what became of it. Decisions only; the markup and the
// press itself are in ../client-info-controls.

import type { ClientView } from '@showtrak/protocol';

/** One button on a card. */
export interface ControlButton<Action extends string> {
  Action: Action;
  Icon: string;
  /** Names what it is for: there is one on every card. */
  Label: string;
  /** Why it cannot be pressed, for the popover. */
  Blocked: string | null;
  /** Asked for, and not answered yet. */
  Busy: boolean;
  /** It did not work, and why, for the popover. It can be pressed again. */
  Failed: string | null;
}

export interface ControlFailure<Action extends string> {
  Action: Action;
  Reason: string;
  /** It was asked to close and is still open, so nothing was started again either. */
  StillRunning?: boolean;
}

/** What is held of one card's buttons. */
export interface ControlState<Action extends string> {
  Pending: Action | null;
  Failed: ControlFailure<Action> | null;
}

/** How each action reads. */
export interface ControlWords {
  Icon: string;
  Verb: string;
  Doing: string;
  Done: string;
}

export const CONTROL_WORDS: Record<'start' | 'stop' | 'force-stop' | 'restart', ControlWords> = {
  start: { Icon: 'bi-play-fill', Verb: 'Start', Doing: 'Starting', Done: 'started' },
  restart: {
    Icon: 'bi-arrow-clockwise',
    Verb: 'Restart',
    Doing: 'Restarting',
    Done: 'restarted',
  },
  stop: { Icon: 'bi-stop-fill', Verb: 'Stop', Doing: 'Stopping', Done: 'stopped' },
  'force-stop': {
    Icon: 'bi-x-octagon',
    Verb: 'Force Stop',
    Doing: 'Force stopping',
    Done: 'force stopped',
  },
};

const WAITING = 'Waiting for the client to answer.';

/**
 * The buttons for `Actions`. While one is under way (`Pending`) the others stay
 * where they are, so that none slides under a finger, and cannot be pressed: a
 * client does one thing at a time.
 */
export function LayOutControls<Action extends keyof typeof CONTROL_WORDS>(
  Actions: readonly Action[],
  State: ControlState<Action>,
  Name: string,
  BlockOf: (Action: Action) => string | null
): ControlButton<Action>[] {
  return Actions.map((Action) => {
    const Words = CONTROL_WORDS[Action];
    const Busy = State.Pending === Action;
    const Blocked = Busy ? null : State.Pending ? WAITING : BlockOf(Action);
    return {
      Action,
      Icon: Words.Icon,
      Label: `${Busy ? Words.Doing : Words.Verb} ${Name}`,
      Blocked,
      Busy,
      Failed: !Busy && !Blocked && State.Failed?.Action === Action ? State.Failed.Reason : null,
    };
  });
}

export function ControlledClientName(Client: ClientView): string {
  return Client.Nickname || Client.Hostname || Client.UUID;
}

/** What is said once the client has answered. */
export function ControlOutcome(
  Client: ClientView,
  Name: string,
  Action: keyof typeof CONTROL_WORDS,
  Err: string | null
): string {
  const Where = ControlledClientName(Client);
  if (!Err) return `${Name} ${CONTROL_WORDS[Action].Done} on ${Where}.`;
  // The reason speaks for itself: it can also be that it is still under way. Many
  // of them begin with the name already.
  return Err.startsWith(Name) ? `${Where}: ${Err}` : `${Name} on ${Where}: ${Err}`;
}

/**
 * Which button shows a failure, given what the card offers now. A restart that
 * got as far as stopping it is a start that did not work. Null when the card no
 * longer offers it: then it is not true any more.
 */
export function PlaceFailure<Action extends string>(
  Failure: ControlFailure<Action>,
  Offered: readonly Action[]
): ControlFailure<Action> | null {
  if (Offered.includes(Failure.Action)) return Failure;
  const Start = Offered.find((Action) => Action === 'start');
  return Failure.Action === 'restart' && !Failure.StillRunning && Start
    ? { ...Failure, Action: Start }
    : null;
}

export type ControlBoard<Action extends string> = ReturnType<typeof CreateControlBoard<Action>>;

/**
 * What was asked of one kind of thing (services, or applications) and what did
 * not work, by client and by the card's key. A request outlives a redraw, and
 * the window being closed and opened again; a failure goes once the window shows
 * another client.
 */
export function CreateControlBoard<Action extends string>() {
  const Pending = new Map<string, Action>();
  const Failed = new Map<string, ControlFailure<Action>>();
  const KeyOf = (UUID: string, Key: string) => `${UUID} ${Key}`;
  let Shown: string | null = null;
  return {
    /** The window shows this client. */
    Show(UUID: string): void {
      if (UUID !== Shown) Failed.clear();
      Shown = UUID;
    },
    Get(UUID: string, Key: string): ControlState<Action> {
      const At = KeyOf(UUID, Key);
      return { Pending: Pending.get(At) ?? null, Failed: Failed.get(At) ?? null };
    },
    /** A request goes out. False when one is under way already. */
    Begin(UUID: string, Key: string, Next: Action): boolean {
      const At = KeyOf(UUID, Key);
      if (Pending.has(At)) return false;
      Failed.delete(At);
      Pending.set(At, Next);
      return true;
    },
    /** It was answered. A failure for a client that is not shown is not held. */
    End(UUID: string, Key: string, Failure: ControlFailure<Action> | null): void {
      const At = KeyOf(UUID, Key);
      Pending.delete(At);
      if (Failure && UUID === Shown) Failed.set(At, Failure);
    },
    /**
     * Bring the shown client's failures in line with what its cards offer now;
     * null for one that cannot be told.
     */
    Settle(OfferedOn: (Key: string) => readonly Action[] | null): void {
      for (const [At, Failure] of Failed) {
        const Offered = OfferedOn(At.slice(KeyOf(Shown ?? '', '').length));
        if (!Offered) continue;
        const Placed = PlaceFailure(Failure, Offered);
        if (Placed) Failed.set(At, Placed);
        else Failed.delete(At);
      }
    },
    /** Changes whenever a button would. */
    Signature: () => JSON.stringify([[...Pending], [...Failed]]),
  };
}
