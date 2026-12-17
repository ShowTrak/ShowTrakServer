// 7thSense Delta GPU temperatures from DeltaMonitor's HTTP API, fetched
// alongside the Telnet probe within the same Timeout.
import http from 'http';
import { ErrorMessage } from './_tcp-session';
import { IsRefusal } from './_blackmagic-shared';
import { CachedLookup } from './_dns-cache';
import { IsRecord } from '@showtrak/protocol/common';

const GPU_TEMP_PATH = '/api/deltamonitor/server/gputemp';
const MAX_HTTP_BODY_BYTES = 64 * 1024;

export const GPU_MISSING =
  "GPU temperature not available (DeltaMonitor not running: R-Series / P-Series servers don't have it)";

// --- DeltaMonitor GPU temperatures ---------------------------------------------

export interface GpuReading {
  Id: string;
  TemperatureC: number | null;
}

export interface GpuSnapshot {
  Ok: boolean;
  Gpus: GpuReading[];
  /** Why the temperatures are unavailable; null when Ok. */
  Error: string | null;
}

function FindKey(Obj: Record<string, unknown>, ...Names: string[]): unknown {
  const Wanted = Names.map((N) => N.toLowerCase());
  for (const [Key, Value] of Object.entries(Obj)) {
    if (Wanted.includes(Key.toLowerCase())) return Value;
  }
  return undefined;
}

/**
 * `{ "GPUS": [{ "GPU_Id": 0, "Temperature": 50 }, ...] }`, also accepted under a
 * `data` wrapper (the other DeltaMonitor endpoints use one) and with any key
 * case. Null when no GPU list is present.
 */
export function ParseGpuTemps(Body: unknown): GpuReading[] | null {
  if (!IsRecord(Body)) return null;
  let List = FindKey(Body, 'GPUS');
  if (List === undefined) {
    const Data = FindKey(Body, 'data');
    if (IsRecord(Data)) List = FindKey(Data, 'GPUS');
  }
  if (!Array.isArray(List)) return null;
  return List.filter(IsRecord).map((Item, Index) => {
    const RawId = FindKey(Item, 'GPU_Id', 'GpuId', 'Id');
    const RawTemp = FindKey(Item, 'Temperature', 'Temp');
    const Temp =
      typeof RawTemp === 'number'
        ? RawTemp
        : typeof RawTemp === 'string' && RawTemp.trim() !== ''
          ? Number(RawTemp)
          : NaN;
    return {
      Id: RawId == null || RawId === '' ? String(Index) : String(RawId).slice(0, 40),
      TemperatureC: Number.isFinite(Temp) ? Temp : null,
    };
  });
}

/** GET the DeltaMonitor GPU endpoint. Never rejects; failures become a reason. */
export function FetchGpuTemps(
  Address: string,
  HttpPort: number,
  TimeoutMs: number
): Promise<GpuSnapshot> {
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  return new Promise<GpuSnapshot>((Resolve) => {
    let Settled = false;
    let Timer: ReturnType<typeof setTimeout> | null = null;
    let Req: http.ClientRequest | null = null;
    const Finish = (Result: GpuSnapshot): void => {
      if (Settled) return;
      Settled = true;
      if (Timer) clearTimeout(Timer);
      try {
        Req?.destroy();
      } catch {
        // ignore
      }
      Resolve(Result);
    };
    const Fail = (Error: string): void => Finish({ Ok: false, Gpus: [], Error });
    const TimedOut = (): void =>
      Fail(`GPU temperature not available (no reply from DeltaMonitor on port ${HttpPort})`);

    Timer = setTimeout(TimedOut, BudgetMs);
    try {
      Req = http.request({
        host: Address,
        lookup: CachedLookup,
        port: HttpPort,
        path: GPU_TEMP_PATH,
        method: 'GET',
        agent: false,
        headers: { Accept: 'application/json' },
      });
    } catch (Err) {
      Fail(`GPU temperature not available (${ErrorMessage(Err)})`);
      return;
    }
    Req.setTimeout(BudgetMs, TimedOut);
    Req.on('error', (Err) => {
      const Message = ErrorMessage(Err);
      Fail(IsRefusal(Message) ? GPU_MISSING : `GPU temperature not available (${Message})`);
    });
    Req.on('response', (Res) => {
      const Code = Res.statusCode || 0;
      if (Code === 404) {
        Res.resume();
        Fail(GPU_MISSING);
        return;
      }
      if (Code !== 200) {
        Res.resume();
        Fail(`GPU temperature not available (DeltaMonitor answered HTTP ${Code})`);
        return;
      }
      const Chunks: Buffer[] = [];
      let Size = 0;
      Res.on('data', (Chunk: Buffer) => {
        Size += Chunk.length;
        if (Size > MAX_HTTP_BODY_BYTES) {
          Fail(GPU_MISSING);
          return;
        }
        Chunks.push(Chunk);
      });
      Res.on('error', (Err) => Fail(`GPU temperature not available (${ErrorMessage(Err)})`));
      Res.on('end', () => {
        let Parsed: unknown;
        try {
          Parsed = JSON.parse(Buffer.concat(Chunks).toString('utf8'));
        } catch {
          Fail(GPU_MISSING);
          return;
        }
        const Gpus = ParseGpuTemps(Parsed);
        if (!Gpus) Fail(GPU_MISSING);
        else Finish({ Ok: true, Gpus, Error: null });
      });
    });
    Req.end();
  });
}
