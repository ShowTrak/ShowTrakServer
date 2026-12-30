// Starting, stopping, force stopping and restarting an application on a client:
// the server half of `ControlApplication`.
//
// Built like ./service-control: every refusal the server can work out for itself
// is made HERE, before anything is sent. The client checks all of it again.
import type {
  ApplicationControlRequest,
  ApplicationControlResult,
  Result,
  RunningApplicationsView,
  RunningApplicationViewItem,
} from '@showtrak/protocol';
import { GetApplicationControlBlock } from '../../common/application-control';
import type { ElevationSubject } from '../../common/elevation';
import { APPLICATION_CONTROL_TIMEOUT_MS } from '../Config/constants';
import { Fail, Ok } from '../Utils';
import { AskClient, RecordControl, type ControlIO, type ControlVerb } from './client-control';

/** The parts of a Client this needs. */
export interface ApplicationControlClient extends ElevationSubject {
  UUID: string;
  Nickname: string | null;
  Hostname: string | null;
  RunningApplications: Pick<RunningApplicationsView, 'Capabilities' | 'Status'>;
}

export type ApplicationControlIO = ControlIO<
  'ControlApplication',
  ApplicationControlRequest,
  ApplicationControlResult
>;

export interface ApplicationControlDeps {
  io: ApplicationControlIO;
  GetClient(UUID: string): Promise<Result<ApplicationControlClient>>;
  /** The application as this client reports it, or as it is monitored, or null. */
  GetApplication(Client: ApplicationControlClient, Name: string): RunningApplicationViewItem | null;
  /** The room of a client's connections that are proven to be its own. */
  ProvenRoom(UUID: string): string;
  TimeoutMs?: number;
}

/** Why it is not even sent, or null when it is. */
function Refusal(
  Client: ApplicationControlClient,
  Application: RunningApplicationViewItem | null,
  Request: ApplicationControlRequest
): string | null {
  if (Client.Integrated) return 'SDK clients have no applications to control';
  if (!Client.Online) return 'Client is not online';
  const { Capabilities, Status } = Client.RunningApplications;
  // An older client never says so, and does not know the request either.
  if (!Capabilities) return 'This client has not reported its applications';
  if (!Capabilities.Control) {
    return 'This client cannot start or stop applications. Update ShowTrak Client to the newest version';
  }
  if (Status?.State !== 'ok') return 'This client cannot read its applications at the moment';
  if (!Application) return 'That application is not on this client';
  const Running = Application.IsRunning !== false;
  if (Request.Action === 'start' && Running) return 'That application is already running';
  if (Request.Action !== 'start' && !Running) return 'That application is not running';
  return GetApplicationControlBlock(Client, Application);
}

const VERBS: Record<ApplicationControlRequest['Action'], ControlVerb> = {
  start: 'start',
  stop: 'stop',
  'force-stop': 'force stop',
  restart: 'restart',
};

/**
 * Start or stop an application, and record who asked for it and how it ended.
 * Ok with the client's answer once it was sent, whatever that answer is.
 */
export async function SendApplicationControl(
  Deps: ApplicationControlDeps,
  UUID: string,
  Request: ApplicationControlRequest
): Promise<Result<ApplicationControlResult>> {
  const [Err, Client] = await Deps.GetClient(UUID);
  if (Err || !Client) return Fail(Err ? String(Err) : 'Client not found');
  const Application = Deps.GetApplication(Client, Request.Name);
  // The name as the client spells it, whatever was asked with.
  const Name = Application?.Name ?? Request.Name;
  const Refused = Refusal(Client, Application, Request);
  if (Refused) {
    await RecordControl(Client, VERBS[Request.Action], Name, Refused);
    return Fail(Refused);
  }
  const Reply: ApplicationControlResult = await AskClient({
    io: Deps.io,
    // What takes administrator rights goes to the client's proven connections
    // only, as for a service.
    Room: Application?.Administrator ? Deps.ProvenRoom(UUID) : UUID,
    Event: 'ControlApplication',
    Request: { Name, Action: Request.Action },
    TimeoutMs: Deps.TimeoutMs ?? APPLICATION_CONTROL_TIMEOUT_MS,
  });
  await RecordControl(Client, VERBS[Request.Action], Name, Reply.Error);
  return Ok({
    Success: Reply.Success,
    Error: Reply.Error,
    ...(Reply.StillRunning === true ? { StillRunning: true } : {}),
  });
}
