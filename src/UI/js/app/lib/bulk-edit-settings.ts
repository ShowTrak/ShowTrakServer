// The settings a bulk edit offers, per kind of thing: which fields there are,
// what each target has now, and how a field becomes the server's update.
//
// Labels, limits and choices are those of the editors in the view modals. The
// drawing and the saving are elsewhere (../bulk-edit-form, ./bulk-edit-plan).
import type {
  ClientVariableView,
  ClientView,
  FreeKioskMetricCatalog,
  FreeKioskTerminalView,
  GroupView,
  MonitoringMethodView,
  MonitoringSettingField,
} from '@showtrak/protocol';
import {
  FailureThresholdLabel,
  FailureThresholdOptions,
  MAX_FAILURE_THRESHOLD,
} from '../monitoring-editor/failure-threshold';
import { PrefixField, type BulkField, type BulkFieldTarget } from './bulk-edit-fields';
import {
  BulkCheckName,
  BulkTargetName,
  type BulkCheck,
  type BulkTargets,
} from './bulk-edit-selection';
import {
  MAX_OFFLINE_GRACE_SECONDS,
  MIN_LAUNCH_DELAY_SECONDS,
  OfflineGraceLabel,
  OfflineGraceSummary,
} from './client-info-edit';

/** What the fields need besides the targets themselves. */
export interface BulkCatalogues {
  Groups: readonly GroupView[];
  Scripts: ReadonlyArray<{ ID: string; Name: string; Weight?: number }>;
  /** Null where the Preferences value cannot be read (the Web UI). */
  InheritedGrace: number | null;
  GlobalFailureThreshold: number;
  /** Per ShowTrak Client. */
  Variables: ReadonlyMap<string, readonly ClientVariableView[]>;
  Methods: readonly MonitoringMethodView[];
  FreeKiosk: FreeKioskMetricCatalog | null;
}

export interface BulkSection {
  Title: string;
  Fields: BulkField[];
}

const MIN_INTERVAL_SECONDS = 5;
const MAX_INTERVAL_SECONDS = 300;
const MAX_DEGRADED_THRESHOLD_MS = 600000;

export const ClientKey = (Client: { UUID: string }) => String(Client.UUID);
export const MonitorKey = (Monitor: { TargetID: number }) => `monitor:${Monitor.TargetID}`;
export const CheckKey = ({ Check }: BulkCheck) => `check:${Check.CheckID}`;
export const DummyKey = (Dummy: { UUID: string }) => `dummy:${Dummy.UUID}`;
export const KioskKey = (Kiosk: { UUID: string }) => `kiosk:${Kiosk.UUID}`;

const Seconds = (Milliseconds: number) => Number(Milliseconds) / 1000;
export const Milliseconds = (Value: unknown) => Math.round(Number(Value) * 1000);
/** A nullable number as the value of a select, whose empty choice is "default". */
const Choice = (Value: unknown) => (Value == null ? '' : String(Value));

function Define(ID: string, Label: string, Rest: Partial<MonitoringSettingField>) {
  return { Key: ID, Label, Type: 'string', ...Rest } as MonitoringSettingField;
}

function IntervalField(ID: string, Label: string): MonitoringSettingField {
  return Define(ID, `${Label} (seconds)`, {
    Type: 'number',
    Min: MIN_INTERVAL_SECONDS,
    Max: MAX_INTERVAL_SECONDS,
    Required: true,
  });
}

function ThresholdField(ID: string, Prefix: string, Inherited: number): MonitoringSettingField {
  return Define(ID, 'Failures Before Offline', {
    Type: 'select',
    Options: FailureThresholdOptions(Prefix, Inherited),
  });
}

function TargetsOf<T>(
  List: readonly T[],
  Key: (Item: T) => string,
  Name: (Item: T) => string,
  Value: (Item: T) => unknown
): BulkFieldTarget[] {
  return List.map((Item) => ({ Key: Key(Item), Name: Name(Item), Value: Value(Item) }));
}

// --- General ------------------------------------------------------------------

/** Everything that sits in a group: all but the checks, which sit in a monitor. */
function Grouped(Targets: BulkTargets): BulkFieldTarget[] {
  const Group = (Item: { GroupID?: number | null }) => Choice(Item.GroupID);
  return [
    ...TargetsOf(Targets.Clients, ClientKey, BulkTargetName, Group),
    ...TargetsOf(Targets.SdkClients, ClientKey, BulkTargetName, Group),
    ...TargetsOf(Targets.Monitors, MonitorKey, BulkTargetName, Group),
    ...TargetsOf(Targets.Dummies, DummyKey, BulkTargetName, Group),
    ...TargetsOf(Targets.Kiosks, KioskKey, BulkTargetName, Group),
  ];
}

export function GroupField(Targets: BulkTargets, Groups: readonly GroupView[]): BulkField | null {
  const Values = Grouped(Targets);
  if (!Values.length) return null;
  return {
    ID: 'GroupID',
    Field: Define('GroupID', 'Group', {
      Type: 'select',
      Options: [
        ...Groups.map((Group) => ({
          value: String(Group.GroupID),
          label: Group.Title || 'Unnamed Group',
        })),
        { value: '', label: 'No Group' },
      ],
    }),
    Targets: Values,
  };
}

// --- Clients ------------------------------------------------------------------

export function LaunchDelayOf(Client: ClientView): number {
  return Client.RunOnLaunchDelaySeconds ?? MIN_LAUNCH_DELAY_SECONDS;
}

export function ClientSections(Targets: BulkTargets, From: BulkCatalogues): BulkSection[] {
  const All = [...Targets.Clients, ...Targets.SdkClients];
  if (!All.length) return [];
  const Fields: BulkField[] = [
    {
      ID: 'Client_OfflineGrace',
      Field: Define('Client_OfflineGrace', 'Disconnect Grace Period', {
        Type: 'select',
        Options: [
          { value: '', label: OfflineGraceSummary(null, From.InheritedGrace) },
          ...Array.from({ length: MAX_OFFLINE_GRACE_SECONDS + 1 }, (_, n) => ({
            value: String(n),
            label: OfflineGraceLabel(n),
          })),
        ],
      }),
      Targets: TargetsOf(All, ClientKey, BulkTargetName, (Client) =>
        Choice(Client.OfflineGraceSeconds)
      ),
    },
  ];
  // An SDK client runs no scripts.
  if (Targets.Clients.length) {
    const Scripts = [...From.Scripts].sort(
      (A, B) => (A.Weight || 0) - (B.Weight || 0) || String(A.Name).localeCompare(String(B.Name))
    );
    // A delay only means something with a script to delay.
    const WithScript = Targets.Clients.filter((Client) => Client.RunOnLaunchScriptID);
    Fields.push(
      {
        ID: 'Client_LaunchScript',
        Field: Define('Client_LaunchScript', 'Run on Launch', {
          Type: 'select',
          Options: [
            { value: '', label: 'None' },
            ...Scripts.map((Script) => ({ value: Script.ID, label: Script.Name })),
          ],
        }),
        Targets: TargetsOf(Targets.Clients, ClientKey, BulkTargetName, (Client) =>
          Choice(Client.RunOnLaunchScriptID)
        ),
      },
      {
        ID: 'Client_LaunchDelay',
        Field: Define('Client_LaunchDelay', 'Launch Delay (seconds)', {
          Type: 'number',
          Min: MIN_LAUNCH_DELAY_SECONDS,
          Required: true,
          VisibleWhen: { Key: 'Client_LaunchScript', In: Scripts.map((Script) => Script.ID) },
        }),
        Targets: TargetsOf(
          WithScript.length ? WithScript : Targets.Clients,
          ClientKey,
          BulkTargetName,
          LaunchDelayOf
        ),
      }
    );
  }
  return [{ Title: 'Clients', Fields }];
}

/** One field per show variable. Empty means the variable's default value. */
export function VariableSections(Targets: BulkTargets, From: BulkCatalogues): BulkSection[] {
  const ByID = new Map<number, ClientVariableView>();
  for (const Client of Targets.Clients) {
    for (const Variable of From.Variables.get(Client.UUID) || []) {
      if (!ByID.has(Variable.VariableID)) ByID.set(Variable.VariableID, Variable);
    }
  }
  if (!ByID.size) return [];
  const Fields = [...ByID.values()].map((Variable): BulkField => {
    const ID = `Var_${Variable.VariableID}`;
    return {
      ID,
      Field: Define(ID, Variable.EnvironmentKey, {}),
      Targets: TargetsOf(
        Targets.Clients.filter((Client) => From.Variables.has(Client.UUID)),
        ClientKey,
        BulkTargetName,
        (Client) =>
          From.Variables.get(Client.UUID)?.find((Entry) => Entry.VariableID === Variable.VariableID)
            ?.Value ?? ''
      ),
      Hint: Variable.DefaultValue ? `Default: ${Variable.DefaultValue}` : 'No default value',
      ResetLabel: 'Reset to Default',
    };
  });
  return [{ Title: 'Variables', Fields }];
}

// --- Monitors and checks --------------------------------------------------------

export function MonitorSections(Targets: BulkTargets, From: BulkCatalogues): BulkSection[] {
  if (!Targets.Monitors.length) return [];
  return [
    {
      Title: 'Monitors',
      Fields: [
        {
          ID: 'Monitor_Interval',
          Field: IntervalField('Monitor_Interval', 'Check Interval'),
          Targets: TargetsOf(Targets.Monitors, MonitorKey, BulkTargetName, (Monitor) =>
            Seconds(Monitor.Interval)
          ),
        },
        {
          ID: 'Monitor_FailureThreshold',
          Field: ThresholdField('Monitor_FailureThreshold', 'Default', From.GlobalFailureThreshold),
          Targets: TargetsOf(Targets.Monitors, MonitorKey, BulkTargetName, (Monitor) =>
            Choice(Monitor.FailureThreshold)
          ),
        },
      ],
    },
  ];
}

export interface CheckType {
  Method: string;
  Name: string;
  Count: number;
}

/** The kinds of check among the targets, by name. */
export function CheckTypes(Targets: BulkTargets, From: BulkCatalogues): CheckType[] {
  const Counts = new Map<string, number>();
  for (const { Check } of Targets.Checks) {
    Counts.set(Check.Method, (Counts.get(Check.Method) || 0) + 1);
  }
  return [...Counts]
    .map(([Method, Count]) => ({
      Method,
      Name: From.Methods.find((Entry) => Entry.ID === Method)?.Name || Method,
      Count,
    }))
    .sort((A, B) => A.Name.localeCompare(B.Name));
}

/**
 * The fields of the checks of one type, or (Method null) those every type has.
 * A single type among the targets is that type without being asked.
 */
export function CheckSections(
  Targets: BulkTargets,
  From: BulkCatalogues,
  Method: string | null
): BulkSection[] {
  const Types = CheckTypes(Targets, From);
  const Only = Method ?? (Types.length === 1 ? Types[0]!.Method : null);
  const Checks = Only
    ? Targets.Checks.filter(({ Check }) => Check.Method === Only)
    : Targets.Checks;
  if (!Checks.length) return [];
  const MethodOf = (ID: string) => From.Methods.find((Entry) => Entry.ID === ID);
  const Fields: BulkField[] = [];
  const Add = (
    Field: MonitoringSettingField,
    On: BulkCheck[],
    Value: (Of: BulkCheck) => unknown
  ) => {
    if (On.length) {
      Fields.push({
        ID: Field.Key,
        Field,
        Targets: TargetsOf(On, CheckKey, BulkCheckName, Value),
        Noun: 'check',
      });
    }
  };
  Add(
    Define('Check_Address', 'IP / Hostname / Domain', { Required: true }),
    Checks.filter(({ Check }) => MethodOf(Check.Method)?.UsesAddress !== false),
    ({ Check }) => Check.Address || ''
  );
  const Settings = Only ? MethodOf(Only)?.Settings || [] : [];
  for (const Setting of Settings) {
    Add(PrefixField('CheckSetting_', Setting), Checks, ({ Check }) => {
      const Value = (Check.Settings || {})[Setting.Key];
      return Value === undefined ? (Setting.Default ?? null) : Value;
    });
  }
  Add(
    Define('Check_FailureThreshold', 'Failures Before Offline', {
      Type: 'select',
      Options: [
        { value: '', label: 'Same as monitor' },
        ...Array.from({ length: MAX_FAILURE_THRESHOLD }, (_, n) => ({
          value: String(n + 1),
          label: FailureThresholdLabel(n + 1),
        })),
      ],
    }),
    Checks,
    ({ Check }) => Choice(Check.FailureThreshold)
  );
  Add(
    Define('Check_DegradedThreshold', 'Degraded Threshold (ms, 0 = off)', {
      Type: 'number',
      Min: 0,
      Max: MAX_DEGRADED_THRESHOLD_MS,
      Required: true,
    }),
    Checks.filter(({ Check }) => MethodOf(Check.Method)?.SupportsLatencyThreshold !== false),
    ({ Check }) => Number(Check.DegradedThresholdMs) || 0
  );
  return [{ Title: 'Checks', Fields }];
}

// --- FreeKiosk -------------------------------------------------------------------

/** In front of a terminal setting's own key, in a field's ID. */
export const KIOSK_SETTING_PREFIX = 'KioskSetting_';

/** The section of the terminal's own configuration (its display mode). */
const SETUP_SECTION = 'Setup';

function KioskSettingField(
  Kiosks: readonly FreeKioskTerminalView[],
  Setting: MonitoringSettingField
): BulkField {
  const Field = PrefixField(KIOSK_SETTING_PREFIX, Setting);
  return {
    ID: Field.Key,
    Field,
    Targets: TargetsOf(Kiosks, KioskKey, BulkTargetName, (Kiosk) => {
      const Value = (Kiosk.Settings || {})[Setting.Key];
      return Value === undefined ? (Setting.Default ?? null) : Value;
    }),
  };
}

export function KioskSections(Targets: BulkTargets, From: BulkCatalogues): BulkSection[] {
  const Kiosks = Targets.Kiosks;
  if (!Kiosks.length) return [];
  const On = (Value: (Kiosk: FreeKioskTerminalView) => unknown) =>
    TargetsOf(Kiosks, KioskKey, BulkTargetName, Value);
  const Threshold = ThresholdField('FailureThreshold', 'Default', From.GlobalFailureThreshold);
  const Fields: BulkField[] = [
    {
      ID: 'Kiosk_Port',
      Field: Define('Kiosk_Port', 'Port', { Type: 'number', Min: 1, Max: 65535, Required: true }),
      Targets: On((Kiosk) => Kiosk.Port),
    },
    {
      // The stored key is never sent here, so this can only set a new one.
      ID: 'Kiosk_ApiKey',
      Field: Define('Kiosk_ApiKey', 'New API key', { Sensitive: true }),
      Targets: On(() => ''),
      Hint: 'Leave empty to keep the API key each terminal has.',
    },
    {
      ID: 'Kiosk_Interval',
      Field: IntervalField('Kiosk_Interval', 'Poll Interval'),
      Targets: On((Kiosk) => Seconds(Kiosk.Interval)),
    },
    {
      ID: 'Kiosk_Timeout',
      Field: Define('Kiosk_Timeout', 'Request Timeout (seconds)', {
        Type: 'number',
        Min: 1,
        Max: 30,
        Required: true,
      }),
      Targets: On((Kiosk) => Seconds(Kiosk.TimeoutMs)),
    },
    {
      ID: `${KIOSK_SETTING_PREFIX}FailureThreshold`,
      Field: { ...Threshold, Key: `${KIOSK_SETTING_PREFIX}FailureThreshold` },
      Targets: On((Kiosk) => Choice((Kiosk.Settings || {}).FailureThreshold)),
    },
  ];
  for (const Setting of From.FreeKiosk?.AlarmFields || []) {
    if (Setting.MetricSection === SETUP_SECTION) Fields.push(KioskSettingField(Kiosks, Setting));
  }
  return [{ Title: 'FreeKiosk', Fields }];
}

/** What the terminals monitor, one section per part of the device. */
export function KioskMonitoringSections(Targets: BulkTargets, From: BulkCatalogues): BulkSection[] {
  if (!Targets.Kiosks.length || !From.FreeKiosk) return [];
  const { Groups, AlarmFields } = From.FreeKiosk;
  return Groups.map((Group) => ({
    Title: Group.Label,
    Fields: AlarmFields.filter((Setting) => Setting.MetricSection === Group.Key).map((Setting) =>
      KioskSettingField(Targets.Kiosks, Setting)
    ),
  })).filter((Section) => Section.Fields.length > 0);
}

// --- Dummy clients ----------------------------------------------------------------

export function DummySections(Targets: BulkTargets): BulkSection[] {
  if (!Targets.Dummies.length) return [];
  return [
    {
      Title: 'Dummy Clients',
      Fields: [
        {
          ID: 'Dummy_Interval',
          Field: IntervalField('Dummy_Interval', 'Heartbeat Interval'),
          Targets: TargetsOf(Targets.Dummies, DummyKey, BulkTargetName, (Dummy) =>
            Seconds(Dummy.Interval)
          ),
        },
      ],
    },
  ];
}
