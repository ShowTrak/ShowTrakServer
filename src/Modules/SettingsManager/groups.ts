// The Preferences categories, in the order of their tabs (see ./DefaultSettings for what
// Parent and ShowWhen do).
import type { SettingGroup } from '@showtrak/protocol';

export const Groups: SettingGroup[] = [
  { Name: 'Machine', Title: 'Machine Settings' },
  { Name: 'Layout', Title: 'Layout' },
  { Name: 'Features', Title: 'Features' },
  { Name: 'Remote Desktop', Title: 'Remote Desktop' },
  { Name: 'Network', Title: 'Network' },
  { Name: 'Monitoring', Title: 'Monitoring' },
  { Name: 'SDK / Integration API', Title: 'SDK / Integration API' },
  { Name: 'Alerts', Title: 'Alerts' },
  { Name: 'Web UI', Title: 'Web UI' },
  {
    Name: 'Web UI Permissions',
    Title: 'Web UI Permissions',
    Parent: 'Web UI',
    ShowWhen: ['WEBUI_ENABLED'],
  },
  // ShowTrak Remote connects through the SDK namespace, so it is off with it.
  {
    Name: 'ShowTrak Remote',
    Title: 'ShowTrak Remote',
    ShowWhen: ['SDK_API_ENABLED'],
  },
  { Name: 'FOG Project', Title: 'FOG Project' },
  {
    Name: 'FOG Configuration',
    Title: 'FOG Configuration',
    Parent: 'FOG Project',
    ShowWhen: ['FOG_ENABLED'],
  },
  {
    Name: 'FOG Permitted Actions',
    Title: 'FOG Permitted Actions',
    Parent: 'FOG Project',
    ShowWhen: ['FOG_ENABLED'],
  },
  { Name: 'FreeKiosk', Title: 'FreeKiosk' },
];
