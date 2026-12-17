// FreeKiosk terminal commands over OSC: to one terminal by its slug, or to every
// terminal in a group, a tag or the whole show.
import type { FreeKioskTerminalView, OSCRouteValue, OSCRouteValueList } from '@showtrak/protocol';
import { Manager as TagManager } from '../TagManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';
import { Manager as FreeKioskManager } from '../FreeKioskManager';
import { Manager as IPCValidation } from '../IPCValidation';
import { FREEKIOSK_COMMANDS, GetFreeKioskCommand } from '../FreeKiosk/commands';
import type { FreeKioskCommandDef } from '../FreeKiosk/commands';
import { DisplayModeLabel } from '../FreeKiosk/metrics';
import { DescribeError } from '@showtrak/protocol/runtime';
import { refuse, resolveGroupByKey, resolveTagByKey, successResult } from './osc-route-helpers';
import type { CreateOSCRoute, OSCArg, RouteResult } from './osc-route-helpers';
import { describeValueParam, isBlank } from './osc-routes-monitor';

// FreeKiosk Terminal Commands.
//
//   /API/FreeKiosk/<terminal-slug>/<command>
//   /API/FreeKiosk/<terminal-slug>/<command>/<value>
//   /API/Group/<group-slug>/FreeKiosk/<command>[/<value>]
//   /API/Tag/<tag-slug>/FreeKiosk/<command>[/<value>]
//   /API/All/FreeKiosk/<command>[/<value>]
//
// e.g. /API/FreeKiosk/lobby-tablet/reboot
//      /API/FreeKiosk/lobby-tablet/brightness/40
//      /API/FreeKiosk/lobby-tablet/brightness 40   (value as an OSC argument)
//      /API/Group/foyer/FreeKiosk/screen.off
//
// The command map in FreeKiosk/commands is the allowlist, and the value runs
// through the same validator as the view modal's FreeKiosk:Command channel, so
// OSC can send exactly what the UI can and nothing more; /api/js stays
// unreachable. As with check actions, the value fills the command's one
// parameter, from the path or the first OSC argument. The Group, Tag
// and All forms send to every FreeKiosk terminal they cover; other client types
// are not touched.
// The terminals a FreeKiosk route addresses, plus how to name them in the
// notification ("lobby-tablet", or "3 FreeKiosk terminals in group ...").
type FreeKioskTargets = [string, null, null] | [null, FreeKioskTerminalView[], string];

// `Where` is the trailing scope (` in group "Foyer" (foyer)`), empty for All.
function describeTerminalSet(Terminals: FreeKioskTerminalView[], Where: string): FreeKioskTargets {
  if (!Terminals.length) return [`No FreeKiosk terminals${Where}`, null, null];
  const Noun = Terminals.length === 1 ? 'FreeKiosk terminal' : 'FreeKiosk terminals';
  return [null, Terminals, `${Terminals.length} ${Noun}${Where}`];
}

async function getFreeKioskTerminalBySlug(Slug: string): Promise<FreeKioskTargets> {
  const Terminal =
    typeof FreeKioskManager.GetBySlug === 'function'
      ? await FreeKioskManager.GetBySlug(Slug)
      : null;
  if (!Terminal) return [`Invalid FreeKiosk Terminal "${Slug}"`, null, null];
  return [null, [Terminal], `"${Terminal.Slug || Terminal.UUID}"`];
}

async function getGroupFreeKioskTerminals(GroupKey: string): Promise<FreeKioskTargets> {
  const Group = await resolveGroupByKey(GroupKey);
  if (!Group) return [`Invalid Group "${GroupKey}"`, null, null];
  const [Err, Terminals] = await FreeKioskManager.GetAll();
  if (Err) return ['Failed to fetch FreeKiosk terminals', null, null];
  const Members = (Terminals || []).filter(
    (Terminal) => Terminal.GroupID != null && Number(Terminal.GroupID) === Number(Group.GroupID)
  );
  return describeTerminalSet(
    Members,
    ` in group "${Group.Title}" (${Group.Slug || Group.GroupID})`
  );
}

// Terminals are tag members by bare UUID or by group, like any other client, so
// the same scope predicate as getTagClients decides membership.
async function getTagFreeKioskTerminals(TagKey: string): Promise<FreeKioskTargets> {
  const Tag = await resolveTagByKey(TagKey);
  if (!Tag) return [`Invalid Tag "${TagKey}"`, null, null];
  const [Err, Terminals] = await FreeKioskManager.GetAll();
  if (Err) return ['Failed to fetch FreeKiosk terminals', null, null];
  const AllTags = await TagManager.GetAllViews();
  const Members = (Terminals || []).filter((Terminal) =>
    ScriptWhitelistManager.IsClientAllowed(Tag.Scope, Terminal, AllTags)
  );
  return describeTerminalSet(Members, ` in tag "${Tag.Slug || Tag.TagID}"`);
}

async function getAllFreeKioskTerminals(): Promise<FreeKioskTargets> {
  const [Err, Terminals] = await FreeKioskManager.GetAll();
  if (Err) return ['Failed to fetch FreeKiosk terminals', null, null];
  return describeTerminalSet(Terminals || [], '');
}

// A command's value can come from the path (`brightness/40`, the original form)
// or, over OSC, from the first argument (`brightness 40`). The path wins when
// both are present. A command that takes no value ignores arguments, as it
// always has.
async function runFreeKioskCommand(
  Targets: Promise<FreeKioskTargets>,
  CommandID: string,
  PathValue: string | null,
  Args: OSCArg[] = []
): Promise<RouteResult> {
  const [TargetErr, Terminals, Target] = await Targets;
  if (Terminals === null) return refuse(TargetErr);

  const Command = GetFreeKioskCommand(CommandID);
  if (!Command) return refuse(`Unknown FreeKiosk command "${CommandID}"`);

  const First = Array.isArray(Command.Params) ? Command.Params[0] : undefined;
  if (PathValue != null && !First) return refuse(`${Command.Label} takes no value`);
  const ArgValue = First && !isBlank(Args[0]) ? String(Args[0]) : null;
  const Value = PathValue != null ? PathValue : ArgValue;
  if (Value == null && First) {
    return refuse(`${Command.Label} needs a value, e.g. ${CommandID}/${describeValueParam(First)}`);
  }

  let Params: Record<string, unknown>;
  try {
    Params = IPCValidation.FreeKioskCommandParams(
      CommandID,
      First && Value != null ? { [First.Key]: Value } : {}
    );
  } catch (Err) {
    return refuse(`${Command.Label}: ${DescribeError(Err)}`);
  }

  const UUIDs = Terminals.map((Terminal) => Terminal.UUID);
  const [Err, Summary] = await FreeKioskManager.SendCommand(UUIDs, CommandID, Params);
  if (Err || !Summary) return refuse(Err || `${Command.Label} failed`);
  if (Summary.Failed > 0) {
    // The device's own refusal ("needs Device Owner", "remote control is
    // disabled") is the useful part, so it is surfaced verbatim, per terminal
    // when several were addressed, since each may refuse for its own reason.
    const Failures = Summary.Results.filter((Entry) => !Entry.Success);
    const Reasons =
      Terminals.length === 1
        ? Failures[0]?.Error || 'Command failed'
        : Failures.map((Entry) => {
            const Terminal = Terminals.find((Candidate) => Candidate.UUID === Entry.UUID);
            const Name = Terminal ? Terminal.Slug || Terminal.UUID : Entry.UUID;
            return `"${Name}": ${Entry.Error || 'Command failed'}`;
          }).join('; ');
    const Count = Terminals.length === 1 ? '' : ` (${Summary.Failed} failed)`;
    return refuse(`${Command.Label} on ${Target}${Count}: ${Reasons}`);
  }
  return successResult(`${Command.Label} sent to ${Target}${Value != null ? ` (${Value})` : ''}`);
}

// The commands each FreeKiosk route accepts, straight from the allowlist.
function freeKioskCommandValues(WithValue: boolean): OSCRouteValueList {
  const Entries: OSCRouteValue[] = [];
  for (const Command of FREEKIOSK_COMMANDS as readonly FreeKioskCommandDef[]) {
    const First = Array.isArray(Command.Params) ? Command.Params[0] : undefined;
    // The plain route accepts every command (a value as an OSC argument); the
    // path-value route only those that take one.
    if (WithValue && !First) continue;
    const Notes = [
      First && !WithValue ? `Value as an OSC argument: ${describeValueParam(First)}.` : '',
      Command.Modes ? `${Command.Modes.map(DisplayModeLabel).join(' / ')} mode only.` : '',
      Command.Note || '',
    ].filter(Boolean);
    Entries.push({
      Value: `${Command.ID}${First && WithValue ? `/${describeValueParam(First)}` : ''}`,
      Label: Command.Label,
      ...(Notes.length ? { Note: Notes.join(' ') } : {}),
    });
  }
  return { Param: WithValue ? 'CommandID/Value' : 'CommandID', Entries };
}

export function RegisterFreeKioskRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/FreeKiosk/:Slug/:CommandID',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getFreeKioskTerminalBySlug(Req.Slug ?? ''),
        Req.CommandID ?? '',
        null,
        Meta?.Args
      ),
    'Send a command (e.g. reboot) to a FreeKiosk Terminal by its slug and command ID',
    freeKioskCommandValues(false)
  );

  CreateRoute(
    '/API/FreeKiosk/:Slug/:CommandID/:Value',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getFreeKioskTerminalBySlug(Req.Slug ?? ''),
        Req.CommandID ?? '',
        Req.Value ?? '',
        Meta?.Args
      ),
    'Send a command that takes a value (e.g. brightness/40) to a FreeKiosk Terminal',
    freeKioskCommandValues(true)
  );

  CreateRoute(
    '/API/Group/:Slug/FreeKiosk/:CommandID',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getGroupFreeKioskTerminals(Req.Slug ?? ''),
        Req.CommandID ?? '',
        null,
        Meta?.Args
      ),
    'Send a command (e.g. reboot) to every FreeKiosk Terminal in a Group by its slug',
    freeKioskCommandValues(false)
  );

  CreateRoute(
    '/API/Group/:Slug/FreeKiosk/:CommandID/:Value',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getGroupFreeKioskTerminals(Req.Slug ?? ''),
        Req.CommandID ?? '',
        Req.Value ?? '',
        Meta?.Args
      ),
    'Send a command that takes a value (e.g. brightness/40) to every FreeKiosk Terminal in a Group',
    freeKioskCommandValues(true)
  );

  CreateRoute(
    '/API/Tag/:Slug/FreeKiosk/:CommandID',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getTagFreeKioskTerminals(Req.Slug ?? ''),
        Req.CommandID ?? '',
        null,
        Meta?.Args
      ),
    'Send a command (e.g. reboot) to every FreeKiosk Terminal carrying a Tag by its slug',
    freeKioskCommandValues(false)
  );

  CreateRoute(
    '/API/Tag/:Slug/FreeKiosk/:CommandID/:Value',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getTagFreeKioskTerminals(Req.Slug ?? ''),
        Req.CommandID ?? '',
        Req.Value ?? '',
        Meta?.Args
      ),
    'Send a command that takes a value (e.g. brightness/40) to every FreeKiosk Terminal carrying a Tag',
    freeKioskCommandValues(true)
  );

  CreateRoute(
    '/API/All/FreeKiosk/:CommandID',
    async (Req, Meta) =>
      runFreeKioskCommand(getAllFreeKioskTerminals(), Req.CommandID ?? '', null, Meta?.Args),
    'Send a command (e.g. reboot) to every FreeKiosk Terminal',
    freeKioskCommandValues(false)
  );

  CreateRoute(
    '/API/All/FreeKiosk/:CommandID/:Value',
    async (Req, Meta) =>
      runFreeKioskCommand(
        getAllFreeKioskTerminals(),
        Req.CommandID ?? '',
        Req.Value ?? '',
        Meta?.Args
      ),
    'Send a command that takes a value (e.g. brightness/40) to every FreeKiosk Terminal',
    freeKioskCommandValues(true)
  );
}
