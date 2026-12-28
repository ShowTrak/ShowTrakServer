// Check-editor help for the Power methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const PowerInfo = {
  'nut-ups': {
    Summary:
      'UPS health via Network UPS Tools (NUT). Reports reachability and ups.status by default: Online on mains, Degraded on battery, low/replace battery, overload, or alarm, and Offline when upsd has lost contact with the UPS. Enable the charge, load, temperature, and input-voltage toggles to also threshold those readings in the same probe.',
    Setup: [
      'Point Address at the machine running upsd (default port 3493) and set the UPS name exactly as configured in upsd.',
      "upsd must permit queries from ShowTrak's IP; check the ACLs in upsd.conf.",
      'Enable a factor toggle to threshold that reading; each is skipped automatically when the UPS does not report it. Voltage uses the reported nominal ± tolerance, or an explicit min/max.',
      'Actions (muting the alarm, battery tests) need a username and password under Advanced, for a upsd.users entry whose instcmds include them, e.g. instcmds = beeper.mute test.battery.start.quick.',
    ],
    Links: [{ Label: 'Network UPS Tools', Url: 'https://networkupstools.org/' }],
  },
  'snmp-ups': {
    Summary:
      'UPS health via SNMP v1/v2c against the standard UPS-MIB (RFC 1628); no NUT server required. Reports reachability, battery status, output source, and active alarms by default (Degraded on battery, bypass, or low/depleted battery). Enable the charge, load, and temperature toggles to threshold those readings too. Compatible with Eaton/MGE Network-M2/M3, Riello NetMan 204/208, APC Network Management Card 2/3 (AP96xx), CyberPower RMCARD, Tripp Lite, and Vertiv/Liebert cards.',
    Setup: [
      'Point Address at the UPS network card itself (its own IP, not a NUT server) and enable SNMP v1/v2c on the card.',
      'For cards locked to SNMPv3 (username + auth/priv), use "UPS Health (SNMP v3)" instead.',
      "Objects the card does not report are skipped rather than failing the check. A device that reports none of them is Offline: it is not a UPS card, or has only its maker's own MIB.",
    ],
    Links: [
      {
        Label: 'RFC 1628 - UPS Management Information Base',
        Url: 'https://datatracker.ietf.org/doc/html/rfc1628',
      },
    ],
  },
  'snmp-ups-v3': {
    Summary:
      'UPS health via authenticated / encrypted SNMPv3 against the same UPS-MIB (RFC 1628) as the v1/v2c method. For cards locked down to SNMPv3, such as Riello NetMan 208 or Eaton Network-M2/M3. Reports reachability and status by default; the same charge/load/temperature toggles and line index behave as in the v1/v2c method.',
    Setup: [
      'Point Address at the UPS network card and enter the SNMPv3 username exactly as configured on the card.',
      'Security level follows the protocol choices: Auth protocol None = noAuthNoPriv; Auth protocol set, Priv protocol None = authNoPriv; both set = authPriv.',
      'Enter the auth password when an Auth protocol is set, and the priv password when a Priv protocol is set. A credential mismatch is reported as Offline because the card silently drops the request.',
    ],
    Links: [
      {
        Label: 'RFC 1628 - UPS Management Information Base',
        Url: 'https://datatracker.ietf.org/doc/html/rfc1628',
      },
      {
        Label: 'RFC 3414 - SNMPv3 User-based Security Model',
        Url: 'https://datatracker.ietf.org/doc/html/rfc3414',
      },
    ],
  },
  'shelly-gen2': {
    Summary:
      'Shelly Gen2, Gen3 and Gen4 devices (Plus, Pro, Mini, Plug and others) over the local RPC API: reachability, model, firmware and name, switch state and power, temperature and humidity sensors, inputs, power meters, Wi-Fi signal and component errors. Degraded when a listed switch is in the wrong state, a threshold is breached, or any component reports an error. Actions switch, toggle and power-cycle a relay.',
    Setup: [
      'Point Address at the device. The RPC API is plain HTTP on port 80. Gen1 devices do not have it.',
      'If authentication is enabled on the device, enter its password. The username is always admin (SHA-256 digest). Repeated wrong passwords make the device refuse logins for a while.',
      'Switch numbers start at 0, as in the device web UI.',
      'Battery-powered devices (Plus H&T, H&T Gen3) sleep between reports and cannot be polled. Monitor them with the MQTT Topic method instead.',
      'Switch Off, Toggle and Power Cycle can cut power to show kit and ask for confirmation. Power Cycle has the device itself turn the switch back on after the off time, and is refused when the switch is already off.',
    ],
    Links: [
      { Label: 'Shelly Gen2+ API', Url: 'https://shelly-api-docs.shelly.cloud/gen2/' },
      {
        Label: 'Authentication (Shelly)',
        Url: 'https://shelly-api-docs.shelly.cloud/gen2/General/Authentication',
      },
      {
        Label: 'Switch component (Shelly)',
        Url: 'https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Switch',
      },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
