// IPC channel registry: single source of truth for renderer-facing IPC.
//
// Every channel the renderer is allowed to `invoke()` (request/response) or
// `subscribe()` (main -> renderer push) is declared here ONCE. The preload
// bridge (src/bridge_main.js) imports these to build its allowlists, and the
// main process registrars register handlers for the INVOKE channels.
//
// A guard test (test/ipc-channel-registry.test.js) asserts that the set of
// `RPC.handle('...')` registrations across the main process exactly matches
// INVOKE_CHANNELS, so adding a handler without allowlisting it (or leaving a
// dead allowlist entry) fails CI instead of silently breaking the renderer.
//
// Grouping below is purely organisational; ordering is not significant.

// Renderer -> main request/response channels (ipcRenderer.invoke).
const INVOKE_CHANNELS = [
  // External links / about
  'OpenDiscordInviteLinkInBrowser',
  'OpenShowTrakWebsiteInBrowser',
  'OpenShowTrakGithubInBrowser',
  'OpenNpmPackageInBrowser',
  'OpenExternalUrl',
  'GetProjectDependencies',
  'GetLicense',

  // Core / lifecycle
  'Config:Get',
  'WebUI:GetAddresses',
  'Settings:Get',
  'SetSetting',
  'Loaded',
  'Shutdown',
  'Mode:Get',
  'Mode:Set',
  'OpenLogsFolder',
  'OpenScriptsFolder',
  'OpenBackupsFolder',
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
  'RemoteDesktop:ShowMainWindow',
  'FileTransfer:Prepare',
  'FileTransfer:Start',
  'FileTransfer:Cancel',
  'FileTransfer:Watch',
  'Files:Request',
  'Files:Upload',
  'Files:Carry',
  'Files:Download',
  'Files:ShowDownload',
  'Files:StartJob',
  'Files:CancelJob',
  'Files:Watch',
  'Files:Paste',
  'MonitorLiveLevels:Open',
  'MonitorLiveLevels:Close',
  'MonitorLiveLevels:Set',
  'MonitorTileLevels:Open',
  'MonitorTileLevels:Close',
  'RainbowMode:Get',
  'RainbowMode:Set',
  'AuditLog:Get',

  // Clients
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
  'AdoptDevice',
  'UpdateClient',
  'UnadoptClient',
  'ReplaceClient',
  'CreateUnassignedClients',
  'WakeOnLan',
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

  // Client self-update
  'CheckForUpdatesOnClient',
  'UpdateManager:GetStatus',
  'UpdateManager:GetReleases',
  'UpdateManager:DownloadRelease',
  'UpdateManager:DeployRelease',

  // Groups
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
  'SetGroupOrder',

  // Show files
  'Show:New',
  'Show:Save',
  'Show:SaveAs',
  'Show:Open',
  'Show:GetCurrentFile',
  'Show:HasUnsavedData',
  'Show:EnsureFileExists',
  'Show:StartEmpty',
  'Show:GetReadOnlyFile',
  'Show:CheckUpgrade',
  'Show:ResolveUpgrade',
  'Show:OpenRequested',

  // Server identity (export / import, to move to another machine)
  'ServerIdentity:GetState',
  'ServerIdentity:Export',
  'ServerIdentity:PickImport',
  'ServerIdentity:TakeRequested',
  'ServerIdentity:Import',
  'ServerIdentity:CancelImport',
  'ServerIdentity:Restart',

  // Scripts / execution
  'ExecuteScript',
  'TriggerIntegratedEvent',
  'Scripts:ClearSettledExecutions',
  'Scripts:RetryExecutions',
  'Scripts:GetExecutionOutput',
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

  // Application self-update
  'AppUpdate:Check',
  'AppUpdate:Download',
  'AppUpdate:Install',

  // Monitoring targets
  'GetMonitoringMethods',
  'GetAllMonitoringTargets',
  'GetMonitoringTarget',
  'GetMonitoringCheckHistory',
  'GetMonitoringCheckDebug',
  'RunMonitoringCheckNow',
  'RunAllMonitoringChecksNow',
  'CreateMonitoringTarget',
  'UpdateMonitoringTarget',
  'DeleteMonitoringTarget',
  'MoveMonitoringCheck',
  // Check actions: one channel for every action of every method. The method +
  // action pair is validated against the registry in the registrar, so a
  // per-action channel would add registry/bridge/shim entries without adding
  // any safety; the same reasoning as FreeKiosk:Command.
  'RunMonitoringAction',
  'GetMonitoringActionFavourites',
  'SetMonitoringActionFavourite',

  // Dummy clients
  'GetAllDummyClients',
  'GetDummyClient',
  'GetDummyClientHistory',
  'GenerateDummyClientDefaults',
  'CreateDummyClient',
  'UpdateDummyClient',
  'DeleteDummyClient',
  'ResetDummyClientToIdle',

  // FreeKiosk terminals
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
  // Network discovery
  'NetworkDiscovery:Start',
  'NetworkDiscovery:Stop',

  // Alerts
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

  // Tags
  'Tags:GetAll',
  'Tags:Create',
  'Tags:SetSlug',
  'Tags:SetColour',
  'Tags:SetIcon',
  'Tags:SetDisplay',
  'Tags:SetScope',
  'Tags:SetOrder',
  'Tags:Delete',

  // Show Variables
  'Variables:GetAll',
  'Variables:Create',
  'Variables:SetKey',
  'Variables:SetDescription',
  'Variables:SetDefault',
  'Variables:SetExport',
  'Variables:Delete',
  'Variables:GetForClient',

  // Paired ShowTrak Remote devices. Desktop only; never allowlisted for the web
  // or remote surfaces (see src/main/registrars/remote-devices.ts).
  'Remote:GetDevices',
  'Remote:RevokeDevice',
  'Remote:RevokeAllDevices',
  'Remote:IssuePairingCode',
  'Remote:ClearPairingCode',

  // FOG Project integration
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

  // Audio assets
  'Audio:GetAll',
  'Audio:GetData',
  'Audio:Select',
  'Audio:Import',
  'Audio:Update',
  'Audio:Delete',
  'Audio:OpenFolder',
] as const;

// Main -> renderer push channels (webContents.send / ipcRenderer.on).
const SUBSCRIBE_CHANNELS = [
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
  // Batched field-level client changes; server-internal (desktop + Web UI).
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
  // Another show was opened: drop everything kept from the last one.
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
  'FileTransfer:Changed',
  'Files:JobChanged',
  'MonitorLiveLevels:Frames',
  'MonitorTileLevels:Frames',
  'RainbowModeUpdated',
  'AuditLogAppended',
] as const;

// Renderer -> main one-way channels (ipcRenderer.send), for what is sent many
// times a second and has no answer. Desktop windows only: they are not in the
// handler registry, so neither the Web UI nor ShowTrak Remote can reach them.
const SEND_CHANNELS = [
  'RemoteDesktop:Input',
  'RemoteDesktop:Attention',
  'RemoteDesktop:Ack',
  'RemoteDesktop:Keyframe',
] as const;

// Union types derived from the arrays above: the compile-time contract for
// every layer that names a channel (RPC.handle registrations, the preload
// bridge allowlists, the handler registry).
export type InvokeChannel = (typeof INVOKE_CHANNELS)[number];
export type SubscribeChannel = (typeof SUBSCRIBE_CHANNELS)[number];
export type SendChannel = (typeof SEND_CHANNELS)[number];

export { INVOKE_CHANNELS, SUBSCRIBE_CHANNELS, SEND_CHANNELS };
