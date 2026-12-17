// The Panasonic side of the PTZ camera check (see ptz-camera.ts for the
// protocol): the AW-series HTTP CGI client with its command spacing and login
// retry, the answer parsers, the status probe and the action command.
import http from 'http';
import crypto from 'crypto';
import { BuildDigestHeader, ParseDigestChallenge } from './_brightsign-shared';
import type { MonitoringActionResult } from './types';
import { CachedLookup } from './_dns-cache';
import { EmptySnapshot, type PtzConfig, type PtzSnapshot } from './_ptz-camera-shared';

// "Leave a gap of at least 130 ms between each command" (Panasonic spec).
const PANASONIC_GAP_MS = 130;
const MAX_BODY_BYTES = 16 * 1024;

const PANASONIC_REFUSALS: Record<string, string> = {
  '1': 'not supported',
  '2': 'busy',
  '3': 'out of range',
};

// #RER codes that mean the same thing in every model table of the spec. Fan
// and temperature codes (31h–36h) do not: on the HE50 / HE60, 31h–33h are
// self-test results, so those are left as bare codes.
const PANASONIC_ERRORS: Record<string, string> = {
  '03': 'Motor driver error',
  '04': 'Pan sensor error',
  '05': 'Tilt sensor error',
  '21': 'System error',
  '22': 'Pan/tilt limit exceeded',
  '23': 'FPGA configuration error',
};

/** `ER2:QSV` -> refusal code, or null for an ordinary answer. */
export function ParsePanasonicRefusal(Body: string): string | null {
  const Match = /^[eE][rR]([123])(?::|$)/.exec(Body.trim());
  return Match ? (Match[1] as string) : null;
}

export function ParsePanasonicPower(Body: string): PtzSnapshot['Power'] | undefined {
  const Match = /^p(\d)$/.exec(Body.trim());
  if (!Match) return undefined;
  if (Match[1] === '1') return 'on';
  if (Match[1] === '0') return 'standby';
  if (Match[1] === '3') return 'starting';
  return null;
}

/** `rER00` -> '00'; null when the body is not an rER answer. */
export function ParsePanasonicRer(Body: string): string | null {
  const Match = /^rER([0-9A-Fa-f]{2})$/.exec(Body.trim());
  return Match ? (Match[1] as string).toUpperCase() : null;
}

/** `OID:AW-UE150` -> 'AW-UE150' for the expected prefix. */
export function ParsePanasonicValue(Body: string, Prefix: string): string | null {
  const Trimmed = Body.trim();
  if (!Trimmed.startsWith(`${Prefix}:`)) return null;
  const Value = Trimmed.slice(Prefix.length + 1).trim();
  return Value || null;
}

export function DescribePanasonicError(Code: string): string {
  const Name = PANASONIC_ERRORS[Code];
  return Name ? `${Name} (${Code}h)` : `Error code ${Code}h`;
}

interface HttpReply {
  Status: number;
  Body: string;
  Headers: http.IncomingHttpHeaders;
}

function HttpGet(
  Address: string,
  Port: number,
  Path: string,
  BudgetMs: number,
  Authorization: string | null
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    let Settled = false;
    let Req: http.ClientRequest | null = null;
    const Wait = Math.max(1, BudgetMs | 0);
    const Finish = (Err: Error | null, Reply?: HttpReply) => {
      if (Settled) return;
      Settled = true;
      clearTimeout(Timer);
      if (Err) {
        try {
          Req?.destroy();
        } catch {
          // Already gone.
        }
        reject(Err);
      } else resolve(Reply as HttpReply);
    };
    const Timer = setTimeout(() => Finish(new Error(`No reply after ${Wait}ms`)), Wait);
    try {
      Req = http.request({
        host: Address,
        lookup: CachedLookup,
        port: Port,
        method: 'GET',
        path: Path,
        headers: {
          'User-Agent': 'ShowTrak-Monitoring/1.0',
          Connection: 'close',
          ...(Authorization ? { Authorization } : {}),
        },
      });
    } catch (Err) {
      Finish(Err instanceof Error ? Err : new Error(String(Err)));
      return;
    }
    Req.on('error', (Err) => Finish(Err));
    Req.on('response', (Res) => {
      const Chunks: Buffer[] = [];
      let Bytes = 0;
      Res.on('data', (Chunk: Buffer) => {
        Bytes += Chunk.length;
        if (Bytes <= MAX_BODY_BYTES) Chunks.push(Chunk);
      });
      Res.on('end', () =>
        Finish(null, {
          Status: Res.statusCode || 0,
          Body: Buffer.concat(Chunks).toString('latin1'),
          Headers: Res.headers,
        })
      );
      Res.on('error', (Err) => Finish(Err));
    });
    Req.end();
  });
}

const Sleep = (Ms: number) => new Promise((R) => setTimeout(R, Math.max(0, Ms)));

// One Panasonic control conversation: the 130 ms spacing, the 401 challenge /
// retry and the reachability bookkeeping, shared by the probe and the actions.
export interface PanasonicAnswer {
  /** The trimmed body of an ordinary answer. */
  Body?: string;
  /** ER1 / ER2 / ER3 refusal code. */
  Refusal?: string;
  /** Any HTTP status other than 200 / 401. */
  Status?: number;
}

export function CreatePanasonicClient(
  Address: string,
  Port: number,
  Username: string,
  Password: string,
  Deadline: number
) {
  const Remaining = () => Deadline - Date.now();
  const State = {
    Reachable: false,
    AuthFailed: false,
    LastError: '',
    FirstReplyAt: null as number | null,
  };
  let Challenge: Record<string, string> | 'basic' | null = null;
  let Nc = 0;
  // When the previous command's reply (or failure) came back. The gap is timed
  // from here, not from the send: each command opens a new connection, so a
  // slow connect would otherwise land two commands closer than 130 ms apart.
  let LastDoneAt = 0;

  const AuthHeader = (Path: string): string | null => {
    if (!Challenge || (!Username && !Password)) return null;
    if (Challenge === 'basic') {
      return `Basic ${Buffer.from(`${Username}:${Password}`, 'utf8').toString('base64')}`;
    }
    Nc++;
    return BuildDigestHeader(
      Challenge,
      'GET',
      Path,
      Username,
      Password,
      crypto.randomBytes(8).toString('hex'),
      Nc.toString(16).padStart(8, '0')
    );
  };

  // One command. Undefined when no usable answer came (transport failure,
  // budget spent, or the login was refused; see State).
  const Ask = async (Path: string): Promise<PanasonicAnswer | undefined> => {
    for (let Attempt = 0; Attempt < 2; Attempt++) {
      // Respect the spec's minimum gap between commands, including the
      // authenticated retry after a 401.
      const Gap = LastDoneAt ? PANASONIC_GAP_MS - (Date.now() - LastDoneAt) : 0;
      if (Gap > 0) {
        if (Remaining() <= Gap) return undefined;
        await Sleep(Gap);
      }
      if (Remaining() <= 0) return undefined;
      let Reply: HttpReply;
      try {
        Reply = await HttpGet(Address, Port, Path, Remaining(), AuthHeader(Path));
      } catch (Err) {
        State.LastError = Err instanceof Error ? Err.message : String(Err);
        return undefined;
      } finally {
        LastDoneAt = Date.now();
      }
      if (State.FirstReplyAt === null) State.FirstReplyAt = Date.now();
      State.Reachable = true;
      if (Reply.Status === 401) {
        const Header = String(Reply.Headers['www-authenticate'] || '');
        const Digest = ParseDigestChallenge(Header);
        // Retry once with credentials; a second 401 (or none configured) is a refusal.
        if (Attempt === 0 && (Username || Password)) {
          Challenge = Digest || 'basic';
          continue;
        }
        State.AuthFailed = true;
        return undefined;
      }
      if (Reply.Status !== 200) return { Status: Reply.Status };
      const Body = Reply.Body.trim();
      const Refusal = ParsePanasonicRefusal(Body);
      return Refusal ? { Refusal } : { Body };
    }
    return undefined;
  };

  return { Ask, State };
}

const PtzPath = (Cmd: string) => `/cgi-bin/aw_ptz?cmd=%23${Cmd}&res=1`;
const CamPath = (Cmd: string) => `/cgi-bin/aw_cam?cmd=${Cmd}&res=1`;

export async function QueryPanasonic(
  Address: string,
  Port: number,
  Username: string,
  Password: string,
  TimeoutMs: number
): Promise<PtzSnapshot> {
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  const Started = Date.now();
  const Snap = EmptySnapshot('panasonic');
  const Client = CreatePanasonicClient(Address, Port, Username, Password, Started + BudgetMs);
  let Step = 'power';

  // One query. Returns the body, or null when the camera refused it (or
  // answered with another HTTP status), or undefined when no answer came.
  const Ask = async (Name: string, Path: string): Promise<string | null | undefined> => {
    Step = Name;
    const Answer = await Client.Ask(Path);
    Snap.Reachable = Client.State.Reachable;
    Snap.AuthFailed = Client.State.AuthFailed;
    if (!Answer) return undefined;
    if (Answer.Refusal) {
      Snap.Refused.push(`${Name}: ER${Answer.Refusal} (${PANASONIC_REFUSALS[Answer.Refusal]})`);
      return null;
    }
    return Answer.Body ?? null;
  };

  const Finish = (): PtzSnapshot => {
    if (!Snap.Reachable) {
      return {
        ...Snap,
        Error: Client.State.LastError || `No reply from the camera after ${BudgetMs}ms`,
      };
    }
    return { ...Snap, LatencyMs: (Client.State.FirstReplyAt ?? Date.now()) - Started };
  };

  const PowerBody = await Ask('power', PtzPath('O'));
  if (PowerBody === undefined) {
    if (Snap.Reachable && !Snap.AuthFailed) Snap.Incomplete = Step;
    return Finish();
  }
  const Power = PowerBody === null ? undefined : ParsePanasonicPower(PowerBody);
  if (Power === undefined) return Finish(); // Answered, but not with a power state.
  Snap.IsCamera = true;
  Snap.Power = Power;

  const Steps: Array<[string, string, (Body: string) => void]> = [
    ['model', CamPath('QID'), (B) => (Snap.Model = ParsePanasonicValue(B, 'OID'))],
    ['software version', CamPath('QSV'), (B) => (Snap.Firmware = ParsePanasonicValue(B, 'OSV'))],
    [
      'error information',
      PtzPath('RER'),
      (B) => {
        const Code = ParsePanasonicRer(B);
        if (Code && Code !== '00') {
          Snap.ErrorCode = Code;
          Snap.Faults.push(DescribePanasonicError(Code));
        }
      },
    ],
    [
      'camera error',
      CamPath('QER'),
      (B) => {
        const Value = ParsePanasonicValue(B, 'OER');
        const N = Value == null ? NaN : parseInt(Value, 16);
        if (N === 1) Snap.Faults.push('Fan error');
        else if (Number.isFinite(N) && N > 1) Snap.Faults.push('Camera error');
      },
    ],
    [
      'tally',
      PtzPath('DA'),
      (B) => {
        const Match = /^dA([01])$/.exec(B);
        if (Match) Snap.Tally = Match[1] === '1';
      },
    ],
  ];
  for (const [Name, Path, Apply] of Steps) {
    const Body = await Ask(Name, Path);
    if (Body === undefined) {
      Snap.Incomplete = Snap.AuthFailed ? null : Step;
      break;
    }
    if (Body !== null) Apply(Body);
  }
  return Finish();
}

// --- Actions --------------------------------------------------------------------

const PANASONIC_ACTION_REFUSALS: Record<string, string> = {
  '1': 'The camera does not support this command',
  '2': 'The camera is busy or in standby and refused the command',
  '3': 'The camera refused the value as out of range',
};

export async function RunPanasonicAction(
  Config: PtzConfig,
  Cmd: string,
  Expected: RegExp,
  Detail: string
): Promise<MonitoringActionResult> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Client = CreatePanasonicClient(
    Config.Address,
    Config.Port,
    Config.Username,
    Config.Password,
    Date.now() + BudgetMs
  );
  const Answer = await Client.Ask(PtzPath(Cmd));
  if (!Answer) {
    if (Client.State.AuthFailed) {
      return {
        Success: false,
        Error: 'The camera requires a username and password, or refused them',
      };
    }
    return {
      Success: false,
      Error: Client.State.LastError || `No reply from the camera after ${BudgetMs}ms`,
    };
  }
  if (Answer.Refusal) {
    return { Success: false, Error: PANASONIC_ACTION_REFUSALS[Answer.Refusal] as string };
  }
  if (Answer.Status) {
    return { Success: false, Error: `The camera answered HTTP ${Answer.Status}` };
  }
  if (!Expected.test(Answer.Body || '')) {
    return {
      Success: false,
      Error: `Unexpected answer from the camera: ${String(Answer.Body || '(empty)').slice(0, 40)}`,
    };
  }
  return { Success: true, Detail };
}
