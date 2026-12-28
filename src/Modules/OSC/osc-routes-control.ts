// System control, Wake on LAN, scripts, dummy heartbeats and integrated events:
// the routes that act on the server and on clients, groups, tags or everyone.
// ./index registers them first, in this order.
import { CreateLogger } from '../Logger';
import { Manager as Broadcast } from '../Broadcast';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as DummyClientManager } from '../DummyClientManager';
import {
  failureResult,
  getGroupClients,
  getTagClients,
  refuse,
  resolveClientByKey,
  successResult,
} from './osc-route-helpers';
import type { CreateOSCRoute, RouteResult } from './osc-route-helpers';
import { ControlService } from '../ControlService';
import { SHUTDOWN_SETTING_KEY } from '../Config/constants';
import { Manager as SettingsManager } from '../SettingsManager';
import { IsWakeOnLanAllowed, WOL_DISABLED_MESSAGE, WOL_SETTING_KEY } from '../WOLManager/policy';

// Not-yet-migrated JS manager, typed loosely until its own migration.
import { Manager as ClientManager } from '../ClientManager';

const Logger = CreateLogger('OSC');

// Closing the server over OSC and HTTP is a setting of this installation: null when
// it is allowed. Neither asks who is calling, so a new installation has it off.
async function refuseShutdownWhenOff(): Promise<RouteResult | null> {
  if (await SettingsManager.GetValue(SHUTDOWN_SETTING_KEY)) return null;
  return refuse('Shutdown over OSC and HTTP is turned off in ShowTrak Preferences, under Network');
}

function RegisterSystemRoutes(CreateRoute: CreateOSCRoute): void {
  // System Control
  CreateRoute(
    '/API/Shutdown',
    async (_Req) => {
      const Refused = await refuseShutdownWhenOff();
      if (Refused) return Refused;
      Logger.warn('Received shutdown command via OSC');
      Broadcast.emit('Shutdown');
      return successResult('Shutdown requested');
    },
    'Close the ShowTrak Server'
  );

  CreateRoute(
    '/API/Shutdown/Force',
    async (_Req) => {
      const Refused = await refuseShutdownWhenOff();
      if (Refused) return Refused;
      Logger.warn('Received force shutdown command via OSC');
      Broadcast.emit('ShutdownForce');
      return successResult('Force shutdown requested');
    },
    'Force close the ShowTrak Server without save/show-mode prompts'
  );
}

// Wake on LAN can be turned off in ShowTrak Preferences (SYSTEM_ALLOW_WOL). The
// desktop, the Web UI and ShowTrak Remote then hide it; the four WakeOnLAN
// routes below refuse it, the way any route reports a command it will not run
// (an invalid entry in the OSC/API Debug Terminal, HTTP 400 OSC_ROUTE_FAILED),
// and queue nothing. Their addresses stay in the OSC/API Reference: it lists
// what the server understands, and the answer says why it did nothing.
// Null when Wake on LAN is allowed.
async function refuseWakeOnLanWhenOff(): Promise<RouteResult | null> {
  if (IsWakeOnLanAllowed(await SettingsManager.GetValue(WOL_SETTING_KEY))) return null;
  return refuse(WOL_DISABLED_MESSAGE);
}

// Individual Client Operations
// Clients are addressed by their slug: the encouraged, human-friendly key.
// resolveClientByKey still resolves a raw UUID as a transitional fallback, but
// the route param, docs and titles all lead with the slug.
function RegisterClientRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/Client/:Slug/WakeOnLAN',
    async (Req) => {
      const Refused = await refuseWakeOnLanWhenOff();
      if (Refused) return Refused;
      const Client = await resolveClientByKey(Req.Slug ?? '');
      if (!Client) return refuse(`Invalid Client "${Req.Slug}"`);
      Broadcast.emit('OSCBulkAction', 'WOL', [Client.UUID], null);
      return successResult(`Wake-on-LAN queued for client "${Client.Slug || Client.UUID}"`);
    },
    'Send a WOL packet to a Client by its slug'
  );

  CreateRoute(
    '/API/Client/:Slug/RunScript/:ScriptID',
    async (Req) => {
      const Client = await resolveClientByKey(Req.Slug ?? '');
      if (!Client) return refuse(`Invalid Client "${Req.Slug}"`);
      const Script = await ScriptManager.Get(Req.ScriptID ?? '');
      if (!Script) return refuse(`Invalid Script ID "${Req.ScriptID}"`);
      Broadcast.emit('OSCBulkAction', 'ExecuteScript', [Client.UUID], Req.ScriptID);
      return successResult(
        `Script "${Req.ScriptID}" queued for client "${Client.Slug || Client.UUID}"`
      );
    },
    'Execute a script on a Client by its slug and Script ID'
  );

  // Dummy Client Operations. A dummy's DummyID IS its slug, so the heartbeat is
  // addressed by slug like every other client route.
  CreateRoute(
    '/API/Dummy/:Slug/Heartbeat',
    async (Req, Meta) => {
      const [Err] = await DummyClientManager.Heartbeat(
        Req.Slug ?? '',
        Meta && Meta.IP ? Meta.IP : null
      );
      if (Err) return refuse(String(Err));
      return successResult(`Dummy heartbeat accepted for "${Req.Slug}"`);
    },
    'Deliver a heartbeat to a Dummy Client by its slug'
  );
}

// Group Operations. Groups are addressed by their slug: the encouraged key.
// getGroupClients/resolveGroupByKey still accept a numeric GroupID as a
// transitional fallback, but the param, docs and titles lead with the slug.
function RegisterGroupRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/Group/:Slug/WakeOnLAN',
    async (Req) => {
      const Refused = await refuseWakeOnLanWhenOff();
      if (Refused) return Refused;
      const [GroupErr, Group, GroupClients] = await getGroupClients(Req.Slug ?? '');
      if (GroupErr) {
        Broadcast.emit('Notify', `OSC - ${GroupErr.detail}`, 'error');
        return GroupErr;
      }

      const UUIDs = GroupClients.map((Client) => Client.UUID);
      Broadcast.emit('OSCBulkAction', 'WOL', UUIDs, null);
      return successResult(
        `Wake-on-LAN queued for ${UUIDs.length} clients in group "${Group.Title}" (${Group.Slug || Group.GroupID})`
      );
    },
    'Send a WOL packet to all offline members of a Group by its slug'
  );

  CreateRoute(
    '/API/Group/:Slug/RunScript/:ScriptID',
    async (Req) => {
      const [GroupErr, Group, GroupClients] = await getGroupClients(Req.Slug ?? '');
      if (GroupErr) {
        Broadcast.emit('Notify', `OSC - ${GroupErr.detail}`, 'error');
        return GroupErr;
      }

      const Script = await ScriptManager.Get(Req.ScriptID ?? '');
      if (!Script) return refuse(`Invalid Script ID "${Req.ScriptID}"`);

      const UUIDs = GroupClients.map((Client) => Client.UUID);
      Broadcast.emit('OSCBulkAction', 'ExecuteScript', UUIDs, Req.ScriptID);
      return successResult(
        `Script "${Req.ScriptID}" queued for ${UUIDs.length} clients in group "${Group.Title}" (${Group.Slug || Group.GroupID})`
      );
    },
    'Execute a script on all online members of a Group by its slug and Script ID'
  );
}

// Tag routes mirror the Group routes exactly, but membership is the tag's
// dynamic scope rather than a single GroupID (see getTagClients). A tag is
// addressed by its slug (which doubles as its label) or, transitionally, its
// numeric TagID.
function RegisterTagRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/Tag/:Slug/WakeOnLAN',
    async (Req) => {
      const Refused = await refuseWakeOnLanWhenOff();
      if (Refused) return Refused;
      const [TagErr, Tag, TagClients] = await getTagClients(Req.Slug ?? '');
      if (TagErr) {
        Broadcast.emit('Notify', `OSC - ${TagErr.detail}`, 'error');
        return TagErr;
      }

      const UUIDs = TagClients.map((Client) => Client.UUID);
      Broadcast.emit('OSCBulkAction', 'WOL', UUIDs, null);
      return successResult(
        `Wake-on-LAN queued for ${UUIDs.length} clients with tag "${Tag.Slug || Tag.TagID}"`
      );
    },
    'Send a WOL packet to all offline clients carrying a Tag by its slug'
  );

  CreateRoute(
    '/API/Tag/:Slug/RunScript/:ScriptID',
    async (Req) => {
      const [TagErr, Tag, TagClients] = await getTagClients(Req.Slug ?? '');
      if (TagErr) {
        Broadcast.emit('Notify', `OSC - ${TagErr.detail}`, 'error');
        return TagErr;
      }

      const Script = await ScriptManager.Get(Req.ScriptID ?? '');
      if (!Script) return refuse(`Invalid Script ID "${Req.ScriptID}"`);

      const UUIDs = TagClients.map((Client) => Client.UUID);
      Broadcast.emit('OSCBulkAction', 'ExecuteScript', UUIDs, Req.ScriptID);
      return successResult(
        `Script "${Req.ScriptID}" queued for ${UUIDs.length} clients with tag "${Tag.Slug || Tag.TagID}"`
      );
    },
    'Execute a script on all online clients carrying a Tag by its slug and Script ID'
  );
}

// Bulk All Operations
function RegisterAllRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/All/WakeOnLAN',
    async (_Req) => {
      const Refused = await refuseWakeOnLanWhenOff();
      if (Refused) return Refused;
      const [Err, AllClients] = await ClientManager.GetAll();
      if (Err || !AllClients) {
        Broadcast.emit('Notify', `OSC - Failed to fetch all clients.`, 'error');
        return failureResult('Failed to fetch all clients');
      }
      Broadcast.emit(
        'OSCBulkAction',
        'WOL',
        AllClients.map((Client) => Client.UUID),
        null
      );
      return successResult(`Wake-on-LAN queued for ${AllClients.length} clients`);
    },
    'Send a WOL packet to all offline Clients'
  );

  CreateRoute(
    '/API/All/RunScript/:ScriptID',
    async (Req) => {
      const [Err, AllClients] = await ClientManager.GetAll();
      if (Err || !AllClients) {
        Broadcast.emit('Notify', `OSC - Failed to fetch all clients.`, 'error');
        return failureResult('Failed to fetch all clients');
      }
      const Script = await ScriptManager.Get(Req.ScriptID ?? '');
      if (!Script) return refuse(`Invalid Script ID "${Req.ScriptID}"`);
      Broadcast.emit(
        'OSCBulkAction',
        'ExecuteScript',
        AllClients.map((Client) => Client.UUID),
        Req.ScriptID
      );
      return successResult(`Script "${Req.ScriptID}" queued for ${AllClients.length} clients`);
    },
    'Execute a script on all online Clients by Script ID'
  );
}

// Integrated Event Operations.
//
// Unlike WOL/RunScript (which the renderer applies from an `OSCBulkAction`
// broadcast), integrated events have no renderer branch, so these delegate to
// ControlService (the same command surface the SDK uses). That reuses its
// integrated-client filtering and dispatches through the shared
// TriggerIntegratedEvent IPC handler, so an event fired over OSC behaves
// identically to one fired from the SDK or the context menu.
//
// ControlService answers with the protocol's SdkCommandResult, which is
// shape-compatible with RouteResult ({ ok, detail }), so its return value is the
// route result verbatim.
async function runEventCommand(Command: Promise<RouteResult>): Promise<RouteResult> {
  const Result = await Command;
  if (!Result.ok) {
    Broadcast.emit('Notify', `OSC - ${Result.detail}`, 'error');
  }
  return Result;
}

function RegisterEventRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/Client/:Slug/TriggerEvent/:EventID',
    async (Req) =>
      runEventCommand(ControlService.TriggerEventOnClient(Req.Slug ?? '', Req.EventID ?? '')),
    'Trigger an integrated event on a Client by its slug and Event ID'
  );

  CreateRoute(
    '/API/Group/:Slug/TriggerEvent/:EventID',
    async (Req) =>
      runEventCommand(ControlService.TriggerEventOnGroup(Req.Slug ?? '', Req.EventID ?? '')),
    'Trigger an integrated event on all integrated members of a Group by its slug and Event ID'
  );

  CreateRoute(
    '/API/Tag/:Slug/TriggerEvent/:EventID',
    async (Req) =>
      runEventCommand(ControlService.TriggerEventOnTag(Req.Slug ?? '', Req.EventID ?? '')),
    'Trigger an integrated event on all integrated clients carrying a Tag by its slug and Event ID'
  );

  CreateRoute(
    '/API/All/TriggerEvent/:EventID',
    async (Req) => runEventCommand(ControlService.TriggerEventOnAll(Req.EventID ?? '')),
    'Trigger an integrated event on all integrated Clients by Event ID'
  );
}

export function RegisterControlRoutes(CreateRoute: CreateOSCRoute): void {
  RegisterSystemRoutes(CreateRoute);
  RegisterClientRoutes(CreateRoute);
  RegisterGroupRoutes(CreateRoute);
  RegisterTagRoutes(CreateRoute);
  RegisterAllRoutes(CreateRoute);
  RegisterEventRoutes(CreateRoute);
}
