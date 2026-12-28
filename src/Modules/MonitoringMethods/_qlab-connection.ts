// The persistent QLab connection for the QLab 5 monitoring method (qlab5).
//
// APPROACH: PERSISTENT CONNECTION + /updates SUBSCRIPTION.
//
// Rather than opening a throwaway TCP socket each tick, this method inspects live
// state INSIDE a workspace, so it holds ONE persistent SLIP/TCP connection per QLab
// target and subscribes to QLab's `/updates` feed. QLab's updates are change-
// NOTIFICATIONS, not state, so the connection is a hybrid: it learns *when*
// something changed, then re-queries the actual values (debounced) and caches a
// snapshot.
//
// There is no framework teardown hook for monitoring methods (see
// MonitoringTargetManager: check delete/edit only stops the target's tick timer,
// it never notifies the method). So, exactly like _millumin-shared's
// MilluminReceiver and _ndi-shared's NdiBrowser, this is a self-reaping,
// module-level singleton: Run() calls Observe() to keep a connection alive, and a
// periodic sweep closes any connection not observed within an interest TTL. When a
// check is deleted or repointed, Run() simply stops calling Observe() for the old
// key and the socket reaps itself.
//
// Importing this module has NO side effects: nothing connects until the first
// Observe().
import net from 'net';
import { CreateLogger } from '../Logger';
import { EncodeOscTcp, DecodeOscStream, type OscArg, type OscMessage } from './_osc-shared';
import { MONITORING_INTEREST_TTL_MS } from '../Config/constants';
import { CachedLookup } from './_dns-cache';
import {
  DescribeRefusal,
  IsReportedFlag,
  NormalizeCueList,
  NormalizeWorkspace,
  OVERRIDE_KEYS,
  ParseQLabReply,
  ReplyKey,
  IsWorkspaceWithID,
  WorkspaceMatches,
  type OverrideKey,
  type QLabCueRef,
  type QLabReply,
  type QLabWorkspaceInfo,
} from './_qlab-protocol';

const Logger = CreateLogger('QLab');

const CONNECT_TIMEOUT_MS = 5000; // give up an unestablished TCP connect after this
const HEARTBEAT_MS = 10000; // re-query core attributes, or look for the workspace again
const STALE_AFTER_MS = 20000; // no successful contact within this → snapshot offline
const INTEREST_TTL_MS = MONITORING_INTEREST_TTL_MS; // close a connection unobserved this long
const SWEEP_INTERVAL_MS = 30000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;
const UPDATE_DEBOUNCE_MS = 200; // coalesce bursts of update notifications
const WORKSPACE_RECHECK_MS = 1000; // ask again this soon when a list lacks the joined workspace
const ANSWER_OVERDUE_MS = STALE_AFTER_MS; // a question a joined workspace has left open this long
const MAX_STREAM_BYTES = 4_000_000; // guard against unbounded reply buffering
const COMMAND_TIMEOUT_MS = 3000; // a control message QLab has not answered by now has failed
const REFRESH_TIMEOUT_MS = 1500; // how long an action waits for the post-action re-read

// --- Snapshot ---------------------------------------------------------------

export interface QLabSnapshot {
  Connected: boolean;
  Ready: boolean; // workspace resolved + at least one successful query
  Error: string | null;
  WorkspaceFound: boolean;
  WorkspaceID: string | null;
  WorkspaceName: string | null;
  ShowMode: boolean | null; // true = show mode, false = edit mode, null = unknown
  RunningCues: QLabCueRef[];
  RunningCuesKnown: boolean; // the joined workspace has said which cues are running
  // QLab denies this connection the joined workspace, also after it was given the
  // passcode once more: there is none on the check, a wrong one, or one that may not
  // view. What the workspace said before is forgotten then.
  AccessRefused: boolean;
  // The question about the running cues has been open for ANSWER_OVERDUE_MS.
  RunningCuesOverdue: boolean;
  Overrides: Partial<Record<OverrideKey, boolean>>;
  LastContactAt: number;
  Stale: boolean;
}

function EmptySnapshot(): QLabSnapshot {
  return {
    Connected: false,
    Ready: false,
    Error: null,
    WorkspaceFound: false,
    WorkspaceID: null,
    WorkspaceName: null,
    ShowMode: null,
    RunningCues: [],
    RunningCuesKnown: false,
    AccessRefused: false,
    RunningCuesOverdue: false,
    Overrides: {},
    LastContactAt: 0,
    Stale: true,
  };
}

// What a workspace said of itself goes when a list of workspaces finds none to
// join, when another workspace is joined, and when QLab goes on denying the
// question: a workspace that does not answer (opened again with a passcode this
// check does not have) must not be shown with the mode and the running cues of the
// one before it. Not when the same workspace is joined again, over a new connection
// or after a list that lacked it: until it has answered or refused, what it said
// last still stands, and a check that was degraded must not look recovered for that
// moment.
function ForgetWorkspaceState(Conn: Connection): void {
  const Snap = Conn.Snapshot;
  Snap.ShowMode = null;
  Snap.RunningCues = [];
  Snap.RunningCuesKnown = false;
  Snap.AccessRefused = false;
  Conn.CuesAskedAt = 0;
}

// --- Connection -------------------------------------------------------------

interface ConnectionParams {
  Address: string;
  Port: number;
  Workspace: string; // wanted workspace name/filename/unique id
  Passcode: string;
}

interface Connection {
  Key: string;
  Params: ConnectionParams;
  Socket: net.Socket | null;
  Stream: Buffer;
  State: 'idle' | 'connecting' | 'ready' | 'failed';
  LastInterestAt: number;
  LastContactAt: number;
  ReconnectAttempts: number;
  WorkspaceAsks: number; // how often this socket has sent /workspaces
  WorkspaceJoined: boolean; // the wanted workspace was found over this socket
  // The last list of workspaces did not have the joined one. Only read while one is
  // joined, and every join clears it.
  WorkspaceMissed: boolean;
  // When the joined workspace was asked for its running cues and has not said them
  // since: the oldest such question, 0 when none is open.
  CuesAskedAt: number;
  // The joined workspace has been sent what Join sends, the passcode with it or in
  // the opening messages just before, since it last said which cues are running. A
  // refusal is then its answer to that: see NoteRefusal.
  AccessAsked: boolean;
  // The passcode was sent once more for a refusal since the last heartbeat.
  PasscodeRepeated: boolean;
  ReconnectTimer: NodeJS.Timeout | null;
  HeartbeatTimer: NodeJS.Timeout | null;
  UpdateTimer: NodeJS.Timeout | null;
  RecheckTimer: NodeJS.Timeout | null;
  Snapshot: QLabSnapshot;
  Waiters: ReplyWaiter[];
}

// Someone awaiting QLab's reply to a message this connection sent. Matched on
// the reply's address with any `/workspace/<id>` prefix stripped (see
// ReplyKey), first-come first-served. A consuming waiter swallows the reply
// (an action's acknowledgement carries no state worth applying), while a
// non-consuming one lets it update the snapshot too.
interface ReplyWaiter {
  Key: string;
  Consume: boolean;
  Resolve: (Reply: QLabReply | null, Error?: string) => void;
  Timer: NodeJS.Timeout;
}

// One connection per target and passcode. A passcode that is corrected on the check
// makes it another connection, so it is used at once: the one made with the old
// passcode is no longer observed and closes itself. Checks that give different
// passcodes for one workspace each get what their own passcode allows. The key does
// not hold the passcode, nor anything it could be worked out from (it is four
// digits): each one is known by a number, in the order they were first seen.
const PasscodeNumbers = new Map<string, number>();
export function BuildKey(P: ConnectionParams): string {
  if (!PasscodeNumbers.has(P.Passcode)) PasscodeNumbers.set(P.Passcode, PasscodeNumbers.size);
  const Passcode = PasscodeNumbers.get(P.Passcode);
  return `${P.Address.toLowerCase()}|${P.Port}|${NormalizeWorkspace(P.Workspace)}|${Passcode}`;
}

class QLabConnectionManagerImpl {
  private Connections = new Map<string, Connection>();
  private SweepTimer: NodeJS.Timeout | null = null;

  // Register interest in a QLab target, opening the connection if needed.
  Observe(Params: ConnectionParams): string {
    const Key = BuildKey(Params);
    let Conn = this.Connections.get(Key);
    if (!Conn) {
      Conn = {
        Key,
        Params,
        Socket: null,
        Stream: Buffer.alloc(0),
        State: 'idle',
        LastInterestAt: Date.now(),
        LastContactAt: 0,
        ReconnectAttempts: 0,
        WorkspaceAsks: 0,
        WorkspaceJoined: false,
        WorkspaceMissed: false,
        CuesAskedAt: 0,
        AccessAsked: false,
        PasscodeRepeated: false,
        ReconnectTimer: null,
        HeartbeatTimer: null,
        UpdateTimer: null,
        RecheckTimer: null,
        Snapshot: EmptySnapshot(),
        Waiters: [],
      };
      this.Connections.set(Key, Conn);
    }
    Conn.LastInterestAt = Date.now();
    this.EnsureConnected(Conn);
    this.EnsureSweep();
    return Key;
  }

  // Read the current snapshot for a target. Does not open a connection.
  Snapshot(Key: string): QLabSnapshot {
    const Conn = this.Connections.get(Key);
    if (!Conn) return EmptySnapshot();
    const Snap = Conn.Snapshot;
    // Derive freshness on read so a silently-dead socket surfaces as stale.
    const Now = Date.now();
    const Stale = !Conn.LastContactAt || Now - Conn.LastContactAt > STALE_AFTER_MS;
    const RunningCuesOverdue = this.CuesOverdue(Conn);
    return { ...Snap, Connected: Conn.State === 'ready', Stale, RunningCuesOverdue };
  }

  // The same as stale, for one question: QLab goes on answering, but not this. What
  // it said about the running cues before is then too old to be shown as the truth.
  private CuesOverdue(Conn: Connection): boolean {
    return Conn.CuesAskedAt > 0 && Date.now() - Conn.CuesAskedAt > ANSWER_OVERDUE_MS;
  }

  private EnsureConnected(Conn: Connection): void {
    if (Conn.State === 'ready' || Conn.State === 'connecting') return;
    if (Conn.ReconnectTimer) return; // a reconnect is already scheduled
    this.Connect(Conn);
  }

  private Connect(Conn: Connection): void {
    Conn.State = 'connecting';
    Conn.Stream = Buffer.alloc(0);
    Conn.WorkspaceAsks = 0;
    Conn.WorkspaceJoined = false;
    const Socket = new net.Socket();
    Conn.Socket = Socket;
    Socket.setTimeout(CONNECT_TIMEOUT_MS);

    Socket.once('connect', () => {
      Socket.setTimeout(0);
      Conn.ReconnectAttempts = 0;
      // Passcode first (if any), then resolve the workspace; subscription + initial
      // queries happen once /workspaces names it. The heartbeat asks again until then.
      if (Conn.Params.Passcode) this.Send(Conn, '/connect', [Conn.Params.Passcode]);
      this.Send(Conn, '/alwaysReply', [{ Int: 1 }]);
      this.AskForWorkspace(Conn);
      this.EnsureHeartbeat(Conn);
    });

    Socket.on('data', (Chunk: Buffer) => this.OnData(Conn, Chunk));
    Socket.once('timeout', () => this.Drop(Conn, 'Connection timed out'));
    Socket.once('error', (Err: Error) =>
      this.Drop(Conn, Err && Err.message ? Err.message : String(Err))
    );
    Socket.once('close', () => {
      if (Conn.Socket === Socket && Conn.State !== 'failed') this.Drop(Conn, 'Connection closed');
    });

    try {
      Socket.connect({
        port: Conn.Params.Port,
        host: Conn.Params.Address,
        lookup: CachedLookup,
      });
    } catch (Err) {
      this.Drop(Conn, Err && (Err as Error).message ? (Err as Error).message : String(Err));
    }
  }

  private Send(Conn: Connection, Address: string, Args: Parameters<typeof EncodeOscTcp>[1]): void {
    const Socket = Conn.Socket;
    if (!Socket || Socket.destroyed) return;
    try {
      Socket.write(EncodeOscTcp(Address, Args, 'slip'));
    } catch {
      // A failed write surfaces via the socket 'error'/'close' handlers.
    }
  }

  // Workspace-scoped address helper.
  private Ws(Conn: Connection, Suffix: string): string {
    return `/workspace/${Conn.Snapshot.WorkspaceID}${Suffix}`;
  }

  private OnData(Conn: Connection, Chunk: Buffer): void {
    Conn.Stream = Buffer.concat([Conn.Stream, Chunk]);
    if (Conn.Stream.length > MAX_STREAM_BYTES) {
      this.Drop(Conn, 'Reply stream too large');
      return;
    }
    const { Messages, Rest } = DecodeOscStream(Conn.Stream, 'slip');
    Conn.Stream = Rest;
    for (const Message of Messages) this.Dispatch(Conn, Message);
  }

  private Dispatch(Conn: Connection, Message: OscMessage): void {
    if (typeof Message.Address !== 'string') return;
    Conn.LastContactAt = Date.now();

    if (Message.Address.startsWith('/update')) {
      this.HandleUpdate(Conn, Message);
      return;
    }

    const Reply = ParseQLabReply(Message);
    if (!Reply) return;
    if (this.SettleWaiter(Conn, Reply)) return;
    if (Reply.Status === 'denied') this.NoteRefusal(Conn, Reply);
    if (Reply.Status !== 'ok') return;
    this.ApplyReply(Conn, Reply);
  }

  // QLab denies this connection the running cues of the joined workspace. From one
  // that had been answering, that is the first to be heard of it having been closed
  // and opened again between two looks at the list: it has then had neither the
  // passcode nor the requests from this connection, and is sent them again as at a
  // join. Once only, and once between two heartbeats whatever the workspace does:
  // QLab makes a client that repeats a wrong passcode wait longer each time. Denied
  // again, or denied by a workspace that has just been sent them, there is no
  // passcode on the check, a wrong one, or one that may not view: what
  // the workspace said before no longer counts, and the check says that it is not
  // being told (see EvaluateHealth in qlab5). Only a reply that names another
  // workspace is left out: whether QLab names one at all is not something to depend
  // on.
  private NoteRefusal(Conn: Connection, Reply: QLabReply): void {
    if (!Reply.Address.endsWith('/runningOrPausedCues') || !Conn.Snapshot.WorkspaceID) return;
    const ID = Conn.Snapshot.WorkspaceID.toLowerCase();
    const Named = /^\/workspace\/([^/]+)\//.exec(Reply.Address);
    if (Named && Named[1]!.toLowerCase() !== ID) return;
    if (Reply.WorkspaceID && Reply.WorkspaceID.toLowerCase() !== ID) return;
    if (!Conn.AccessAsked && !Conn.PasscodeRepeated) {
      Conn.PasscodeRepeated = true;
      return this.Join(Conn, true);
    }
    ForgetWorkspaceState(Conn);
    Conn.Snapshot.AccessRefused = true;
  }

  // Hand a reply to the first waiter expecting its address. Returns true when
  // that waiter consumed it, so it is not also applied to the snapshot.
  private SettleWaiter(Conn: Connection, Reply: QLabReply): boolean {
    const Key = ReplyKey(Reply.Address);
    const Index = Conn.Waiters.findIndex((Waiter) => Waiter.Key === Key);
    if (Index === -1) return false;
    const [Waiter] = Conn.Waiters.splice(Index, 1);
    clearTimeout(Waiter!.Timer);
    Waiter!.Resolve(Reply);
    return Waiter!.Consume;
  }

  // Send one message and wait for QLab's reply to it (every message is
  // answered, since the connection opened with /alwaysReply 1). Resolves with
  // the reply, or null and a reason when none arrives.
  private Request(
    Conn: Connection,
    Address: string,
    Args: OscArg[],
    Consume: boolean,
    TimeoutMs: number
  ): Promise<{ Reply: QLabReply | null; Error?: string }> {
    return new Promise((resolve) => {
      const Waiter: ReplyWaiter = {
        Key: ReplyKey(Address),
        Consume,
        Resolve: (Reply, Error) => resolve({ Reply, Error }),
        Timer: setTimeout(() => {
          const Index = Conn.Waiters.indexOf(Waiter);
          if (Index !== -1) Conn.Waiters.splice(Index, 1);
          resolve({ Reply: null, Error: `No reply from QLab after ${TimeoutMs}ms` });
        }, TimeoutMs),
      };
      if (typeof Waiter.Timer.unref === 'function') Waiter.Timer.unref();
      Conn.Waiters.push(Waiter);
      this.Send(Conn, Address, Args);
    });
  }

  private FailWaiters(Conn: Connection, Reason: string): void {
    const Waiters = Conn.Waiters.splice(0);
    for (const Waiter of Waiters) {
      clearTimeout(Waiter.Timer);
      Waiter.Resolve(null, Reason);
    }
  }

  /**
   * Send a control message over the target's persistent connection and wait
   * for QLab to acknowledge it. `Scope: 'workspace'` prefixes the address with
   * the resolved workspace, so the command lands on the workspace this check
   * watches rather than on every open one.
   *
   * There is deliberately no connect-on-demand: a target nobody is observing
   * has no workspace resolved to address, and the check's own tick opens the
   * connection well before an operator can press anything.
   */
  async Command(
    Params: ConnectionParams,
    Address: string,
    Args: OscArg[],
    Scope: 'workspace' | 'application'
  ): Promise<{ Success: boolean; Error?: string }> {
    const Key = this.Observe(Params);
    const Conn = this.Connections.get(Key)!;
    if (Conn.State !== 'ready') {
      return { Success: false, Error: Conn.Snapshot.Error || 'Not connected to QLab yet' };
    }
    if (Scope === 'workspace' && !Conn.Snapshot.WorkspaceID) {
      return {
        Success: false,
        Error: Conn.Params.Workspace ? 'Workspace not open in QLab' : 'No workspaces open in QLab',
      };
    }
    const Full = Scope === 'workspace' ? this.Ws(Conn, Address) : Address;
    const { Reply, Error } = await this.Request(Conn, Full, Args, true, COMMAND_TIMEOUT_MS);
    if (!Reply) return { Success: false, Error: Error || 'No reply from QLab' };
    if (Reply.Status !== 'ok') return { Success: false, Error: DescribeRefusal(Reply.Status) };
    return { Success: true };
  }

  /**
   * Re-read the tracked attributes now and wait for them to land, so the
   * re-probe an action triggers reports the state it produced rather than the
   * one it replaced. Best effort: a slow reply only means the tile catches up
   * on the next heartbeat.
   */
  async Refresh(Params: ConnectionParams): Promise<void> {
    const Conn = this.Connections.get(BuildKey(Params));
    if (!Conn || Conn.State !== 'ready' || !Conn.Snapshot.WorkspaceID) return;
    this.QueryCore(Conn);
    // Replies arrive in the order the queries went out, so the last one
    // landing means the whole batch has been applied.
    const Last = OVERRIDE_KEYS[OVERRIDE_KEYS.length - 1];
    await this.Request(Conn, `/overrides/${Last}`, [], false, REFRESH_TIMEOUT_MS);
  }

  private ApplyReply(Conn: Connection, Reply: QLabReply): void {
    const Snap = Conn.Snapshot;
    const Addr = Reply.Address;

    if (Addr.endsWith('/workspaces')) {
      const List = Array.isArray(Reply.Data) ? Reply.Data : [];
      if (Conn.WorkspaceJoined) {
        // Asked at every heartbeat: QLab's notice that a workspace closed may never
        // come, and this list is then the only way to learn of it. Still in it, or an
        // answer that is no list: nothing to do.
        if (!Array.isArray(Reply.Data)) return;
        if (List.some((W) => IsWorkspaceWithID(W, Snap.WorkspaceID))) {
          // In it again after a list that lacked it: it may have been closed and
          // opened in between, and has then not had the passcode or the request for
          // updates from this connection. Both are sent again, as at any join.
          if (Conn.WorkspaceMissed) this.OnWorkspaceReady(Conn);
          return;
        }
        // Not in it. One list is not taken at its word: leaving takes GO away until
        // the next heartbeat, and a check with no workspace named would move to
        // another open workspace and stay there. QLab is asked again in a moment,
        // and only a second list without it means that the workspace has closed.
        if (!Conn.WorkspaceMissed) {
          Conn.WorkspaceMissed = true;
          this.ScheduleRecheck(Conn);
          return;
        }
        this.LeaveWorkspace(Conn);
      }
      const Wanted = Conn.Params.Workspace;
      // With no workspace configured, target whichever workspace is open (the
      // first one QLab reports). Otherwise match by name/filename/unique ID.
      const Match = (
        Wanted
          ? List.find((W) => WorkspaceMatches(W, Wanted))
          : List.find(
              (W) => W && typeof W === 'object' && (W as QLabWorkspaceInfo).uniqueID != null
            )
      ) as QLabWorkspaceInfo | undefined;
      if (Match) {
        const MatchID = String(Match.uniqueID == null ? '' : Match.uniqueID);
        if (MatchID !== Snap.WorkspaceID) ForgetWorkspaceState(Conn);
        Snap.WorkspaceFound = true;
        Snap.WorkspaceID = MatchID;
        Snap.WorkspaceName = Match.displayName == null ? null : String(Match.displayName);
        Snap.Error = null;
        Conn.State = 'ready';
        this.OnWorkspaceReady(Conn);
      } else {
        Snap.WorkspaceFound = false;
        Snap.WorkspaceID = null;
        Snap.Error = Wanted ? 'Workspace not open in QLab' : 'No workspaces open in QLab';
        ForgetWorkspaceState(Conn);
        Conn.State = 'ready'; // reachable, just wrong/missing workspace
      }
      return;
    }

    // A setter's acknowledgement shares its address with the query but carries
    // no data, so only a reply that actually reports a value may change state.
    if (Addr.endsWith('/showMode')) {
      if (!IsReportedFlag(Reply.Data)) return;
      Snap.ShowMode = Reply.Data === true || Reply.Data === 1;
      Snap.Ready = true;
      return;
    }

    if (Addr.endsWith('/runningOrPausedCues')) {
      Snap.RunningCues = NormalizeCueList(Reply.Data);
      Snap.RunningCuesKnown = true;
      Snap.AccessRefused = false;
      Conn.CuesAskedAt = 0;
      Conn.AccessAsked = false;
      Snap.Ready = true;
      return;
    }

    const OverrideMatch = /\/overrides\/([A-Za-z]+)$/.exec(Addr);
    if (OverrideMatch) {
      const Key = OverrideMatch[1] as OverrideKey;
      if ((OVERRIDE_KEYS as readonly string[]).includes(Key) && IsReportedFlag(Reply.Data)) {
        Snap.Overrides[Key] = Reply.Data === true || Reply.Data === 1;
        Snap.Ready = true;
      }
      return;
    }
  }

  private HandleUpdate(Conn: Connection, Message: OscMessage): void {
    const Addr = Message.Address;

    if (/\/disconnect$/.test(Addr)) {
      this.Drop(Conn, 'QLab requested disconnect');
      return;
    }

    // Any update (cue edited/started/stopped, workspace changed) → refresh the core
    // attributes, debounced to coalesce bursts.
    this.ScheduleRefresh(Conn);
  }

  private OnWorkspaceReady(Conn: Connection): void {
    if (!Conn.Snapshot.WorkspaceID) return;
    Conn.WorkspaceJoined = true;
    Conn.WorkspaceMissed = false;
    // The opening messages only counted for the workspaces open at that moment. One
    // that was opened later has not had the passcode, and QLab may have denied
    // /alwaysReply. Sent once each time a workspace is joined, right or wrong, and a
    // join follows a list of workspaces: those are asked for at a heartbeat, once
    // after one that lacked the workspace, and when QLab sends an update while none
    // is joined. QLab delays a client that repeats a wrong passcode.
    this.Join(Conn, Conn.WorkspaceAsks > 1);
  }

  // What a workspace is sent when it is joined: the passcode and the request to be
  // answered (not when the opening messages have only just carried them), the
  // request for its updates, and the questions for everything that is tracked.
  private Join(Conn: Connection, WithPasscode: boolean): void {
    Conn.AccessAsked = true;
    if (WithPasscode) {
      if (Conn.Params.Passcode) this.Send(Conn, this.Ws(Conn, '/connect'), [Conn.Params.Passcode]);
      this.Send(Conn, '/alwaysReply', [{ Int: 1 }]);
    }
    this.Send(Conn, this.Ws(Conn, '/updates'), [{ Int: 1 }]);
    this.QueryCore(Conn);
  }

  // No longer joined: the workspace gets the passcode and the subscription again
  // when it is back, and the check says meanwhile that it is not open.
  private LeaveWorkspace(Conn: Connection): void {
    Conn.WorkspaceJoined = false;
    Conn.Snapshot.Ready = false;
  }

  private AskForWorkspace(Conn: Connection): void {
    Conn.WorkspaceAsks += 1;
    this.Send(Conn, '/workspaces', []);
  }

  // A second look at QLab's list, soon after one that did not have the joined
  // workspace in it: see ApplyReply.
  private ScheduleRecheck(Conn: Connection): void {
    if (Conn.RecheckTimer) return;
    Conn.RecheckTimer = setTimeout(() => {
      Conn.RecheckTimer = null;
      this.AskForWorkspace(Conn);
    }, WORKSPACE_RECHECK_MS);
    if (typeof Conn.RecheckTimer.unref === 'function') Conn.RecheckTimer.unref();
  }

  // Query the always-tracked attributes (mode, running cues, overrides).
  private QueryCore(Conn: Connection): void {
    if (Conn.State !== 'ready' || !Conn.Snapshot.WorkspaceID) return;
    this.Send(Conn, this.Ws(Conn, '/showMode'), []);
    this.Send(Conn, this.Ws(Conn, '/runningOrPausedCues'), []);
    if (!Conn.CuesAskedAt) Conn.CuesAskedAt = Date.now();
    // Overrides are global (application-level), not workspace-scoped.
    for (const Key of OVERRIDE_KEYS) this.Send(Conn, `/overrides/${Key}`, []);
  }

  private ScheduleRefresh(Conn: Connection): void {
    if (Conn.UpdateTimer) return;
    Conn.UpdateTimer = setTimeout(() => {
      Conn.UpdateTimer = null;
      // If we haven't resolved the workspace yet, re-resolve; else refresh core.
      if (!Conn.WorkspaceJoined) this.AskForWorkspace(Conn);
      else this.QueryCore(Conn);
    }, UPDATE_DEBOUNCE_MS);
    if (typeof Conn.UpdateTimer.unref === 'function') Conn.UpdateTimer.unref();
  }

  // Runs from connect until the connection drops. The workspaces are asked for every
  // time, joined or not: see ApplyReply.
  private EnsureHeartbeat(Conn: Connection): void {
    if (Conn.HeartbeatTimer) return;
    Conn.HeartbeatTimer = setInterval(() => {
      Conn.PasscodeRepeated = false;
      this.AskForWorkspace(Conn);
      if (Conn.WorkspaceJoined) this.QueryCore(Conn);
    }, HEARTBEAT_MS);
    if (typeof Conn.HeartbeatTimer.unref === 'function') Conn.HeartbeatTimer.unref();
  }

  private Drop(Conn: Connection, Reason: string): void {
    const WasReady = Conn.State === 'ready';
    // A question that was open goes with the connection, and the wait for its answer
    // starts again on the next one. Not when the answer was overdue already and QLab
    // went on talking after it was asked: a check that says so must not look recovered
    // because the network dropped as well. A QLab that said nothing at all any more
    // left every question open, and the next connection has only just asked.
    const WentOn = Conn.LastContactAt - Conn.CuesAskedAt > HEARTBEAT_MS / 2;
    if (!this.CuesOverdue(Conn) || !WentOn) Conn.CuesAskedAt = 0;
    Conn.State = 'failed';
    Conn.Snapshot.Connected = false;
    Conn.Snapshot.Ready = false;
    Conn.Snapshot.Error = Reason;
    this.FailWaiters(Conn, Reason);
    this.ClearTimers(Conn, /* keepReconnect */ true);
    if (Conn.Socket) {
      try {
        Conn.Socket.destroy();
      } catch {
        // ignore
      }
      Conn.Socket = null;
    }
    if (WasReady)
      Logger.warn(`QLab connection to ${Conn.Params.Address}:${Conn.Params.Port} lost: ${Reason}`);
    this.ScheduleReconnect(Conn);
  }

  private ScheduleReconnect(Conn: Connection): void {
    if (Conn.ReconnectTimer) return;
    // Only reconnect while there is still interest in this target.
    if (Date.now() - Conn.LastInterestAt > INTEREST_TTL_MS) return;
    const Delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * 2 ** Math.min(6, Conn.ReconnectAttempts)
    );
    Conn.ReconnectAttempts += 1;
    Conn.ReconnectTimer = setTimeout(() => {
      Conn.ReconnectTimer = null;
      if (Date.now() - Conn.LastInterestAt > INTEREST_TTL_MS) return;
      this.Connect(Conn);
    }, Delay);
    if (typeof Conn.ReconnectTimer.unref === 'function') Conn.ReconnectTimer.unref();
  }

  private ClearTimers(Conn: Connection, keepReconnect = false): void {
    if (Conn.HeartbeatTimer) {
      clearInterval(Conn.HeartbeatTimer);
      Conn.HeartbeatTimer = null;
    }
    if (Conn.UpdateTimer) {
      clearTimeout(Conn.UpdateTimer);
      Conn.UpdateTimer = null;
    }
    if (Conn.RecheckTimer) {
      clearTimeout(Conn.RecheckTimer);
      Conn.RecheckTimer = null;
    }
    if (!keepReconnect && Conn.ReconnectTimer) {
      clearTimeout(Conn.ReconnectTimer);
      Conn.ReconnectTimer = null;
    }
  }

  private EnsureSweep(): void {
    if (this.SweepTimer) return;
    this.SweepTimer = setInterval(() => this.Sweep(), SWEEP_INTERVAL_MS);
    if (typeof this.SweepTimer.unref === 'function') this.SweepTimer.unref();
  }

  private Sweep(): void {
    const Now = Date.now();
    for (const [Key, Conn] of this.Connections) {
      if (Now - Conn.LastInterestAt <= INTEREST_TTL_MS) continue;
      this.FailWaiters(Conn, 'Connection closed');
      this.ClearTimers(Conn);
      if (Conn.Socket) {
        try {
          Conn.Socket.destroy();
        } catch {
          // ignore
        }
      }
      this.Connections.delete(Key);
    }
  }

  // Test-only teardown so a suite can connect/disconnect deterministically.
  Stop(): void {
    if (this.SweepTimer) {
      clearInterval(this.SweepTimer);
      this.SweepTimer = null;
    }
    for (const Conn of this.Connections.values()) {
      this.FailWaiters(Conn, 'Connection closed');
      this.ClearTimers(Conn);
      if (Conn.Socket) {
        try {
          Conn.Socket.destroy();
        } catch {
          // ignore
        }
      }
    }
    this.Connections.clear();
  }
}

export const QLabConnectionManager = new QLabConnectionManagerImpl();
