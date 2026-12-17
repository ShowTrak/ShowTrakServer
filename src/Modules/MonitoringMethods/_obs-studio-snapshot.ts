// The OBS Studio check's snapshot (see obs-studio.ts): what one probe read,
// parsed from the RequestBatchResponse, and the small JSON readers it uses.

export interface ObsCounters {
  StreamActive: boolean | null;
  StreamSkipped: number | null;
  StreamTotal: number | null;
  EncodeSkipped: number | null;
  EncodeTotal: number | null;
  RenderSkipped: number | null;
  RenderTotal: number | null;
}

export interface ObsSnapshot {
  LatencyMs: number;
  ObsVersion: string | null;
  WebSocketVersion: string | null;
  RpcVersion: number | null;
  Platform: string | null;
  PlatformDescription: string | null;
  AuthRequired: boolean;
  // Null when GetStreamStatus failed.
  Stream: {
    Active: boolean;
    Reconnecting: boolean;
    Timecode: string | null;
    DurationMs: number | null;
    Congestion: number | null;
    Bytes: number | null;
    SkippedFrames: number | null;
    TotalFrames: number | null;
  } | null;
  Record: {
    Active: boolean;
    Paused: boolean;
    Timecode: string | null;
    DurationMs: number | null;
    Bytes: number | null;
  } | null;
  Stats: {
    CpuUsage: number | null;
    MemoryUsage: number | null;
    AvailableDiskSpace: number | null;
    ActiveFps: number | null;
    AverageFrameRenderTime: number | null;
    RenderSkippedFrames: number | null;
    RenderTotalFrames: number | null;
    OutputSkippedFrames: number | null;
    OutputTotalFrames: number | null;
  } | null;
  ProgramScene: string | null;
  // requestType → failure comment, for requests OBS answered with result:false.
  RequestErrors: Record<string, string>;
}

export type ObsProbeOutcome =
  | { Kind: 'ok'; Snapshot: ObsSnapshot }
  | { Kind: 'auth-failed'; Snapshot: Partial<ObsSnapshot>; Reason: string }
  | { Kind: 'not-obs'; Reason: string; LatencyMs: number }
  | { Kind: 'offline'; Error: string };

export type Json = Record<string, unknown>;

export function Obj(Value: unknown): Json | null {
  return Value && typeof Value === 'object' && !Array.isArray(Value) ? (Value as Json) : null;
}
export function Str(Value: unknown): string | null {
  return typeof Value === 'string' ? Value : null;
}
export function Num(Value: unknown): number | null {
  return typeof Value === 'number' && Number.isFinite(Value) ? Value : null;
}

// Turn the batch results into the snapshot. Each request is read on its own,
// so one failed request leaves the others intact. Pure; exported for tests.
export function ParseBatchResults(Results: unknown, Hello: Json, LatencyMs: number): ObsSnapshot {
  const ByType = new Map<string, { Ok: boolean; Data: Json | null; Comment: string }>();
  for (const Item of Array.isArray(Results) ? Results : []) {
    const R = Obj(Item);
    if (!R) continue;
    const Type = Str(R.requestType) || Str(R.requestId);
    if (!Type) continue;
    const Status = Obj(R.requestStatus);
    ByType.set(Type, {
      Ok: !!(Status && Status.result === true),
      Data: Obj(R.responseData),
      Comment:
        (Status && Str(Status.comment)) ||
        (Status ? `code ${Num(Status.code) ?? '?'}` : 'no status'),
    });
  }
  const Errors: Record<string, string> = {};
  const Data = (Type: string): Json | null => {
    const R = ByType.get(Type);
    if (!R) {
      Errors[Type] = 'no reply';
      return null;
    }
    if (!R.Ok) {
      Errors[Type] = R.Comment;
      return null;
    }
    return R.Data || {};
  };

  const Version = Data('GetVersion');
  const Stream = Data('GetStreamStatus');
  const Record = Data('GetRecordStatus');
  const Stats = Data('GetStats');
  const Scene = Data('GetCurrentProgramScene');

  return {
    LatencyMs,
    ObsVersion: (Version && Str(Version.obsVersion)) || Str(Hello.obsStudioVersion),
    WebSocketVersion:
      (Version && Str(Version.obsWebSocketVersion)) || Str(Hello.obsWebSocketVersion),
    RpcVersion: (Version && Num(Version.rpcVersion)) ?? Num(Hello.rpcVersion),
    Platform: Version ? Str(Version.platform) : null,
    PlatformDescription: Version ? Str(Version.platformDescription) : null,
    AuthRequired: !!Obj(Hello.authentication),
    Stream: Stream
      ? {
          Active: Stream.outputActive === true,
          Reconnecting: Stream.outputReconnecting === true,
          Timecode: Str(Stream.outputTimecode),
          DurationMs: Num(Stream.outputDuration),
          Congestion: Num(Stream.outputCongestion),
          Bytes: Num(Stream.outputBytes),
          SkippedFrames: Num(Stream.outputSkippedFrames),
          TotalFrames: Num(Stream.outputTotalFrames),
        }
      : null,
    Record: Record
      ? {
          Active: Record.outputActive === true,
          Paused: Record.outputPaused === true,
          Timecode: Str(Record.outputTimecode),
          DurationMs: Num(Record.outputDuration),
          Bytes: Num(Record.outputBytes),
        }
      : null,
    Stats: Stats
      ? {
          CpuUsage: Num(Stats.cpuUsage),
          MemoryUsage: Num(Stats.memoryUsage),
          AvailableDiskSpace: Num(Stats.availableDiskSpace),
          ActiveFps: Num(Stats.activeFps),
          AverageFrameRenderTime: Num(Stats.averageFrameRenderTime),
          RenderSkippedFrames: Num(Stats.renderSkippedFrames),
          RenderTotalFrames: Num(Stats.renderTotalFrames),
          OutputSkippedFrames: Num(Stats.outputSkippedFrames),
          OutputTotalFrames: Num(Stats.outputTotalFrames),
        }
      : null,
    // sceneName is current; currentProgramSceneName is the deprecated alias
    // older 5.x servers send.
    ProgramScene: Scene ? Str(Scene.sceneName) || Str(Scene.currentProgramSceneName) : null,
    RequestErrors: Errors,
  };
}

export function PartialFromHello(Hello: Json, LatencyMs: number): Partial<ObsSnapshot> {
  return {
    LatencyMs,
    ObsVersion: Str(Hello.obsStudioVersion),
    WebSocketVersion: Str(Hello.obsWebSocketVersion),
    RpcVersion: Num(Hello.rpcVersion),
    AuthRequired: !!Obj(Hello.authentication),
  };
}
