import { contextBridge, ipcRenderer } from 'electron';
import type {
  ClientView,
  ExecutionOutputView,
  GroupView,
  OSCBulkActionType,
  ResultTuple,
  SettingGroupView,
  SettingView,
  ShowTrakAPI,
  USBDevice,
} from '@showtrak/protocol';
import type { ShowOpenedAPI } from './common/show-opened';
import type { NewKeyAPI } from './common/key-change';
import type { InvokeChannel, SendChannel, SubscribeChannel } from './Modules/IPCRegistry/channels';

// Compile-time exhaustiveness helper: instantiating it with a non-never type
// (a registry channel missing from an inline list) fails the build.
type AssertAllChannelsListed<T extends never> = T;

// NOTE: This file is a SANDBOXED preload script. Its `require` can only resolve
// Electron built-ins, NOT local files, so the channel allowlists are inlined here.
// src/Modules/IPCRegistry/channels remains the single source of truth and drift is a
// COMPILE error: `satisfies` rejects an entry that is not in the registry, and the
// `_Missing*Channels` aliases a registry channel that is missing from these lists.
// test/ipc-channel-registry.test.js re-checks the same at runtime.
const INVOKE_CHANNEL_LIST = [
  'OpenDiscordInviteLinkInBrowser',
  'OpenShowTrakWebsiteInBrowser',
  'OpenShowTrakGithubInBrowser',
  'OpenNpmPackageInBrowser',
  'OpenExternalUrl',
  'GetProjectDependencies',
  'GetLicense',
  'Config:Get',
  'WebUI:GetAddresses',
  'Settings:Get',
  'AdoptDevice',
  'CheckForUpdatesOnClient',
  'UpdateManager:GetStatus',
  'UpdateManager:GetReleases',
  'UpdateManager:DownloadRelease',
  'UpdateManager:DeployRelease',
  'Loaded',
  'Shutdown',
  'GetClient',
  'GetClientHistory',
  'GetStatusHistoryOverview',
  'GetClientApplicationHistory',
  'GetClientUSBHistory',
  'GetClientDisplayHistory',
  'GetClientAudioHistory',
  'GetClientNetworkHistory',
  'GetClientStorageHistory',
  'GetClientServiceHistory',
  'GetClientServices',
  'GetClientVitalsHistory',
  'GetClientSystemCheckHistory',
  'GetAllGroups',
  'CreateGroup',
  'RenameGroup',
  'DeleteGroup',
  'Groups:SetOrder',
  'Groups:SetFullWidth',
  'Groups:SetColumnSpan',
  'Groups:SetColour',
  'Groups:SetKeyBind',
  'Groups:SetSlug',
  'OpenLogsFolder',
  'OpenScriptsFolder',
  'OpenBackupsFolder',
  'Show:New',
  'Show:Save',
  'Show:SaveAs',
  'ServerIdentity:GetState',
  'ServerIdentity:Export',
  'ServerIdentity:PickImport',
  'ServerIdentity:TakeRequested',
  'ServerIdentity:Import',
  'ServerIdentity:CancelImport',
  'ServerIdentity:Restart',
  'Show:Open',
  'Show:GetCurrentFile',
  'Show:HasUnsavedData',
  'Show:EnsureFileExists',
  'Show:StartEmpty',
  'Show:GetReadOnlyFile',
  'Show:CheckUpgrade',
  'Show:ResolveUpgrade',
  'Show:OpenRequested',
  'SetGroupOrder',
  'Mode:Get',
  'Mode:Set',
  'SetSetting',
  'WakeOnLan',
  'UpdateClient',
  'MarkClientUSBDeviceCritical',
  'RemoveClientUSBDeviceCritical',
  'MarkClientUSBNameCritical',
  'RemoveClientUSBNameCritical',
  'MarkClientApplicationCritical',
  'RemoveClientApplicationCritical',
  'MarkClientDisplayCritical',
  'RemoveClientDisplayCritical',
  'MarkClientAudioDeviceCritical',
  'RemoveClientAudioDeviceCritical',
  'MarkClientNetworkInterfaceCritical',
  'RemoveClientNetworkInterfaceCritical',
  'MarkClientStorageVolumeCritical',
  'RemoveClientStorageVolumeCritical',
  'MarkClientServiceCritical',
  'RemoveClientServiceCritical',
  'MarkClientSystemCheck',
  'RemoveClientSystemCheck',
  'SetClientAudioLevel',
  'ControlClientService',
  'ControlClientApplication',
  'AddClientMacAddress',
  'RemoveClientMacAddress',
  'IdentifyClient',
  'StopIdentifyingClient',
  'ResetClientEncryptionKey',
  'DismissNewClientKey',
  'ExecuteScript',
  'TriggerIntegratedEvent',
  'Scripts:ClearSettledExecutions',
  'Scripts:RetryExecutions',
  'Scripts:GetExecutionOutput',
  'UnadoptClient',
  'ReplaceClient',
  'CreateUnassignedClients',
  'DeleteScripts',
  'UpdateScripts',
  'Scripts:GetManagerList',
  'Scripts:GetConfig',
  'Scripts:SaveConfig',
  'Scripts:GetWhitelist',
  'Scripts:SetWhitelist',
  'Scripts:SetOrder',
  'Scripts:Delete',
  'Scripts:Create',
  'Scripts:GetSampleList',
  'Scripts:RefreshSamples',
  'Scripts:CreateFromTemplate',
  'Scripts:OpenFolder',
  'Scripts:OpenFile',
  'Scripts:RunLocalFile',
  'AppUpdate:Check',
  'AppUpdate:Install',
  'GetMonitoringMethods',
  'GetAllMonitoringTargets',
  'GetMonitoringTarget',
  'GetMonitoringCheckHistory',
  'GetMonitoringCheckDebug',
  'RunMonitoringCheckNow',
  'RunAllMonitoringChecksNow',
  'RunMonitoringAction',
  'GetMonitoringActionFavourites',
  'SetMonitoringActionFavourite',
  'GetDummyClientHistory',
  'CreateMonitoringTarget',
  'UpdateMonitoringTarget',
  'DeleteMonitoringTarget',
  'MoveMonitoringCheck',
  'GetAllDummyClients',
  'GetDummyClient',
  'GenerateDummyClientDefaults',
  'CreateDummyClient',
  'UpdateDummyClient',
  'DeleteDummyClient',
  'ResetDummyClientToIdle',
  'NetworkDiscovery:Start',
  'NetworkDiscovery:Stop',
  'GetAlertTriggers',
  'GetAlertActionTypes',
  'GetAllAlertRules',
  'GetAlertRule',
  'CreateAlertRule',
  'UpdateAlertRule',
  'DeleteAlertRule',
  'SetAlertRuleEnabled',
  'AlertActionsEnabled:Get',
  'AlertActionsEnabled:Set',
  'Tags:GetAll',
  'Tags:Create',
  'Tags:SetSlug',
  'Tags:SetColour',
  'Tags:SetIcon',
  'Tags:SetDisplay',
  'Tags:SetScope',
  'Tags:SetOrder',
  'Tags:Delete',
  'Variables:GetAll',
  'Variables:Create',
  'Variables:SetKey',
  'Variables:SetDescription',
  'Variables:SetDefault',
  'Variables:SetExport',
  'Variables:Delete',
  'Variables:GetForClient',
  'Fog:GetStatus',
  'Fog:TestConnection',
  'Fog:GetHosts',
  'Fog:GetHostLink',
  'Fog:SetHostLink',
  'Fog:GetTaskTypes',
  'Fog:GetTasks',
  'Fog:ScheduleTask',
  'Fog:CancelTask',
  'Fog:ClearFinishedTasks',
  'Audio:GetAll',
  'Audio:GetData',
  'Audio:Select',
  'Audio:Import',
  'Audio:Update',
  'Audio:Delete',
  'Audio:OpenFolder',
  'FreeKiosk:GetMetrics',
  'FreeKiosk:GetCommands',
  'GetAllFreeKioskTerminals',
  'GetFreeKioskTerminal',
  'FreeKiosk:GetHistory',
  'GenerateFreeKioskTerminalDefaults',
  'CreateFreeKioskTerminal',
  'UpdateFreeKioskTerminal',
  'DeleteFreeKioskTerminal',
  'FreeKiosk:RunNow',
  'FreeKiosk:Command',
  'FreeKiosk:CaptureScreenshot',
  'FreeKiosk:CaptureCamera',
  'FreeKiosk:GetCameraList',
  'Remote:GetDevices',
  'Remote:RevokeDevice',
  'Remote:RevokeAllDevices',
  'Remote:IssuePairingCode',
  'Remote:ClearPairingCode',
  'LogConsole:Open',
  'LogConsole:Close',
  'Terminal:Open',
  'Terminal:Write',
  'Terminal:Resize',
  'Terminal:Ack',
  'Terminal:Close',
  'RemoteDesktop:Open',
  'RemoteDesktop:Close',
  'RemoteDesktop:SetControl',
  'RemoteDesktop:SetQuality',
  'RemoteDesktop:SecureAttention',
  'RemoteDesktop:PopOut',
  'RemoteDesktop:TakeOver',
  'RemoteDesktop:OpenWall',
  'RemoteDesktop:SetWall',
  'MonitorLiveLevels:Open',
  'MonitorLiveLevels:Close',
  'MonitorLiveLevels:Set',
  'MonitorTileLevels:Open',
  'MonitorTileLevels:Close',
  'RainbowMode:Get',
  'RainbowMode:Set',
  'AuditLog:Get',
] as const satisfies readonly InvokeChannel[];
type _MissingInvokeChannels = AssertAllChannelsListed<
  Exclude<InvokeChannel, (typeof INVOKE_CHANNEL_LIST)[number]>
>;
const INVOKE_CHANNELS = new Set<string>(INVOKE_CHANNEL_LIST);

const SUBSCRIBE_CHANNEL_LIST = [
  'AppMenuAction',
  'ModeUpdated',
  'AlertActionsUpdated',
  'OSCBulkAction',
  'PlaySound',
  'PlayCustomAudio',
  'Notify',
  'DebugTrafficEntry',
  'SetOSCList',
  'SetDevicesPendingAdoption',
  'SetFullClientList',
  'SetScriptList',
  'ClientUpdated',
  'ClientPatches',
  'UpdateScriptExecutions',
  'ShutdownRequested',
  'USBDeviceAdded',
  'USBDeviceRemoved',
  'UpdateSettings',
  'AppUpdate:Status',
  'SetFullMonitoringTargetList',
  'MonitoringTargetUpdated',
  'SetFullMonitoringActionFavouriteList',
  'SetFullDummyClientList',
  'DummyClientUpdated',
  'SetFullFreeKioskTerminalList',
  'FreeKioskTerminalUpdated',
  'NetworkDeviceScanEvent',
  'SetFullAlertRuleList',
  'SetTagList',
  'SetVariableList',
  'AlertTriggered',
  'CreateShowTrakAlert',
  'AudioAssetsUpdated',
  'UpdateManager:DownloadProgress',
  'ShowFileUpdated',
  'ShowFileReadOnly',
  'ShowOpened',
  'ShowOpenRequested',
  'ServerIdentityImportRequested',
  'MainWindowFullscreenChanged',
  'NetworkInterfacesChanged',
  'FogStatusUpdated',
  'SetFogTaskList',
  'LogConsole:Entries',
  'Terminal:Output',
  'Terminal:Exit',
  'RemoteDesktop:Frame',
  'RemoteDesktop:Event',
  'RemoteDesktop:Exit',
  'RemoteDesktop:Still',
  'MonitorLiveLevels:Frames',
  'MonitorTileLevels:Frames',
  'RainbowModeUpdated',
  'AuditLogAppended',
] as const satisfies readonly SubscribeChannel[];
type _MissingSubscribeChannels = AssertAllChannelsListed<
  Exclude<SubscribeChannel, (typeof SUBSCRIBE_CHANNEL_LIST)[number]>
>;
const SUBSCRIBE_CHANNELS = new Set<string>(SUBSCRIBE_CHANNEL_LIST);

// One-way, with no answer. Only ever named by the literals below, which `send`
// takes from the registry's type.
const send = (channel: SendChannel, ...args: unknown[]) => ipcRenderer.send(channel, ...args);

function invoke<T = unknown>(channel: InvokeChannel, ...args: unknown[]): Promise<T> {
  if (!INVOKE_CHANNELS.has(channel)) {
    throw new Error(`Blocked invoke channel: ${channel}`);
  }
  // The main process answers with the type the shared contract declares.
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
}

function subscribe<Args extends unknown[], Payload extends unknown[] = Args>(
  channel: SubscribeChannel,
  callback: (...args: Args) => void,
  mapper: (...payload: Payload) => Args = (...payload: Payload) => payload as unknown as Args
) {
  if (!SUBSCRIBE_CHANNELS.has(channel)) {
    throw new Error(`Blocked subscribe channel: ${channel}`);
  }
  if (typeof callback !== 'function') {
    throw new TypeError(`Callback for ${channel} must be a function`);
  }

  const handler = (_event: unknown, ...payload: unknown[]) => {
    callback(...mapper(...(payload as Payload)));
  };

  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const API: ShowTrakAPI & ShowOpenedAPI & NewKeyAPI = {
  OpenDiscordInviteLinkInBrowser: async () => invoke('OpenDiscordInviteLinkInBrowser'),
  OpenShowTrakWebsiteInBrowser: async () => invoke('OpenShowTrakWebsiteInBrowser'),
  OpenShowTrakGithubInBrowser: async () => invoke('OpenShowTrakGithubInBrowser'),
  OpenNpmPackageInBrowser: async (PackageName) => invoke('OpenNpmPackageInBrowser', PackageName),
  OpenExternalUrl: async (URL) => invoke('OpenExternalUrl', URL),
  GetProjectDependencies: async () => invoke('GetProjectDependencies'),
  GetLicense: async () => invoke('GetLicense'),
  GetConfig: async () => invoke('Config:Get'),
  GetWebUIAddresses: async () => invoke('WebUI:GetAddresses'),
  OnNetworkInterfacesChanged: (Callback) => subscribe('NetworkInterfacesChanged', Callback),
  GetSettings: async () => invoke('Settings:Get'),
  GetRemoteDevices: async () => invoke('Remote:GetDevices'),
  RevokeRemoteDevice: async (DeviceID) => invoke('Remote:RevokeDevice', DeviceID),
  RevokeAllRemoteDevices: async () => invoke('Remote:RevokeAllDevices'),
  IssueRemotePairingCode: async () => invoke('Remote:IssuePairingCode'),
  ClearRemotePairingCode: async () => invoke('Remote:ClearPairingCode'),
  AdoptDevice: async (UUID) => invoke('AdoptDevice', UUID),
  CheckForUpdatesOnClient: async (UUID) => invoke('CheckForUpdatesOnClient', UUID),
  GetUpdateManagerStatus: async () => invoke('UpdateManager:GetStatus'),
  GetUpdateManagerReleases: async () => invoke('UpdateManager:GetReleases'),
  DownloadUpdateManagerRelease: async (Tag) => invoke('UpdateManager:DownloadRelease', Tag),
  DeployUpdateManagerRelease: async (Tag, Targets, ConfirmPrerelease) =>
    invoke('UpdateManager:DeployRelease', Tag, Targets, ConfirmPrerelease === true),
  OnUpdateManagerDownloadProgress: (Callback) =>
    subscribe('UpdateManager:DownloadProgress', Callback),
  Loaded: () => invoke('Loaded'),
  Shutdown: async (Confirmed = false) => invoke('Shutdown', Confirmed),
  GetClient: async (UUID) => invoke('GetClient', UUID),
  GetClientHistory: async (UUID, WindowMs?: number) => invoke('GetClientHistory', UUID, WindowMs),
  GetStatusHistoryOverview: async (Expanded?: { Clients?: string[]; Kiosks?: string[] }) =>
    invoke('GetStatusHistoryOverview', Expanded),
  GetClientApplicationHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientApplicationHistory', UUID, WindowMs),
  GetClientUSBHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientUSBHistory', UUID, WindowMs),
  GetClientDisplayHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientDisplayHistory', UUID, WindowMs),
  GetClientAudioHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientAudioHistory', UUID, WindowMs),
  GetClientNetworkHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientNetworkHistory', UUID, WindowMs),
  GetClientStorageHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientStorageHistory', UUID, WindowMs),
  GetClientServiceHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientServiceHistory', UUID, WindowMs),
  GetClientServices: async (UUID) => invoke('GetClientServices', UUID),
  GetClientVitalsHistory: async (UUID) => invoke('GetClientVitalsHistory', UUID),
  GetClientSystemCheckHistory: async (UUID, WindowMs?: number) =>
    invoke('GetClientSystemCheckHistory', UUID, WindowMs),
  GetAllGroups: async () => invoke('GetAllGroups'),
  CreateGroup: async (Title) => invoke('CreateGroup', Title),
  RenameGroup: async (GroupID, Title) => invoke('RenameGroup', GroupID, Title),
  DeleteGroup: async (GroupID) => invoke('DeleteGroup', GroupID),
  SetGroupListOrder: async (OrderedGroupIDs) => invoke('Groups:SetOrder', OrderedGroupIDs),
  SetGroupFullWidth: async (GroupID, FullWidth) =>
    invoke('Groups:SetFullWidth', GroupID, FullWidth),
  SetGroupColumnSpan: async (GroupID, ColumnSpan) =>
    invoke('Groups:SetColumnSpan', GroupID, ColumnSpan),
  SetGroupColour: async (GroupID, Colour) => invoke('Groups:SetColour', GroupID, Colour),
  SetGroupKeyBind: async (GroupID, KeyBind) => invoke('Groups:SetKeyBind', GroupID, KeyBind),
  SetGroupSlug: async (GroupID, Slug) => invoke('Groups:SetSlug', GroupID, Slug),
  GetServerIdentityState: async () => invoke('ServerIdentity:GetState'),
  ExportServerIdentity: async () => invoke('ServerIdentity:Export'),
  PickServerIdentityImport: async () => invoke('ServerIdentity:PickImport'),
  ImportServerIdentity: async () => invoke('ServerIdentity:Import'),
  TakeRequestedServerIdentityImport: async () => invoke('ServerIdentity:TakeRequested'),
  OnServerIdentityImportRequested: (Callback) =>
    subscribe('ServerIdentityImportRequested', Callback),
  CancelServerIdentityImport: async () => invoke('ServerIdentity:CancelImport'),
  RestartForServerIdentity: async () => invoke('ServerIdentity:Restart'),
  OpenLogsFolder: async () => invoke('OpenLogsFolder'),
  OpenScriptsFolder: async () => invoke('OpenScriptsFolder'),
  OpenBackupsFolder: async () => invoke('OpenBackupsFolder'),
  NewShow: async () => invoke('Show:New'),
  SaveShow: async () => invoke('Show:Save'),
  SaveShowAs: async () => invoke('Show:SaveAs'),
  OpenShow: async () => invoke('Show:Open'),
  GetCurrentShowFile: async () => invoke('Show:GetCurrentFile'),
  HasUnsavedShowData: async () => invoke('Show:HasUnsavedData'),
  EnsureShowFileExists: async () => invoke('Show:EnsureFileExists'),
  StartEmptyShow: async () => invoke('Show:StartEmpty'),
  GetReadOnlyShowFile: async () => invoke('Show:GetReadOnlyFile'),
  OnShowFileReadOnly: (Callback) => subscribe('ShowFileReadOnly', Callback),
  CheckShowFileUpgrade: async () => invoke('Show:CheckUpgrade'),
  ResolveShowFileUpgrade: async (Accept) => invoke('Show:ResolveUpgrade', Accept),
  OnShowOpened: (Callback) => subscribe('ShowOpened', Callback),
  OnShowFileUpdated: (Callback) => subscribe('ShowFileUpdated', Callback),
  OpenRequestedShow: async () => invoke('Show:OpenRequested'),
  OnShowOpenRequested: (Callback) => subscribe('ShowOpenRequested', Callback),
  OnAppMenuAction: (Callback) => subscribe('AppMenuAction', Callback),
  OnWindowFullscreenChanged: (Callback) => subscribe('MainWindowFullscreenChanged', Callback),
  SetGroupOrder: async (GroupID, OrderedUUIDs) => invoke('SetGroupOrder', GroupID, OrderedUUIDs),
  // Application Mode API
  GetMode: async () => invoke('Mode:Get'),
  SetMode: async (Mode) => invoke('Mode:Set', Mode),
  OnModeUpdated: (Callback) => subscribe('ModeUpdated', Callback),
  OnAlertActionsUpdated: (Callback) => subscribe('AlertActionsUpdated', Callback),
  OSCBulkAction: (Callback) =>
    subscribe(
      'OSCBulkAction',
      Callback,
      (
        Type: OSCBulkActionType,
        Targets: string[],
        Args: string | null = null
      ): [OSCBulkActionType, string[], string | null] => [Type, Targets, Args]
    ),
  PlaySound: (Callback) => subscribe('PlaySound', Callback),
  Notify: (Callback) =>
    subscribe(
      'Notify',
      Callback,
      (Message: string, Type: string, Duration: number): [string, string, number] => [
        Message,
        Type,
        Duration,
      ]
    ),
  DebugTrafficEntry: (Callback) => subscribe('DebugTrafficEntry', Callback),
  SetOSCList: (Callback) => subscribe('SetOSCList', Callback),
  SetDevicesPendingAdoption: (Callback) => subscribe('SetDevicesPendingAdoption', Callback),
  SetFullClientList: (Callback) =>
    subscribe(
      'SetFullClientList',
      Callback,
      (Clients: ClientView[], Groups: GroupView[]): [ClientView[], GroupView[]] => [Clients, Groups]
    ),
  SetScriptList: (Callback) => subscribe('SetScriptList', Callback),
  ClientUpdated: (Callback) => subscribe('ClientUpdated', Callback),
  ClientPatches: (Callback) => subscribe('ClientPatches', Callback),
  UpdateScriptExecutions: (Callback) => subscribe('UpdateScriptExecutions', Callback),
  ShutdownRequested: (Callback) => subscribe('ShutdownRequested', Callback, (): [] => []),
  USBDeviceAdded: (Callback) =>
    subscribe(
      'USBDeviceAdded',
      Callback,
      (Client: ClientView, Device: USBDevice): [ClientView, USBDevice] => [Client, Device]
    ),
  USBDeviceRemoved: (Callback) =>
    subscribe(
      'USBDeviceRemoved',
      Callback,
      (Client: ClientView, Device: USBDevice): [ClientView, USBDevice] => [Client, Device]
    ),
  UpdateSettings: (Callback) =>
    subscribe(
      'UpdateSettings',
      Callback,
      (
        Settings: SettingView[],
        SettingsGroups: SettingGroupView[]
      ): [SettingView[], SettingGroupView[]] => [Settings, SettingsGroups]
    ),
  SetSetting: async (Key, Value) => invoke('SetSetting', Key, Value),
  WakeOnLan: async (Targets) => invoke('WakeOnLan', Targets),
  IdentifyClient: async (UUID) => invoke('IdentifyClient', UUID),
  StopIdentifyingClient: async (UUID) => invoke('StopIdentifyingClient', UUID),
  ResetClientEncryptionKey: async (UUID) => invoke('ResetClientEncryptionKey', UUID),
  DismissNewClientKey: async (UUID) => invoke('DismissNewClientKey', UUID),
  UpdateClient: async (UUID, Data) => invoke('UpdateClient', UUID, Data),
  MarkClientUSBDeviceCritical: async (UUID, Device) =>
    invoke('MarkClientUSBDeviceCritical', UUID, Device),
  RemoveClientUSBDeviceCritical: async (UUID, SerialNumber) =>
    invoke('RemoveClientUSBDeviceCritical', UUID, SerialNumber),
  MarkClientUSBNameCritical: async (UUID, Device) =>
    invoke('MarkClientUSBNameCritical', UUID, Device),
  RemoveClientUSBNameCritical: async (UUID, Device) =>
    invoke('RemoveClientUSBNameCritical', UUID, Device),
  MarkClientApplicationCritical: async (UUID, Application) =>
    invoke('MarkClientApplicationCritical', UUID, Application),
  RemoveClientApplicationCritical: async (UUID, ApplicationName) =>
    invoke('RemoveClientApplicationCritical', UUID, ApplicationName),
  MarkClientDisplayCritical: async (UUID, Display) =>
    invoke('MarkClientDisplayCritical', UUID, Display),
  RemoveClientDisplayCritical: async (UUID, DisplayID) =>
    invoke('RemoveClientDisplayCritical', UUID, DisplayID),
  MarkClientAudioDeviceCritical: async (UUID, Device) =>
    invoke('MarkClientAudioDeviceCritical', UUID, Device),
  RemoveClientAudioDeviceCritical: async (UUID, EndpointID) =>
    invoke('RemoveClientAudioDeviceCritical', UUID, EndpointID),
  MarkClientNetworkInterfaceCritical: async (UUID, Interface) =>
    invoke('MarkClientNetworkInterfaceCritical', UUID, Interface),
  RemoveClientNetworkInterfaceCritical: async (UUID, Name) =>
    invoke('RemoveClientNetworkInterfaceCritical', UUID, Name),
  MarkClientStorageVolumeCritical: async (UUID, Volume) =>
    invoke('MarkClientStorageVolumeCritical', UUID, Volume),
  RemoveClientStorageVolumeCritical: async (UUID, MountPoint) =>
    invoke('RemoveClientStorageVolumeCritical', UUID, MountPoint),
  MarkClientServiceCritical: async (UUID, Service) =>
    invoke('MarkClientServiceCritical', UUID, Service),
  RemoveClientServiceCritical: async (UUID, Key) =>
    invoke('RemoveClientServiceCritical', UUID, Key),
  MarkClientSystemCheck: async (UUID, Check) => invoke('MarkClientSystemCheck', UUID, Check),
  RemoveClientSystemCheck: async (UUID, Key) => invoke('RemoveClientSystemCheck', UUID, Key),
  SetClientAudioLevel: async (UUID, Request) => invoke('SetClientAudioLevel', UUID, Request),
  ControlClientService: async (UUID, Request) => invoke('ControlClientService', UUID, Request),
  ControlClientApplication: async (UUID, Request) =>
    invoke('ControlClientApplication', UUID, Request),
  AddClientMacAddress: async (UUID, MacAddress) => invoke('AddClientMacAddress', UUID, MacAddress),
  RemoveClientMacAddress: async (UUID, MacAddress) =>
    invoke('RemoveClientMacAddress', UUID, MacAddress),
  ExecuteScript: async (Script, Targets, ResetList) =>
    invoke('ExecuteScript', Script, Targets, ResetList),
  TriggerIntegratedEvent: async (EventID, Targets) =>
    invoke('TriggerIntegratedEvent', EventID, Targets),
  ClearSettledScriptExecutions: async () => invoke('Scripts:ClearSettledExecutions'),
  RetryScriptExecutions: async (RequestIDs: string[]) =>
    invoke('Scripts:RetryExecutions', RequestIDs),
  GetScriptExecutionOutput: async (RequestID: string, AfterSeq: number) =>
    invoke('Scripts:GetExecutionOutput', RequestID, AfterSeq) as Promise<
      ResultTuple<ExecutionOutputView>
    >,
  UnadoptClient: async (UUID) => invoke('UnadoptClient', UUID),
  ReplaceClient: async (CurrentUUID, ReplacementUUID) =>
    invoke('ReplaceClient', CurrentUUID, ReplacementUUID),
  CreateUnassignedClients: async (Payload) => invoke('CreateUnassignedClients', Payload),
  DeleteScripts: async (List) => invoke('DeleteScripts', List),
  UpdateScripts: async (List) => invoke('UpdateScripts', List),
  // Script Manager (config editing)
  GetScriptManagerList: async () => invoke('Scripts:GetManagerList'),
  GetScriptConfig: async (ID) => invoke('Scripts:GetConfig', ID),
  SaveScriptConfig: async (ID, Fields) => invoke('Scripts:SaveConfig', ID, Fields),
  GetScriptWhitelist: async (ID) => invoke('Scripts:GetWhitelist', ID),
  SetScriptWhitelist: async (ID, Scope) => invoke('Scripts:SetWhitelist', ID, Scope),
  SetScriptOrder: async (OrderedIDs) => invoke('Scripts:SetOrder', OrderedIDs),
  DeleteScript: async (ID) => invoke('Scripts:Delete', ID),
  CreateScript: async () => invoke('Scripts:Create'),
  GetSampleScripts: async () => invoke('Scripts:GetSampleList'),
  RefreshSampleScripts: async () => invoke('Scripts:RefreshSamples'),
  CreateScriptFromTemplate: async (SampleID, DesiredID) =>
    invoke('Scripts:CreateFromTemplate', SampleID, DesiredID),
  OpenScriptFolder: async (ID) => invoke('Scripts:OpenFolder', ID),
  OpenScriptFile: async (ID, RelativeFilePath) => invoke('Scripts:OpenFile', ID, RelativeFilePath),
  RunScriptFileLocal: async (ID, RelativeFilePath) =>
    invoke('Scripts:RunLocalFile', ID, RelativeFilePath),
  // App update APIs
  CheckForAppUpdates: async () => invoke('AppUpdate:Check'),
  InstallAppUpdate: async () => invoke('AppUpdate:Install'),
  OnAppUpdateStatus: (cb) => subscribe('AppUpdate:Status', cb),
  // Monitoring Targets
  GetMonitoringMethods: async () => invoke('GetMonitoringMethods'),
  GetAllMonitoringTargets: async () => invoke('GetAllMonitoringTargets'),
  GetMonitoringTarget: async (TargetID) => invoke('GetMonitoringTarget', TargetID),
  GetMonitoringCheckHistory: async (CheckID, WindowMs?: number) =>
    invoke('GetMonitoringCheckHistory', CheckID, WindowMs),
  GetMonitoringCheckDebug: async (CheckID) => invoke('GetMonitoringCheckDebug', CheckID),
  RunMonitoringCheckNow: async (CheckID) => invoke('RunMonitoringCheckNow', CheckID),
  RunAllMonitoringChecksNow: async (TargetID) => invoke('RunAllMonitoringChecksNow', TargetID),
  CreateMonitoringTarget: async (Payload) => invoke('CreateMonitoringTarget', Payload),
  UpdateMonitoringTarget: async (TargetID, Payload) =>
    invoke('UpdateMonitoringTarget', TargetID, Payload),
  DeleteMonitoringTarget: async (TargetID) => invoke('DeleteMonitoringTarget', TargetID),
  MoveMonitoringCheck: async (CheckID, ToTargetID) =>
    invoke('MoveMonitoringCheck', CheckID, ToTargetID),
  SetFullMonitoringTargetList: (Callback) => subscribe('SetFullMonitoringTargetList', Callback),
  MonitoringTargetUpdated: (Callback) => subscribe('MonitoringTargetUpdated', Callback),
  RunMonitoringAction: async (TargetIDs, Method, ActionID, Params, CheckIDs) =>
    invoke('RunMonitoringAction', TargetIDs, Method, ActionID, Params, CheckIDs),
  GetMonitoringActionFavourites: async () => invoke('GetMonitoringActionFavourites'),
  SetMonitoringActionFavourite: async (Method, ActionID, Params, Favourite) =>
    invoke('SetMonitoringActionFavourite', Method, ActionID, Params, Favourite),
  SetFullMonitoringActionFavouriteList: (Callback) =>
    subscribe('SetFullMonitoringActionFavouriteList', Callback),
  // Dummy Clients
  GetAllDummyClients: async () => invoke('GetAllDummyClients'),
  GetDummyClient: async (UUID) => invoke('GetDummyClient', UUID),
  GetDummyClientHistory: async (UUID, WindowMs?: number) =>
    invoke('GetDummyClientHistory', UUID, WindowMs),
  GenerateDummyClientDefaults: async () => invoke('GenerateDummyClientDefaults'),
  CreateDummyClient: async (Payload) => invoke('CreateDummyClient', Payload),
  UpdateDummyClient: async (UUID, Payload) => invoke('UpdateDummyClient', UUID, Payload),
  DeleteDummyClient: async (UUID) => invoke('DeleteDummyClient', UUID),
  ResetDummyClientToIdle: async (UUID) => invoke('ResetDummyClientToIdle', UUID),
  SetFullDummyClientList: (Callback) => subscribe('SetFullDummyClientList', Callback),
  DummyClientUpdated: (Callback) => subscribe('DummyClientUpdated', Callback),
  // FreeKiosk Terminals
  GetFreeKioskMetrics: async () => invoke('FreeKiosk:GetMetrics'),
  GetFreeKioskCommands: async () => invoke('FreeKiosk:GetCommands'),
  GetAllFreeKioskTerminals: async () => invoke('GetAllFreeKioskTerminals'),
  GetFreeKioskTerminal: async (UUID) => invoke('GetFreeKioskTerminal', UUID),
  GetFreeKioskHistory: async (UUID, MetricKeys) => invoke('FreeKiosk:GetHistory', UUID, MetricKeys),
  GenerateFreeKioskTerminalDefaults: async () => invoke('GenerateFreeKioskTerminalDefaults'),
  CreateFreeKioskTerminal: async (Payload) => invoke('CreateFreeKioskTerminal', Payload),
  UpdateFreeKioskTerminal: async (UUID, Payload) =>
    invoke('UpdateFreeKioskTerminal', UUID, Payload),
  DeleteFreeKioskTerminal: async (UUID) => invoke('DeleteFreeKioskTerminal', UUID),
  RunFreeKioskTerminalsNow: async (UUIDs) => invoke('FreeKiosk:RunNow', UUIDs),
  SendFreeKioskCommand: async (UUIDs, Command, Params) =>
    invoke('FreeKiosk:Command', UUIDs, Command, Params),
  CaptureFreeKioskScreenshot: async (UUID) => invoke('FreeKiosk:CaptureScreenshot', UUID),
  CaptureFreeKioskCamera: async (UUID, Options) => invoke('FreeKiosk:CaptureCamera', UUID, Options),
  GetFreeKioskCameraList: async (UUID) => invoke('FreeKiosk:GetCameraList', UUID),
  SetFullFreeKioskTerminalList: (Callback) => subscribe('SetFullFreeKioskTerminalList', Callback),
  FreeKioskTerminalUpdated: (Callback) => subscribe('FreeKioskTerminalUpdated', Callback),
  StartNetworkDeviceScan: async (Options) => invoke('NetworkDiscovery:Start', Options),
  StopNetworkDeviceScan: async (ScanID) => invoke('NetworkDiscovery:Stop', ScanID),
  OnNetworkDeviceScanEvent: (Callback) => subscribe('NetworkDeviceScanEvent', Callback),
  // Alert Rules
  GetAlertTriggers: async () => invoke('GetAlertTriggers'),
  GetAlertActionTypes: async () => invoke('GetAlertActionTypes'),
  GetAllAlertRules: async () => invoke('GetAllAlertRules'),
  GetAlertRule: async (RuleID) => invoke('GetAlertRule', RuleID),
  CreateAlertRule: async (Payload) => invoke('CreateAlertRule', Payload),
  UpdateAlertRule: async (RuleID, Payload) => invoke('UpdateAlertRule', RuleID, Payload),
  DeleteAlertRule: async (RuleID) => invoke('DeleteAlertRule', RuleID),
  SetAlertRuleEnabled: async (RuleID, Enabled) => invoke('SetAlertRuleEnabled', RuleID, Enabled),
  GetAlertActionsEnabled: async () => invoke('AlertActionsEnabled:Get'),
  SetAlertActionsEnabled: async (Enabled) => invoke('AlertActionsEnabled:Set', Enabled),
  SetFullAlertRuleList: (Callback) => subscribe('SetFullAlertRuleList', Callback),
  AlertTriggered: (Callback) => subscribe('AlertTriggered', Callback),
  CreateShowTrakAlert: (Callback) => subscribe('CreateShowTrakAlert', Callback),
  // Tags
  GetAllTags: async () => invoke('Tags:GetAll'),
  CreateTag: async (Label) => invoke('Tags:Create', Label),
  SetTagSlug: async (TagID, Slug) => invoke('Tags:SetSlug', TagID, Slug),
  SetTagColour: async (TagID, Colour) => invoke('Tags:SetColour', TagID, Colour),
  SetTagIcon: async (TagID, Icon) => invoke('Tags:SetIcon', TagID, Icon),
  SetTagDisplay: async (TagID, Display) => invoke('Tags:SetDisplay', TagID, Display),
  SetTagScope: async (TagID, Scope) => invoke('Tags:SetScope', TagID, Scope),
  SetTagOrder: async (OrderedTagIDs) => invoke('Tags:SetOrder', OrderedTagIDs),
  DeleteTag: async (TagID) => invoke('Tags:Delete', TagID),
  OnSetTagList: (Callback) => subscribe('SetTagList', Callback),
  // Show Variables. Writing a client's overrides is not here; it rides the
  // UpdateClient payload as a `Variables` field so the editor saves in one go.
  GetAllVariables: async () => invoke('Variables:GetAll'),
  CreateVariable: async (Key) => invoke('Variables:Create', Key),
  SetVariableKey: async (VariableID, Key) => invoke('Variables:SetKey', VariableID, Key),
  SetVariableDescription: async (VariableID, Description) =>
    invoke('Variables:SetDescription', VariableID, Description),
  SetVariableDefault: async (VariableID, DefaultValue) =>
    invoke('Variables:SetDefault', VariableID, DefaultValue),
  SetVariableExport: async (VariableID, ExportToSystem) =>
    invoke('Variables:SetExport', VariableID, ExportToSystem),
  DeleteVariable: async (VariableID) => invoke('Variables:Delete', VariableID),
  GetClientVariables: async (UUID) => invoke('Variables:GetForClient', UUID),
  OnSetVariableList: (Callback) => subscribe('SetVariableList', Callback),
  // FOG Project integration
  GetFogStatus: async () => invoke('Fog:GetStatus'),
  TestFogConnection: async () => invoke('Fog:TestConnection'),
  GetFogHosts: async () => invoke('Fog:GetHosts'),
  GetFogHostLink: async (UUID) => invoke('Fog:GetHostLink', UUID),
  SetFogHostLink: async (UUID, FogHostID) => invoke('Fog:SetHostLink', UUID, FogHostID),
  GetFogTaskTypes: async () => invoke('Fog:GetTaskTypes'),
  GetFogTasks: async () => invoke('Fog:GetTasks'),
  ScheduleFogTask: async (UUID, TaskTypeID, SnapinID) =>
    invoke('Fog:ScheduleTask', UUID, TaskTypeID, SnapinID),
  CancelFogTask: async (FogTaskRecordID) => invoke('Fog:CancelTask', FogTaskRecordID),
  ClearFinishedFogTasks: async () => invoke('Fog:ClearFinishedTasks'),
  OnFogStatusUpdated: (Callback) => subscribe('FogStatusUpdated', Callback),
  OnSetFogTaskList: (Callback) => subscribe('SetFogTaskList', Callback),
  // Custom Audio Assets
  GetAudioAssets: async () => invoke('Audio:GetAll'),
  GetAudioAssetData: async (ID) => invoke('Audio:GetData', ID),
  SelectAudioAssetFiles: async () => invoke('Audio:Select'),
  ImportAudioAsset: async (Payload) => invoke('Audio:Import', Payload),
  UpdateAudioAsset: async (ID, Payload) => invoke('Audio:Update', ID, Payload),
  DeleteAudioAsset: async (ID) => invoke('Audio:Delete', ID),
  OpenAudioAssetsFolder: async () => invoke('Audio:OpenFolder'),
  PlayCustomAudio: (Callback) => subscribe('PlayCustomAudio', Callback),
  OnAudioAssetsUpdated: (Callback) => subscribe('AudioAssetsUpdated', Callback),
  OpenLogConsole: async (Level) => invoke('LogConsole:Open', Level),
  CloseLogConsole: async () => invoke('LogConsole:Close'),
  OnLogConsoleEntries: (Callback) => subscribe('LogConsole:Entries', Callback),
  OpenTerminal: async (UUID, Options) => invoke('Terminal:Open', UUID, Options),
  WriteTerminal: async (SessionID, Data) => invoke('Terminal:Write', SessionID, Data),
  ResizeTerminal: async (SessionID, Cols, Rows) => invoke('Terminal:Resize', SessionID, Cols, Rows),
  AckTerminal: async (SessionID, Chars) => invoke('Terminal:Ack', SessionID, Chars),
  CloseTerminal: async (SessionID) => invoke('Terminal:Close', SessionID),
  OnTerminalOutput: (Callback) => subscribe('Terminal:Output', Callback),
  OnTerminalExit: (Callback) => subscribe('Terminal:Exit', Callback),
  OpenRemoteDesktop: async (UUID, Options) => invoke('RemoteDesktop:Open', UUID, Options),
  CloseRemoteDesktop: async (SessionID) => invoke('RemoteDesktop:Close', SessionID),
  SetRemoteDesktopControl: async (SessionID, On) =>
    invoke('RemoteDesktop:SetControl', SessionID, On),
  SetRemoteDesktopQuality: async (SessionID, Quality) =>
    invoke('RemoteDesktop:SetQuality', SessionID, Quality),
  SendRemoteDesktopInput: (SessionID, Events) => send('RemoteDesktop:Input', SessionID, Events),
  SendRemoteDesktopSecureAttention: async (SessionID) =>
    invoke('RemoteDesktop:SecureAttention', SessionID),
  AckRemoteDesktopFrame: (SessionID, ...Upto) => send('RemoteDesktop:Ack', SessionID, ...Upto),
  RequestRemoteDesktopKeyframe: (SessionID) => send('RemoteDesktop:Keyframe', SessionID),
  OnRemoteDesktopFrame: (Callback) => subscribe('RemoteDesktop:Frame', Callback),
  OnRemoteDesktopEvent: (Callback) => subscribe('RemoteDesktop:Event', Callback),
  OnRemoteDesktopExit: (Callback) => subscribe('RemoteDesktop:Exit', Callback),
  PopOutRemoteDesktop: async (UUID, Screen) => invoke('RemoteDesktop:PopOut', UUID, Screen),
  TakeOverRemoteDesktop: async (UUID) => invoke('RemoteDesktop:TakeOver', UUID),
  OpenRemoteDesktopWall: async () => invoke('RemoteDesktop:OpenWall'),
  SetRemoteDesktopWall: async (Request) => invoke('RemoteDesktop:SetWall', Request),
  OnRemoteDesktopStill: (Callback) => subscribe('RemoteDesktop:Still', Callback),
  OpenMonitorLiveLevels: async (TargetID) => invoke('MonitorLiveLevels:Open', TargetID),
  CloseMonitorLiveLevels: async () => invoke('MonitorLiveLevels:Close'),
  SetMonitorLiveLevel: async (TargetID, CheckID, ChannelID, Change, Final) =>
    invoke('MonitorLiveLevels:Set', TargetID, CheckID, ChannelID, Change, Final),
  OnMonitorLiveLevels: (Callback) => subscribe('MonitorLiveLevels:Frames', Callback),
  OpenMonitorTileLevels: async () => invoke('MonitorTileLevels:Open'),
  CloseMonitorTileLevels: async () => invoke('MonitorTileLevels:Close'),
  OnMonitorTileLevels: (Callback) => subscribe('MonitorTileLevels:Frames', Callback),
  GetRainbowMode: async () => invoke('RainbowMode:Get'),
  SetRainbowMode: async (Enabled) => invoke('RainbowMode:Set', Enabled),
  OnRainbowModeUpdated: (Callback) => subscribe('RainbowModeUpdated', Callback),
  GetAuditLog: async (Query) => invoke('AuditLog:Get', Query),
  AuditLogAppended: (Callback) => subscribe('AuditLogAppended', Callback),
};

contextBridge.exposeInMainWorld('API', API);
