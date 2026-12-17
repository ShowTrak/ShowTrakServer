// The Sony side of the PTZ camera check (see ptz-camera.ts for the protocol):
// VISCA over IP framing, one UDP session per probe or action, the status probe
// and the action command.
import dgram from 'dgram';
import dns from 'dns';
import type { MonitoringActionResult } from './types';
import { EmptySnapshot, type PtzConfig, type PtzSnapshot } from './_ptz-camera-shared';

export const DEFAULT_VISCA_PORT = 52381;

// Payload types, from the VISCA over IP section of Sony's BRC-X400 / SRG-X400
// VISCA Command List: 0x0100 VISCA command, 0x0110 VISCA inquiry, 0x0111 VISCA
// reply, 0x0120 VISCA device setting command (Address Set, IF_Clear and
// CAM_VersionInq), 0x0200 control command, 0x0201 control reply.
export const VISCA_COMMAND = 0x0100;
export const VISCA_INQUIRY = 0x0110;
const VISCA_REPLY = 0x0111;
export const VISCA_DEVICE_SETTING = 0x0120;
const VISCA_CONTROL_REPLY = 0x0201;

// Sony model IDs from CAM_VersionInq, per Companion sony-visca's
// protocol/VISCA_vendor_model_ids.html (sourced from each model's Sony manual).
const SONY_MODELS: Record<string, string> = {
  '0511': 'SRG-120DH',
  '0513': 'SRG-300H',
  '0516': 'SRG-300SE / SRG-301SE / SRG-201SE',
  '0604': 'SRG-360SHE',
  '0605': 'SRG-280SHE',
  '0519': 'BRC-X1000',
  '051A': 'BRC-H800',
  '051B': 'BRC-H780',
  '051C': 'BRC-X400',
  '051D': 'BRC-X401',
  '051E': 'ILME-FR7',
  '051F': 'BRC-AM7',
  '0617': 'SRG-X400',
  '0618': 'SRG-X120',
  '061A': 'SRG-201M2',
  '061B': 'SRG-HD1M2',
  '061C': 'SRG-X402',
  '061F': 'SRG-X40UH',
  '0620': 'SRG-H40UH',
  '0621': 'SRG-A40',
  '0622': 'SRG-A12',
};

const SONY_ERRORS: Record<number, string> = {
  0x01: 'message length error',
  0x02: 'not supported',
  0x03: 'command buffer full',
  0x41: 'not executable now',
};

let ViscaSequence = Math.floor(Math.random() * 0x10000);
function NextSequence(): number {
  ViscaSequence = (ViscaSequence + 1) >>> 0;
  if (ViscaSequence === 0) ViscaSequence = 1;
  return ViscaSequence;
}

export function BuildViscaPacket(
  Sequence: number,
  Payload: number[],
  Type: number = VISCA_INQUIRY
): Buffer {
  const Buf = Buffer.alloc(8 + Payload.length);
  Buf.writeUInt16BE(Type, 0);
  Buf.writeUInt16BE(Payload.length, 2);
  Buf.writeUInt32BE(Sequence >>> 0, 4);
  Buffer.from(Payload).copy(Buf, 8);
  return Buf;
}

export interface ViscaReply {
  Type: number;
  Sequence: number;
  Payload: Buffer;
}

/** Split one datagram into header + payload; null when it is not VISCA over IP. */
export function ParseViscaPacket(Msg: Buffer): ViscaReply | null {
  if (Msg.length < 9) return null;
  const Length = Msg.readUInt16BE(2);
  if (Length < 1 || 8 + Length > Msg.length) return null;
  return {
    Type: Msg.readUInt16BE(0),
    Sequence: Msg.readUInt32BE(4),
    Payload: Msg.subarray(8, 8 + Length),
  };
}

/** Decode the CAM_PanTiltStatusInq word into faults (Sony "Pan/Tilt Status Code" table). */
export function SonyPanTiltFaults(Word: number): string[] {
  const Out: string[] = [];
  if (((Word >> 4) & 3) === 1) Out.push('Pan mechanism is defective');
  if (((Word >> 8) & 3) === 1) Out.push('Tilt mechanism is defective');
  if (((Word >> 12) & 3) === 3) Out.push('Pan/tilt initialization failed');
  return Out;
}

// One VISCA over IP conversation on its own UDP socket, shared by the probe
// and the actions. Replies are matched on the sequence number and the
// camera's address; anything else on the socket is somebody else's.
interface ViscaSession {
  Send(Type: number, Payload: number[], WaitMs: number): Promise<ViscaReply | null>;
  Close(): void;
  LastError(): string;
}

async function OpenViscaSession(
  Address: string,
  Port: number,
  BindVisca: boolean
): Promise<ViscaSession | { Error: string }> {
  let SocketError = '';
  // The camera's address as the socket will see it in replies.
  let ResolvedAddress = Address;
  const Socket = dgram.createSocket({ type: 'udp4', reuseAddr: BindVisca });
  let Waiting: { Sequence: number; Resolve: (R: ViscaReply | null) => void } | null = null;
  Socket.on('error', (Err) => {
    SocketError = Err.message;
    if (Waiting) Waiting.Resolve(null);
  });
  Socket.on('message', (Msg, Info) => {
    if (!Waiting) return;
    const Reply = ParseViscaPacket(Msg);
    if (!Reply || Reply.Sequence !== Waiting.Sequence) return;
    if (Info.address !== ResolvedAddress) return;
    Waiting.Resolve(Reply);
  });

  const Close = () => {
    try {
      Socket.close();
    } catch {
      // Already closed.
    }
  };

  const Bound = await new Promise<boolean>((Resolve) => {
    Socket.once('error', () => Resolve(false));
    Socket.bind(BindVisca ? DEFAULT_VISCA_PORT : 0, () => Resolve(true));
  });
  if (!Bound) {
    Close();
    return { Error: `Failed to open the reply port${SocketError ? `: ${SocketError}` : ''}` };
  }

  try {
    ResolvedAddress = (await dns.promises.lookup(Address, { family: 4 })).address;
  } catch (Err) {
    Close();
    return { Error: Err instanceof Error ? Err.message : String(Err) };
  }

  // One message. Resolves the first reply carrying its sequence number, or
  // null on timeout / send failure.
  const Send = (Type: number, Payload: number[], WaitMs: number): Promise<ViscaReply | null> => {
    if (WaitMs <= 0) return Promise.resolve(null);
    const Sequence = NextSequence();
    return new Promise((Resolve) => {
      const Timer = setTimeout(() => Done(null), WaitMs);
      const Done = (R: ViscaReply | null) => {
        clearTimeout(Timer);
        Waiting = null;
        Resolve(R);
      };
      Waiting = { Sequence, Resolve: Done };
      Socket.send(BuildViscaPacket(Sequence, Payload, Type), Port, ResolvedAddress, (Err) => {
        if (Err) {
          SocketError = Err.message;
          Done(null);
        }
      });
    });
  };

  return { Send, Close, LastError: () => SocketError };
}

export async function QuerySony(
  Address: string,
  Port: number,
  BindVisca: boolean,
  TimeoutMs: number
): Promise<PtzSnapshot> {
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  const Started = Date.now();
  const Deadline = Started + BudgetMs;
  const Remaining = () => Deadline - Date.now();
  const Snap = EmptySnapshot('sony');

  const Session = await OpenViscaSession(Address, Port, BindVisca);
  if ('Error' in Session) return { ...Snap, Error: Session.Error };

  const Ask = (Type: number, Payload: number[], CapMs: number) =>
    Session.Send(Type, Payload, Math.min(Remaining(), CapMs));

  // Read one inquiry's data bytes (after `90 50`), or record why there are none.
  const Data = (Name: string, Reply: ViscaReply | null): Buffer | null => {
    if (!Reply) return null;
    const P = Reply.Payload;
    if (Reply.Type === VISCA_CONTROL_REPLY) {
      // Sony's control reply carries 0F 01 (sequence number) or 0F 02 (message) abnormality.
      Snap.Refused.push(`${Name}: rejected by the camera (control reply ${P.toString('hex')})`);
      return null;
    }
    if (P[0] !== 0x90) return null;
    if (((P[1] as number) & 0xf0) === 0x60) {
      const Code = P[2] as number;
      Snap.Refused.push(`${Name}: ${SONY_ERRORS[Code] || `error ${Code.toString(16)}`}`);
      return null;
    }
    if (P[1] !== 0x50 || P[P.length - 1] !== 0xff) return null;
    return P.subarray(2, P.length - 1);
  };

  try {
    const PowerReply = await Ask(VISCA_INQUIRY, [0x81, 0x09, 0x04, 0x00, 0xff], Infinity);
    if (!PowerReply) {
      return {
        ...Snap,
        Error: Session.LastError() || `No reply from the camera after ${BudgetMs}ms`,
      };
    }
    const FirstReplyAt = Date.now();
    Snap.Reachable = true;
    const PowerData = Data('power', PowerReply);
    const IsReply = PowerReply.Type === VISCA_REPLY || PowerReply.Type === VISCA_CONTROL_REPLY;
    if (!IsReply && !PowerData) return { ...Snap, LatencyMs: FirstReplyAt - Started };
    Snap.IsCamera = PowerReply.Payload[0] === 0x90 || PowerReply.Type === VISCA_CONTROL_REPLY;
    if (PowerData && PowerData.length === 1) {
      Snap.Power = PowerData[0] === 0x02 ? 'on' : PowerData[0] === 0x03 ? 'standby' : null;
    }

    // Later inquiries may be silently ignored by models without them, so none
    // may eat the whole budget.
    const Cap = Math.max(300, Math.floor(BudgetMs / 4));
    const Steps: Array<[string, number, number[], (D: Buffer) => void]> = [
      [
        'version',
        // Sony lists CAM_VersionInq under the VISCA device setting commands,
        // so it goes out with that payload type rather than as an inquiry.
        VISCA_DEVICE_SETTING,
        [0x81, 0x09, 0x00, 0x02, 0xff],
        (D) => {
          if (D.length < 6) return;
          const Vendor = D.subarray(0, 2).toString('hex').toUpperCase();
          const ModelId = D.subarray(2, 4).toString('hex').toUpperCase();
          const Rom = D.subarray(4, 6).toString('hex').toUpperCase();
          Snap.Model =
            Vendor === '0001'
              ? SONY_MODELS[ModelId] || `Sony model ${ModelId}`
              : `Vendor ${Vendor} model ${ModelId}`;
          Snap.Firmware = `ROM ${Rom}`;
        },
      ],
      [
        'pan/tilt status',
        VISCA_INQUIRY,
        [0x81, 0x09, 0x06, 0x10, 0xff],
        (D) => {
          if (D.length !== 2) return;
          Snap.PanTiltStatus = D.readUInt16BE(0);
          Snap.Faults.push(...SonyPanTiltFaults(Snap.PanTiltStatus));
        },
      ],
      [
        'tally',
        VISCA_INQUIRY,
        [0x81, 0x09, 0x7e, 0x01, 0x0a, 0xff],
        (D) => {
          if (D.length === 1) Snap.Tally = D[0] === 0x02 ? true : D[0] === 0x03 ? false : null;
        },
      ],
    ];
    for (const [Name, Type, Payload, Apply] of Steps) {
      if (Remaining() <= 0) {
        Snap.Incomplete = Name;
        break;
      }
      const D = Data(Name, await Ask(Type, Payload, Cap));
      if (D) Apply(D);
    }
    return { ...Snap, LatencyMs: FirstReplyAt - Started };
  } finally {
    Session.Close();
  }
}

// --- Actions --------------------------------------------------------------------

const SONY_ACTION_ERRORS: Record<number, string> = {
  0x02: 'The camera does not support this command or value',
  0x03: 'The camera is busy with two other commands; try again',
  0x41: 'The camera cannot do that right now, for example while in standby or with a menu open',
};

export async function RunSonyAction(
  Config: PtzConfig,
  Payload: number[],
  Detail: string
): Promise<MonitoringActionResult> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Deadline = Date.now() + BudgetMs;
  const Session = await OpenViscaSession(Config.Address, Config.Port, Config.BindVisca);
  if ('Error' in Session) return { Success: false, Error: Session.Error };
  try {
    const Reply = await Session.Send(VISCA_COMMAND, Payload, Deadline - Date.now());
    if (!Reply) {
      return {
        Success: false,
        Error: Session.LastError() || `No reply from the camera after ${BudgetMs}ms`,
      };
    }
    const P = Reply.Payload;
    if (Reply.Type === VISCA_CONTROL_REPLY) {
      return {
        Success: false,
        Error: `The camera rejected the message (control reply ${P.toString('hex')})`,
      };
    }
    const Kind = (P[1] as number) & 0xf0;
    if (P[0] === 0x90 && (Kind === 0x40 || Kind === 0x50)) return { Success: true, Detail };
    if (P[0] === 0x90 && Kind === 0x60) {
      const Code = P[2] as number;
      return {
        Success: false,
        Error: SONY_ACTION_ERRORS[Code] || `The camera answered error ${Code.toString(16)}`,
      };
    }
    return { Success: false, Error: `Unexpected reply from the camera: ${P.toString('hex')}` };
  } finally {
    Session.Close();
  }
}
