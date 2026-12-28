// SettingsManager
// - Loads default settings and merges persisted overrides from DB (or, for
//   install-scoped settings, from the install-level store)
// - Coerces types on read/write to keep a consistent shape across the app
// - Emits 'SettingsUpdated' and optional per-setting events on change
import { PASSCODE_RULE, ReadPasscode } from '../../common/passcode';
import { CreateLogger } from '../Logger';
import { SHUTDOWN_SETTING_KEY } from '../Config/constants';
import { DefaultSettings, Groups } from './DefaultSettings';
import type { Setting, SettingDefinition, SettingGroup, SettingValue } from '@showtrak/protocol';
import type { SettingRow } from '../DB/rows';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as DB } from '../DB';
import { CreateSettingsRepository } from '../DB/repositories/settings';
import { CreateInstallSettingsStore } from './install-settings';
import { RecordEdit } from '../AuditLog/edits';
import { Line, Value as AuditValue } from '../AuditLog/message';
import { FormatValue } from '../AuditLog/diff';
import { CurrentAuditSource } from '../AuditLog/source';
import { AuditStep, Seconds } from '../Shared/audit-names';

const Logger = CreateLogger('Settings');

// Install settings that start differently in an installation that is older than the
// setting: what used to work goes on working there.
const EXISTING_INSTALLATION_VALUES: Record<string, SettingValue> = {
  [SHUTDOWN_SETTING_KEY]: true,
};

// Secrets whose values must never reach a log line: the log file is what an
// operator sends back when asked, and the log console streams to the Web UI.
// PASSWORD-typed settings are secret by definition; these two are typed STRING
// because the settings modal shows them in the clear on purpose.
const SECRET_SETTING_KEYS = new Set(['WEBUI_PASSWORD', 'SDK_API_KEY']);

const SettingsRepo = CreateSettingsRepository(DB);
const InstallSettingsStore = CreateInstallSettingsStore();

// Install-scoped settings persist outside the show file; everything else is
// stored in the open show's database.
function StoreFor(Setting: { Scope?: SettingDefinition['Scope'] | null }) {
  return Setting.Scope === 'INSTALL' ? InstallSettingsStore : SettingsRepo;
}

// The runtime, cached representation of a single setting is the protocol's
// Setting: it is what the renderer receives (GetSettings, UpdateSettings).

interface SettingsManagerShape {
  Initialized: boolean;
  Initializing: Promise<void> | null;
  Init(): Promise<void>;
  GetGroups(): Promise<SettingGroup[]>;
  GetAll(): Promise<Setting[]>;
  GetValue(Key: string): Promise<SettingValue | null>;
  Get(Key: string): Promise<Setting | undefined>;
  Set(Key: string, Value: unknown): Promise<[string | null, Setting | null]>;
  Reload(): Promise<void>;
  /** What the operator is to be told about the installation's settings file, once. */
  TakeNotice(): string | null;
}

// In-memory cache keyed by setting.Key -> setting object
const Settings = new Map<string, Setting>();

// The install-scoped values in force when another show was opened. That show has
// no say in them, not even while the install store cannot be read or has not
// been written yet.
const InForce = new Map<string, SettingValue>();

// Clamp an integer into a setting's optional [Min, Max] bounds.
function ClampInteger(
  Setting: { Min?: number | null; Max?: number | null },
  Value: number
): number {
  let Result = Value;
  if (typeof Setting.Min === 'number' && Number.isFinite(Setting.Min) && Result < Setting.Min) {
    Result = Setting.Min;
  }
  if (typeof Setting.Max === 'number' && Number.isFinite(Setting.Max) && Result > Setting.Max) {
    Result = Setting.Max;
  }
  return Result;
}

function SettingValueText(Setting: Setting, Value: SettingValue): string | null {
  const Text = FormatValue(Value);
  if (Text === null || !Setting.Unit || typeof Value !== 'number') return Text;
  if (Setting.Unit === 's') return Seconds(Value);
  return Setting.Unit === '%' ? `${Text}%` : `${Text} ${Setting.Unit}`;
}

// A change made from a surface (Desktop, Web UI, SDK, etc.). One with no surface is
// ShowTrak's own doing (generating the SDK key on first start), not an edit.
function RecordSettingChange(Setting: Setting, Previous: SettingValue, IsSecret: boolean) {
  if (!CurrentAuditSource()) return Promise.resolve();
  return AuditStep(() =>
    RecordEdit({
      EntityType: 'system',
      EntityID: null,
      Summary: Line('Changed setting ', AuditValue(Setting.Title || Setting.Key)),
      Changes: [
        IsSecret
          ? { Field: Setting.Title || Setting.Key, From: null, To: 'Changed' }
          : {
              Field: Setting.Title || Setting.Key,
              From: SettingValueText(Setting, Previous),
              To: SettingValueText(Setting, Setting.Value),
            },
      ],
    })
  );
}

// Coerce a persisted or incoming value to the setting's declared type, so
// stored strings/ints map to the declared Type and out-of-range or unknown
// values fall back to the default. Shared by the load (Init) and write (Set)
// paths so the two can never disagree about what a value means.
function CoerceValue(
  Setting: {
    Type: SettingDefinition['Type'];
    DefaultValue: SettingValue;
    Options?: string[] | null;
    Min?: number | null;
    Max?: number | null;
  },
  val: unknown
): SettingValue {
  switch (Setting.Type) {
    case 'BOOLEAN': {
      if (typeof val === 'boolean') return val;
      if (val === 1 || val === '1' || val === 'true') return true;
      if (val === 0 || val === '0' || val === 'false') return false;
      return !!val;
    }
    case 'INTEGER':
    case 'SLIDER': {
      if (val === null || val === undefined || val === '') return Setting.DefaultValue;
      const n = parseInt(val as string, 10);
      return isNaN(n) ? Setting.DefaultValue : ClampInteger(Setting, n);
    }
    case 'STRING':
    case 'PASSWORD': {
      return val == null ? '' : String(val);
    }
    case 'OPTION': {
      if (Setting.Options && Array.isArray(Setting.Options)) {
        return typeof val === 'string' && Setting.Options.includes(val)
          ? val
          : Setting.DefaultValue;
      }
      return val as SettingValue;
    }
    default: {
      return val as SettingValue;
    }
  }
}

// Index persisted rows by key.
function ByKey(Rows: SettingRow[] | null): Map<string, SettingRow> {
  const Index = new Map<string, SettingRow>();
  for (const Row of Rows || []) {
    if (Row && typeof Row.Key === 'string') Index.set(Row.Key, Row);
  }
  return Index;
}

function ApplySettingRules(
  Setting: { Key?: string } | null | undefined,
  Value: unknown
): [string | null, SettingValue] {
  if (!Setting || !Setting.Key) return [null, Value as SettingValue];

  if (Setting.Key === 'WEBUI_PASSWORD') {
    const { Passcode, Valid } = ReadPasscode(Value);
    return Valid ? [null, Passcode] : [PASSCODE_RULE, ''];
  }

  return [null, Value as SettingValue];
}

const Manager: SettingsManagerShape = {
  Initialized: false,
  Initializing: null,

  async Init(): Promise<void> {
    if (Manager.Initialized) return;
    if (Manager.Initializing) {
      await Manager.Initializing;
      return;
    }

    Manager.Initializing = (async () => {
      if (typeof DB.Ready === 'function') {
        await DB.Ready();
      }

      // Every persisted value in one read per store: a single SELECT of the
      // show's Settings table and a single read of the install store, rather
      // than a query (or a file read and parse) per setting.
      const [ShowErr, ShowRows] = await SettingsRepo.GetAll();
      if (ShowErr) throw ShowErr;
      const [InstallErr, InstallRows] = await InstallSettingsStore.GetAll();
      if (InstallErr) throw InstallErr;
      const ShowValues = ByKey(ShowRows);
      const InstallValues = ByKey(InstallRows);
      // A ShowTrak Server that has run here before has stored something: the SDK
      // API key at least, which every start makes sure of.
      const IsNewInstallation = InstallValues.size === 0 && ShowValues.size === 0;
      const ExistingInstallationValue = (Key: string): SettingRow | null =>
        !IsNewInstallation && Object.hasOwn(EXISTING_INSTALLATION_VALUES, Key)
          ? { Key, Value: EXISTING_INSTALLATION_VALUES[Key] }
          : null;
      // Install-scoped settings adopted from the open show, written in one go.
      const Seeds: Record<string, unknown> = {};

      for (const Setting of DefaultSettings) {
        let ManualSetting =
          (Setting.Scope === 'INSTALL' ? InstallValues : ShowValues).get(Setting.Key) || null;

        // An install-scoped setting the install store has never seen used to be
        // stored per show file. Adopt the open show's value once (or the default)
        // and record it, so later show swaps never seed it again. The row in the
        // show file is left as it is: older versions still read it.
        if (Setting.Scope === 'INSTALL' && !ManualSetting) {
          const Current = InForce.get(Setting.Key);
          ManualSetting =
            Current === undefined
              ? ShowValues.get(Setting.Key) || ExistingInstallationValue(Setting.Key)
              : { Key: Setting.Key, Value: Current };
          Seeds[Setting.Key] = ManualSetting ? ManualSetting.Value : Setting.DefaultValue;
        }

        let EffectiveValue: SettingValue = ManualSetting
          ? CoerceValue(Setting, ManualSetting.Value)
          : Setting.DefaultValue;
        const [RuleErr, RuleValue] = ApplySettingRules(Setting, EffectiveValue);
        if (RuleErr) {
          EffectiveValue = Setting.DefaultValue;
        } else {
          EffectiveValue = RuleValue;
        }

        const NewSetting: Setting = {
          Group: Setting.Group,
          Key: Setting.Key,
          Title: Setting.Title,
          Description: Setting.Description,
          Type: Setting.Type,
          Value: EffectiveValue,
          isDefault: ManualSetting ? EffectiveValue === Setting.DefaultValue : true,
          DefaultValue: Setting.DefaultValue,
          OnUpdateEvent: Setting.OnUpdateEvent || null,
          Options: Setting.Options || null,
          Min: typeof Setting.Min === 'number' ? Setting.Min : null,
          Max: typeof Setting.Max === 'number' ? Setting.Max : null,
          Unit: Setting.Unit || null,
          Scope: Setting.Scope || null,
          ShowWhen: Setting.ShowWhen || null,
        };

        Settings.set(NewSetting.Key, NewSetting);

        // Avoid log spam during boot; enable if you need verbose setting audits.
      }

      if (Object.keys(Seeds).length > 0) {
        const [SeedErr] = await InstallSettingsStore.AddMissing(Seeds);
        if (SeedErr) {
          Logger.error(
            `Failed to migrate ${Object.keys(Seeds).join(', ')} to install settings:`,
            SeedErr
          );
        }
      }

      Manager.Initialized = true;
    })();

    try {
      await Manager.Initializing;
    } finally {
      Manager.Initializing = null;
    }
  },

  TakeNotice: () => InstallSettingsStore.TakeNotice(),

  async GetGroups(): Promise<SettingGroup[]> {
    return Groups;
  },

  // Return a snapshot array; callers shouldn't mutate entries in-place.
  async GetAll(): Promise<Setting[]> {
    if (!Manager.Initialized) await Manager.Init();
    return Array.from(Settings.values());
  },

  // Get just the setting.Value; returns null for unknown keys.
  async GetValue(Key: string): Promise<SettingValue | null> {
    if (!Manager.Initialized) await Manager.Init();
    const Setting = Settings.get(Key);
    if (!Setting) return null;
    return Setting.Value;
  },

  async Get(Key: string): Promise<Setting | undefined> {
    if (!Manager.Initialized) await Manager.Init();
    return Settings.get(Key);
  },

  // Persist a change with strict type coercion and broadcast change events.
  async Set(Key: string, Value: unknown): Promise<[string | null, Setting | null]> {
    if (!Manager.Initialized) await Manager.Init();

    const Setting = Settings.get(Key);
    if (!Setting) return ['Invalid Setting Key', null];

    const CoercedValue = CoerceValue(Setting, Value);

    const [RuleErr, NormalizedValue] = ApplySettingRules(Setting, CoercedValue);
    if (RuleErr) return [RuleErr, null];

    if (Setting.Value === NormalizedValue) return [null, Setting];

    const Previous = Setting.Value;
    Setting.Value = NormalizedValue;

    const [Err] = await StoreFor(Setting).Upsert(Key, Setting.Value);
    if (Err) {
      // Not saved, so not in force either: tried again, it is a change again.
      if (Setting.Value === NormalizedValue) Setting.Value = Previous;
      return ['Error updating setting', null];
    }

    Setting.isDefault = Setting.Value === Setting.DefaultValue;

    Settings.set(Key, Setting);

    const IsSecret = Setting.Type === 'PASSWORD' || SECRET_SETTING_KEYS.has(Key);
    Logger.log(`Setting ${Key} updated to ${IsSecret ? '(hidden)' : Value}`);
    await RecordSettingChange(Setting, Previous, IsSecret);

    BroadcastManager.emit('SettingsUpdated');

    // Fire optional feature-specific follow-up event (e.g., to start/stop services)
    if (Setting.OnUpdateEvent) BroadcastManager.emit(Setting.OnUpdateEvent);

    return [null, Setting];
  },

  // Rebuild in-memory settings cache from DB after external bulk writes.
  async Reload(): Promise<void> {
    for (const Setting of Settings.values()) {
      if (Setting.Scope === 'INSTALL') InForce.set(Setting.Key, Setting.Value);
    }
    Settings.clear();
    Manager.Initialized = false;
    Manager.Initializing = null;
    await Manager.Init();

    BroadcastManager.emit('SettingsUpdated');

    const Events = new Set<string>();
    for (const Setting of Settings.values()) {
      if (Setting && Setting.OnUpdateEvent) Events.add(Setting.OnUpdateEvent);
    }
    for (const EventName of Events) BroadcastManager.emit(EventName);
  },
};

Manager.Init().catch((Err) => {
  Logger.error('Failed to initialize settings manager:', Err);
});

export { Manager };
