// Monitoring check actions over OSC: one route shape for every check type that
// declares actions, and the reference entries listing the values each accepts.
import type { OSCRouteValue, OSCRouteValueList } from '@showtrak/protocol';
import { Manager as Broadcast } from '../Broadcast';
import { Manager as MonitoringTargetManager } from '../MonitoringTargetManager';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import type { MonitoringSettingField } from '../MonitoringMethods/types';
import { failureResult, refuse, successResult } from './osc-route-helpers';
import type { CreateOSCRoute, OSCArg, RouteResult } from './osc-route-helpers';

// Monitoring Check Actions.
//
// A monitoring check reads a device; an action DOES something to it: power a
// projector on, close its shutter, select an input. The route names the method
// that owns the action, so every check type shares one shape and a new one
// becomes OSC-addressable the moment it declares actions, with no route here:
//
//   /API/Monitor/<target-slug>/<method>/<action>
//   /API/Monitor/<target-slug>/<method>/<action>/<value>
//
// e.g. /API/Monitor/proj-sl/pjlink/power.on
//      /API/Monitor/proj-sl/pjlink/input.set/31
//
// Values can travel two ways, and both keep working:
//
//   - As OSC arguments, in the order the action declares its parameters:
//       /API/Monitor/qsys-main/qsys-core/snapshot.load "Show" 3 2.5
//     This reaches every parameter, carries spaces, and keeps numbers typed.
//   - As a trailing path segment (the original form), which fills the FIRST
//     parameter. Any arguments then fill the parameters after it:
//       /API/Monitor/qsys-main/qsys-core/snapshot.load/Show 3 2.5
//
// An empty-string argument means "use the default", so a sender with fixed
// fields (QLab) can skip an optional value. A trailing 'list' parameter takes
// every remaining argument, and a comma-separated string splits into items.
// Extra arguments are ignored rather than refused, as they were before the
// router read arguments at all.
export function isBlank(Value: unknown): boolean {
  return Value === undefined || Value === null || Value === '';
}

function asListValue(Values: unknown[]): unknown[] {
  return Values.flatMap((Value) =>
    typeof Value === 'string'
      ? Value.split(',')
          .map((Part) => Part.trim())
          .filter(Boolean)
      : [Value]
  ).filter((Value) => !isBlank(Value));
}

// Map positional values onto a parameter schema. Returns the params object, or
// an error naming the first required parameter left without a value.
function positionalParams(
  Fields: MonitoringSettingField[],
  Values: unknown[]
): [string, null] | [null, Record<string, unknown>] {
  const Params: Record<string, unknown> = {};
  for (let I = 0; I < Fields.length; I++) {
    const Field = Fields[I]!;
    const IsLastList = Field.Type === 'list' && I === Fields.length - 1;
    if (IsLastList) {
      const Items = asListValue(Values.slice(I));
      if (Items.length) Params[Field.Key] = Items;
    } else if (Field.Type === 'list') {
      if (!isBlank(Values[I])) Params[Field.Key] = asListValue([Values[I]]);
    } else if (!isBlank(Values[I])) {
      Params[Field.Key] = Values[I];
    }
    if (Field.Required && !(Field.Key in Params) && isBlank(Field.Default)) {
      return [`needs a value for ${Field.Label || Field.Key} (value ${I + 1})`, null];
    }
  }
  return [null, Params];
}

async function runMonitorAction(
  Slug: string,
  Method: string,
  ActionID: string,
  Value: string | null,
  Args: OSCArg[] = []
): Promise<RouteResult> {
  const Target =
    typeof MonitoringTargetManager.GetBySlug === 'function'
      ? await MonitoringTargetManager.GetBySlug(Slug)
      : null;
  if (!Target) return refuse(`Invalid Monitor "${Slug}"`);

  const Action = MonitoringMethods.GetAction(Method, ActionID);
  if (!Action) return refuse(`Unknown action "${Method}/${ActionID}"`);

  const Fields = Array.isArray(Action.Params) ? Action.Params : [];
  if (Value != null && !Fields.length) {
    return failureResult(`Action "${Method}/${ActionID}" takes no value`);
  }
  // A no-value action ignores arguments, as it always has.
  const Values: unknown[] = Fields.length ? (Value != null ? [Value, ...Args] : [...Args]) : [];
  const [ParamsErr, Params] = positionalParams(Fields, Values);
  if (ParamsErr !== null) return refuse(`${Action.Label} ${ParamsErr}`);
  const Shown = Values.filter((Entry) => !isBlank(Entry));

  const [Err, Summary] = await MonitoringTargetManager.RunAction(
    [Target.TargetID],
    Method,
    ActionID,
    Params
  );
  if (Err || !Summary) return refuse(Err || 'Action failed');
  if (Summary.Failed > 0) {
    // The projector's own refusal ("warming up", "wrong password") is the only
    // useful thing to report here, so it is surfaced verbatim rather than
    // flattened into a count.
    const Reason = Summary.Results.find((Entry) => !Entry.Success)?.Error || 'Action failed';
    Broadcast.emit('Notify', `OSC - ${Action.Label}: ${Reason}`, 'error');
    return failureResult(`${Action.Label} on "${Target.Slug || Target.TargetID}": ${Reason}`);
  }
  return successResult(
    `${Action.Label} sent to "${Target.Slug || Target.TargetID}"${Shown.length ? ` (${Shown.join(', ')})` : ''}`
  );
}

// The placeholder a value-taking route shows for its trailing segment: the
// range when the parameter declares one, else the parameter's name.
export function describeValueParam(Field: MonitoringSettingField): string {
  if (typeof Field.Min === 'number' && typeof Field.Max === 'number') {
    return `<${Field.Min}-${Field.Max}>`;
  }
  return `<${Field.Label || Field.Key}>`;
}

// How the reference describes the values an action takes beyond the path:
// "Values as OSC arguments: <Bank> <Snapshot> [Ramp]".
function describeArgs(Fields: MonitoringSettingField[]): string {
  return Fields.map((Field) => {
    const Name = Field.Label || Field.Key;
    const Shape = Field.Type === 'list' ? `${Name}...` : Name;
    return Field.Required && isBlank(Field.Default) ? `<${Shape}>` : `[${Shape}]`;
  }).join(' ');
}

// Every action every monitoring method declares, split by whether it takes a
// value, so each Monitor route lists exactly the paths it will accept. Methods
// register at import, so the catalogue is complete by the time this runs.
// Value-taking actions also note their full OSC-argument form.
function monitorActionValues(WithValue: boolean): OSCRouteValueList {
  const Methods = typeof MonitoringMethods.GetAll === 'function' ? MonitoringMethods.GetAll() : [];
  const Entries: OSCRouteValue[] = [];
  for (const Method of Methods) {
    for (const Action of Method.Actions || []) {
      const First = Array.isArray(Action.Params) ? Action.Params[0] : undefined;
      // The plain route accepts every action now (values as arguments); the
      // path-value route only those with a parameter to fill.
      if (WithValue && !First) continue;
      const Fields = Array.isArray(Action.Params) ? Action.Params : [];
      const Notes = [
        Fields.length > 1 || (Fields.length === 1 && !WithValue)
          ? `Values as OSC arguments: ${describeArgs(Fields)}.`
          : '',
        Fields.length > 1 && WithValue
          ? `With a path value, arguments fill the rest: ${describeArgs(Fields.slice(1))}.`
          : '',
        Action.Note || '',
      ].filter(Boolean);
      Entries.push({
        Value: `${Method.ID}/${Action.ID}${First && WithValue ? `/${describeValueParam(First)}` : ''}`,
        Label: `${Method.Name} - ${Action.Label}`,
        ...(Notes.length ? { Note: Notes.join(' ') } : {}),
      });
    }
  }
  return { Param: WithValue ? 'Method/ActionID/Value' : 'Method/ActionID', Entries };
}

export function RegisterMonitorRoutes(CreateRoute: CreateOSCRoute): void {
  CreateRoute(
    '/API/Monitor/:Slug/:Method/:ActionID',
    async (Req, Meta) =>
      runMonitorAction(Req.Slug ?? '', Req.Method ?? '', Req.ActionID ?? '', null, Meta?.Args),
    'Run a check action on a Monitor by its slug, method and action ID',
    monitorActionValues(false)
  );

  CreateRoute(
    '/API/Monitor/:Slug/:Method/:ActionID/:Value',
    async (Req, Meta) =>
      runMonitorAction(
        Req.Slug ?? '',
        Req.Method ?? '',
        Req.ActionID ?? '',
        Req.Value ?? '',
        Meta?.Args
      ),
    'Run a check action that takes a value (e.g. pjlink/input.set/31) on a Monitor',
    monitorActionValues(true)
  );
}
