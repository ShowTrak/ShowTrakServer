// Check-editor help for the Network methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const NetworkInfo = {
  'unifi-network': {
    Summary:
      'Reads a UniFi Network site over the official UniFi Network API with an API key: the Network version, every adopted switch, access point and gateway with its state, and optionally the number of connected clients. Offline when the console does not answer, refuses the key or does not serve the API. Degraded when a Monitored device is not online or not adopted, when any device is offline, updating, adopting or disconnected (optional), or when online access points or connected clients fall below a minimum.',
    Setup: [
      'In UniFi Network, open Integrations (under Settings, Control Plane on recent versions) and choose Create New API Key. Copy the key straight away: it is shown only once.',
      'Enter the console address. A UniFi OS console (Cloud Gateway, Dream Machine, Cloud Key) serves the API on port 443 with a self-signed certificate, so Ignore TLS Errors is on by default.',
      'The official API needs UniFi OS: a UniFi OS console or UniFi OS Server. The older self-hosted Network Application (port 8443) is not a documented server for this API. If your controller serves the API under a different path or port, set API base path and Port in Advanced.',
      'Leave Site blank for a single-site controller or the default site. Otherwise enter the site name as shown in UniFi Network.',
      'List Monitored devices by name or MAC address (any separator). Names are matched without regard to case.',
      'The check only sends GET requests and never changes the network.',
    ],
    Links: [
      {
        Label: 'UniFi Network API: Getting Started (Ubiquiti)',
        Url: 'https://developer.ui.com/network/v11.0.97/gettingstarted',
      },
      {
        Label: 'UniFi Network API: OpenAPI document (Ubiquiti)',
        Url: 'https://developer.ui.com/network/v11.0.97/openapi.json',
      },
      {
        Label: 'UniFi Network API: List Adopted Devices (Ubiquiti)',
        Url: 'https://developer.ui.com/network/v11.0.97/getadopteddeviceoverviewpage',
      },
    ],
  },
  'igmp-querier': {
    Summary:
      'Shows which device is the IGMP querier on each interface or VLAN of a switch or router, read over SNMP (v1, v2c or v3) from the standard IGMP-STD-MIB (RFC 2933) or MGMD-STD-MIB (RFC 5519). Without a querier, IGMP snooping switches eventually stop forwarding multicast such as Dante, AES67, NDI and sACN. Degraded (or Offline, if you choose) when a monitored interface has no querier. Degraded when the querier is not the expected address. Offline when the device does not answer SNMP.',
    Setup: [
      'Point the check at the switch or router that should see the querier, usually the core switch or the device acting as querier. Enable SNMP on it and match the community string, or the v3 user and protocols.',
      'The device must implement IGMP-STD-MIB or MGMD-STD-MIB. Many AV and enterprise switches report their IGMP snooping querier only in a vendor MIB; those devices show no rows here, and the check reports no querier. Use the SNMP OID check with the vendor OID instead, or the Netgear AV Line check, which reads the querier from the switch’s own API.',
      'List Monitored interfaces by name as the switch reports it (ifName, e.g. vlan10) or by ifIndex number. Leave empty to require a querier on every active IGMP interface the device reports.',
      'Set Expected querier address to be warned when a different device takes over as querier.',
      'When the device itself is the querier, the address is marked “this device”. A credential mismatch is reported as Offline, because an agent silently drops a request it will not authenticate.',
    ],
    Links: [
      { Label: 'RFC 2933: IGMP-STD-MIB', Url: 'https://datatracker.ietf.org/doc/html/rfc2933' },
      { Label: 'RFC 5519: MGMD-STD-MIB', Url: 'https://datatracker.ietf.org/doc/html/rfc5519' },
      {
        Label: 'RFC 2863: IF-MIB (interface names)',
        Url: 'https://datatracker.ietf.org/doc/html/rfc2863',
      },
    ],
  },
  'luminex-gigacore': {
    Summary:
      'Luminex GigaCore Gen2 switch health over its REST API (GigaCore 10i, 16i, 30i, 10t, 16t, 18t, 20t, 10t-IP, 16tf, O26-I, S30-I), read-only. Reads the name, model, serial and how many ports have a link. Turn on the toggles to report Degraded when a Monitored port is disabled or has no link, or when a Monitored PoE port is off or not sourcing power. Gen1 switches (GigaCore 10, 12, 14R, 16Xt, 16RFO, 26i) use a different API and are not supported.',
    Setup: [
      'Enter the switch’s management IP. Automatic tries HTTP first, then HTTPS, and remembers which one answered.',
      'If a password is set on the switch, enter it. The username is always admin.',
      'List the ports that matter (uplinks, stage boxes, PoE devices) under Monitored ports and Monitored PoE ports.',
      'Identify flashes the switch’s LEDs. Power Cycle PoE switches PoE off on one port for five seconds, then back on. It is refused on protected ports and on ports whose PoE is already off.',
      'The API does not expose port speed, PoE draw or budget, temperatures, fans, power supplies, RLinkX or IGMP querier state, so this check does not read them.',
    ],
    Links: [
      {
        Label: 'GigaCore Gen2 API documentation (Luminex)',
        Url: 'https://support.luminex.be/portal/en/kb/articles/gigacore-api-documentation',
      },
      {
        Label: 'GigaCore Q-SYS plugin (Luminex)',
        Url: 'https://github.com/luminex-lce/gigacore-q-sys-plugin',
      },
      {
        Label: 'Companion module: Luminex GigaCore (Bitfocus)',
        Url: 'https://github.com/bitfocus/companion-module-luminex-gigacore',
      },
    ],
  },
  'netgear-av': {
    Summary:
      'Netgear AV Line switch health (M4250, M4300, M4350) over the switch’s REST API on HTTPS port 8443, read-only. Logs in once and reuses the login token. Reads model, firmware, serial, uptime, fans and temperatures. Turn on the toggles to report Degraded when a Monitored port has no link or links below a minimum speed, a Monitored PoE port is not delivering power, PoE draw passes a share of the budget, a temperature sensor leaves Normal, or a listed VLAN has no IGMP querier.',
    Setup: [
      'Enter the switch’s management IP, and the admin username and password. The API uses a self-signed certificate, so Ignore TLS Errors is on by default.',
      'List the ports to watch by the number the API gives them (1, 2, 3 …), and optionally a minimum link speed to catch a link that has fallen back to a lower speed.',
      'For multicast networks (Dante, AES67, NDI), list the VLANs that must have an IGMP querier. Each VLAN is one more request per check.',
      'Power Cycle PoE restarts the device on one port using the switch’s own PoE reset. It is refused on ports whose PoE is off.',
      'Power supply state is not in the API. Fan state is shown as the switch reports it but not checked.',
    ],
    Links: [
      {
        Label: 'Companion module: Netgear AV Line (Bitfocus)',
        Url: 'https://github.com/bitfocus/companion-module-netgear-avline',
      },
      {
        Label: 'M4300 REST API OpenAPI spec 2.0.0.59 (public copy)',
        Url: 'https://github.com/ready-1/netgear_m4300_ansible/blob/main/config/m4300_configagent_2_0_0_59.yaml',
      },
      {
        Label: 'Netgear AV Line REST API discussion (Netgear Community)',
        Url: 'https://community.netgear.com/t5/Managed-Switches/REST-APIs-for-NETGEAR/m-p/2037868',
      },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
