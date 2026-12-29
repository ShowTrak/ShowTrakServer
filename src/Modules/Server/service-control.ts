// Starting, stopping and restarting a client's services: the server half of
// `ControlService`.
//
// Kept apart from Server/index.ts for the same reason as ./audio-control, and
// built like it: every refusal the server can work out for itself is made HERE,
// before anything is sent. The client checks all of it again.
import type {
  ClientService,
  Result,
  ServiceControlRequest,
  ServiceControlResult,
  ServiceStatusView,
} from '@showtrak/protocol';
import type { ElevationSubject } from '../../common/elevation';
import { GetServiceControlBlock, ServiceNeedsAdministrator } from '../../common/service-control';
import { ServiceLabel } from '../ClientManager/services';
import { SERVICE_CONTROL_TIMEOUT_MS } from '../Config/constants';
import { Fail, Ok } from '../Utils';
import { AskClient, RecordControl, type ControlIO } from './client-control';

/** The parts of a Client this needs. */
export interface ServiceControlClient extends ElevationSubject {
  UUID: string;
  Nickname: string | null;
  Hostname: string | null;
  ServiceStatus: ServiceStatusView | null;
}

export type ServiceControlIO = ControlIO<
  'ControlService',
  ServiceControlRequest,
  ServiceControlResult
>;

export interface ServiceControlDeps {
  io: ServiceControlIO;
  GetClient(UUID: string): Promise<Result<ServiceControlClient>>;
  /** The service as this client last reported it, or null. */
  GetService(Client: ServiceControlClient, Request: ServiceControlRequest): ClientService | null;
  /** The room of a client's connections that are proven to be its own. */
  ProvenRoom(UUID: string): string;
  TimeoutMs?: number;
}

/** Ask, and wait for the client to say how it went: null once it worked, else why it did not. */
async function Ask(
  Deps: ServiceControlDeps,
  Client: ServiceControlClient,
  Request: ServiceControlRequest,
  Service: ClientService | null
): Promise<string | null> {
  if (Client.Integrated) return 'SDK clients have no services to control';
  if (!Client.Online) return 'Client is not online';
  const Status = Client.ServiceStatus;
  // No sample time: nothing was reported on this connection. An older client
  // never does, and does not know the request either.
  if (!Status || Status.SampledAt === null) return 'This client has not reported its services';
  if (!Service) return 'That service is not on this client';
  const { Platform } = Status.Status;
  const Block = GetServiceControlBlock(Client, Platform, Service, Request.Action);
  if (Block) return Block;

  // What takes administrator rights goes to the client's proven connections
  // only, as a script run as administrator does (see Server/index.ts).
  const Room = ServiceNeedsAdministrator(Platform, Service)
    ? Deps.ProvenRoom(Client.UUID)
    : Client.UUID;
  const Reply = await AskClient({
    io: Deps.io,
    Room,
    Event: 'ControlService',
    // The name as the client spells it, whatever was asked with.
    Request: { Name: Service.Name, Scope: Service.Scope, Action: Request.Action },
    TimeoutMs: Deps.TimeoutMs ?? SERVICE_CONTROL_TIMEOUT_MS,
  });
  return Reply.Error;
}

/** Start, stop or restart a service, and record who asked for it and how it ended. */
export async function SendServiceControl(
  Deps: ServiceControlDeps,
  UUID: string,
  Request: ServiceControlRequest
): Promise<Result<boolean>> {
  const [Err, Client] = await Deps.GetClient(UUID);
  if (Err || !Client) return Fail(Err ? String(Err) : 'Client not found');
  const Service = Deps.GetService(Client, Request);
  const Failure = await Ask(Deps, Client, Request, Service);
  await RecordControl(
    Client,
    Request.Action,
    Service ? ServiceLabel(Service) : Request.Name,
    Failure
  );
  return Failure ? Fail(Failure) : Ok(true);
}
