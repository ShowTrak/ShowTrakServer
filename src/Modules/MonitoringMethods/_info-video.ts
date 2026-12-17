// Check-editor help for the Video methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const VideoInfo = {
  'ndi-source': {
    Summary:
      'Discovers NDI video sources on the network via mDNS and confirms a named source is being advertised. Presence-only: Online when seen, Offline when not. Source names take the form "MACHINE (Source Name)".',
    Setup: [
      'Discovery is network-wide; the Address field is not used.',
      'ShowTrak and the NDI source must share a subnet that passes mDNS / Bonjour.',
    ],
  },
  brightsign: {
    Summary:
      "BrightSign player health via the player's Local DWS API. Confirms reachability by default; enable the firmware, power, PoE, and video toggles to also check those in the same probe (video adds a second request). Uptime, model, and serial are shown in the debug panel but are never alerted on.",
    Setup: [
      'Enable the Local DWS on the player in BrightAuthor:connected. It is disabled by default as of BrightSignOS 9.0.218 / 9.1.75.',
      "The username is always 'admin'; the default password is the player's serial number.",
      'BrightSignOS 9.0.218+ serves HTTPS with a self-signed certificate and redirects HTTP. The redirect is followed and TLS errors are ignored by default so the self-signed certificate does not read as an outage.',
      'Enable a factor toggle to check it. PoE reports Degraded on hardware that does not support it, so only enable PoE on PoE-capable players. The video output index is 0-based; dual-output players use 0 and 1.',
      'The display actions act on the video output index above. Reboot stays available while the check is offline.',
    ],
    Links: [
      {
        Label: 'BrightSign Local DWS APIs',
        Url: 'https://docs.brightsign.biz/developers/local-dws-apis',
      },
    ],
  },
  'watchout-status': {
    Summary:
      'Connects to a Dataton WATCHOUT computer over its legacy production protocol (TCP 3040) and reports whether a show is loaded and running. Degraded covers a different show, no show loaded, and not-ready; Offline = unreachable.',
    Setup: [
      'Enable the production protocol on the WATCHOUT machine.',
      'Optionally set an expected show name to be alerted when a different show is loaded.',
    ],
  },
  'resolume-status': {
    Summary:
      'Queries the Resolume Arena / Avenue REST API for product and composition info. Degraded = a different composition is open; Offline = the REST API is not reachable.',
    Setup: [
      'Enable the web server / REST API under Preferences → Webserver. The default port is 8080.',
    ],
    Links: [{ Label: 'Resolume REST API', Url: 'https://resolume.com/docs/restapi/' }],
  },
  'disguise-status': {
    Summary:
      'Polls the disguise (d3) Session API health endpoint over HTTP and reports reachability, optionally asserting a health field. The endpoint and port are Designer-version dependent.',
    Setup: [
      'The Session API defaults to HTTP port 80 at /api/session/status/health. Adjust the path and port to match your Designer version.',
      'Optionally set a JSON path and expected value to drive a Degraded state from a health field.',
    ],
    Links: [{ Label: 'disguise developer API', Url: 'https://developer.disguise.one/' }],
  },
  'millumin-status': {
    Summary:
      "Passively listens for Millumin's outbound OSC feedback and confirms the configured machine is sending it, via a grace window. Presence-only.",
    Setup: [
      "In Millumin, open Device manager (⌘K) → OSC, enable 'API feedback', and add ShowTrak's IP and the listen port as an OSC destination.",
      "Set Address to the Millumin machine's IP; it is matched against the OSC source.",
    ],
  },
  pjlink: {
    Summary:
      'Projector health over PJLink (TCP 4352). Confirms reachability by default; enable the power-state, error-status, lamp-hours, and input toggles to check those in the same connection. Compatible with any projector implementing PJLink Class 1, including Epson, NEC, Panasonic, Christie, Sony, Barco, Sharp, and Optoma. All ShowTrak PJLink checks against one projector share a single connection per interval, since some projectors accept only one PJLink connection at a time.',
    Setup: [
      'Enable PJLink on the projector under its Network / Control settings. Epson ships with it disabled.',
      'Enter the PJLink password if one is set, or leave it blank when authentication is off.',
      'Enable a factor toggle to check it. Input codes are two characters: source type (1 RGB, 2 Video, 3 Digital, 4 Storage, 5 Network) + input number, e.g. 31. Laser models without lamps are handled automatically.',
    ],
    Links: [{ Label: 'PJLink specification (JBMIA)', Url: 'https://pjlink.jbmia.or.jp/english/' }],
  },
  'snmp-projector': {
    Summary:
      'Reads projector status over SNMP using a brand profile: Epson and Christie report lamp / light-source hours; NEC/Sharp, Sony, Barco, and Panasonic report SNMP reachability and device identity only. Generic covers unlisted brands. SNMP support and OIDs vary by brand and model; prefer a PJLink check where available.',
    Setup: [
      'Enable SNMP on the projector and match the community string (default "public").',
      'Pick the brand profile, or Generic for unlisted brands.',
      'Under Advanced, up to two custom OIDs can be asserted (equals / not-equals / numeric limits) for model-specific values.',
    ],
    Links: [
      {
        Label: 'RFC 1157 - Simple Network Management Protocol',
        Url: 'https://datatracker.ietf.org/doc/html/rfc1157',
      },
    ],
  },
  hyperdeck: {
    Summary:
      'Connects to a Blackmagic HyperDeck recorder on the HyperDeck Ethernet Protocol (TCP 9993) and reads its transport state and every media slot in one short session, sending only queries. Degraded by default when no media is mounted, the active slot is empty, or a slot reports a media error. Enable the recording toggle to flag a deck that is not recording, and the recording-time toggle to flag recording time left below a minimum (default 15 minutes, counted across all mounted slots because HyperDeck continues recording on the next card when one fills).',
    Setup: [
      "Set Address to the HyperDeck's IP address, set in Blackmagic HyperDeck Setup or the deck's Setup menu. The protocol port is 9993.",
      'HyperDeck accepts a limited number of protocol clients at once. A deck that answers "120 connection failed" reports Degraded; close other control software connected to it.',
      'Enable Check recording for the period the deck should be rolling, e.g. the show.',
      'Set the minimum recording time to the longest stretch that must record without a card change. Under Advanced, count the active slot only to be warned before each card fills.',
    ],
    Links: [
      {
        Label: 'HyperDeck Ethernet Protocol (Blackmagic Design)',
        Url: 'https://documents.blackmagicdesign.com/DeveloperManuals/HyperDeckEthernetProtocol.pdf',
      },
    ],
  },
  videohub: {
    Summary:
      'Connects to a Blackmagic Videohub router, or a computer running Videohub Server, on the Videohub Ethernet Protocol (TCP 9990) and reads the state dump it sends on connect. It sends nothing, so it cannot change a route, label or lock. Degraded when no router is attached, the router needs a firmware update, or the router reports a hardware alarm (power supply, fan). Enable Check routes to flag listed outputs that are not on their expected inputs.',
    Setup: [
      "Set Address to the router's IP address, set in Blackmagic Videohub Setup. For a USB-connected router, use the computer running Videohub Server.",
      'Enable Check routes and add one Output:Input entry per route, numbered from 1 as on the chassis and in Videohub Control, e.g. 3:7 for output 3 on input 7.',
      'Only main video outputs are checked. Monitoring outputs and serial ports are not.',
    ],
    Links: [
      {
        Label: 'Videohub Ethernet Protocol (Blackmagic Design)',
        Url: 'https://documents.blackmagicdesign.com/DeveloperManuals/VideohubDeveloperInformation.pdf',
      },
    ],
  },
  atem: {
    Summary:
      'Holds a read-only session to a Blackmagic ATEM switcher on UDP 9910 and reads the state the switcher pushes: product name, protocol version, power supplies, ME 1 program and preview, and streaming and recording status on models that have them. Only acknowledgements are sent; no command is ever sent to the switcher.',
    Setup: [
      'Find the switcher’s IP address in Blackmagic ATEM Setup (Configure tab) or on its front-panel network menu, and enter it as the address.',
      'Leave the port at 9910. ATEM switchers always use UDP 9910.',
      'Leave Check power supplies on. A supply that reports OK and then drops out turns the check Degraded; a supply that has never reported OK while monitored shows as not connected and is not flagged, so a dual-supply switcher run from one supply stays healthy.',
      'Turn on Check streaming or Check recording only for shows where the switcher must be live or recording for the whole check.',
      'The check holds one of the switcher’s limited control-client slots and gives it up a few minutes after the check is deleted or disabled.',
    ],
    Links: [
      {
        Label: 'atem-connection (protocol reference)',
        Url: 'https://github.com/Sofie-Automation/sofie-atem-connection',
      },
      {
        Label: 'OpenSwitcher UDP protocol notes',
        Url: 'https://docs.openswitcher.org/udptransport.html',
      },
      {
        Label: 'Blackmagic ATEM support',
        Url: 'https://www.blackmagicdesign.com/support/family/atem-live-production-switchers',
      },
    ],
  },
  pixera: {
    Summary:
      'Calls PIXERA’s JSON-RPC API over TCP to read the API revision, the open project name and the transport state of each timeline. Optionally flags a different project or listed timelines that are paused, stopped or missing. Degraded = something answered but is not the PIXERA API, or an enabled assertion failed; Offline = no reply.',
    Setup: [
      'In PIXERA open Settings → API and set an API access point to protocol JSON/TCP (or JSON/TCP(dl)) with a port. 1400 is the conventional port. Restart PIXERA for the change to take effect.',
      'Set Port to that access point’s port and Access point protocol to the same protocol. With the wrong protocol PIXERA does not reply.',
    ],
    Links: [
      {
        Label: 'PIXERA API quick start',
        Url: 'https://pixera.helpjuice.com/api-quick-start-guide',
      },
      {
        Label: 'Companion PIXERA module',
        Url: 'https://github.com/bitfocus/companion-module-avstumpfl-pixera',
      },
    ],
  },
  'obs-studio': {
    Summary:
      'Connects to OBS Studio over obs-websocket 5 and reads the OBS and plugin versions, stream and recording state, program scene and performance stats in one request batch. Optionally flags a stream or recording that is not running, and dropped frames since the previous check. Degraded = OBS rejected the password, the server is not obs-websocket 5, or an enabled assertion failed; Offline = the WebSocket server is not reachable.',
    Setup: [
      'In OBS open Tools → WebSocket Server Settings, tick Enable WebSocket server and note the Server Port (default 4455).',
      'If Enable Authentication is ticked, copy the Server Password into Password.',
      'OBS 28 and later include obs-websocket 5. The older obs-websocket 4.x plugin (port 4444) is not supported.',
    ],
    Links: [
      {
        Label: 'obs-websocket 5 protocol',
        Url: 'https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md',
      },
    ],
  },
  '7thsense-delta': {
    Summary:
      'Connects to a 7thSense Delta Media Server on its external control Telnet port (TCP 23) and reads STATUS in one short session, sending nothing else: server name, Leader / Follower role, show file, play mode, current frame, frame rate, graphics mode and licence. Degraded = the server answered but is not Delta, did not recognise STATUS, has external control switched off (EXTCTRLCOMMS), or an enabled assertion failed; Offline = the port does not answer. Optional assertions flag a server that is not Playing, a frame that has not advanced since the previous check, the wrong show or role, a time-limited licence that has expired or is about to, and GPUs over a temperature limit (read from DeltaMonitor over HTTP).',
    Setup: [
      "Set Address to the Delta server's IP address. The external control port is set in DeltaGUI under Configure > Preferences > Communication (TCP External Control, default 23).",
      'Delta accepts 5 Telnet connections at once by default. Each probe holds one for under a second; show control systems that stay connected use the others.',
      'Enable Check playing and Check frame advancing for the period the show should be running. Frame advancing also trips on a timeline deliberately held on a frame.',
      'For a group, add one check per server with Check role enabled so a change of leader is flagged.',
      "GPU temperature comes from DeltaMonitor, which runs on Infinity, Nucleus, Proton and Nano servers but not on R-Series or P-Series servers. 7thSense documents its web API at http://<server>/api/deltamonitor/ (port 80); the ports list gives DeltaMonitor's own port as 7790.",
    ],
    Links: [
      {
        Label: 'Delta external control return codes (7thSense)',
        Url: 'https://portal.7thsense.one/user-guides/MC255-managing-servers/deltagui_external_controls_returncodes.html',
      },
      {
        Label: 'Delta external control commands (7thSense)',
        Url: 'https://portal.7thsense.one/user-guides/resources/ExternalControlHelp.html',
      },
      {
        Label: 'Network ports used by Delta Server (7thSense)',
        Url: 'https://portal.7thsense.one/user-guides/M685-systems-comms-ports/ports_ports-used.html',
      },
      {
        Label: 'DeltaMonitor external control commands (7thSense)',
        Url: 'https://portal.7thsense.one/user-guides/MC255-managing-servers/dmext_external_control_commands.html',
      },
    ],
  },
  motive: {
    Summary:
      'Queries OptiTrack Motive over its NatNet protocol (UDP 1510) for the Motive and NatNet versions, Live/Edit mode, frame rate, units and session folder. Flags Edit mode by default; optionally flags a frame rate other than expected, or listed rigid bodies that are not being tracked (sampled from the live frame stream for up to half a second). Degraded = something answered but is not Motive, or an enabled assertion failed; Offline = no NatNet reply. Read-only: nothing that changes Motive’s state is sent.',
    Setup: [
      'In Motive, open View → Settings → Streaming and turn on NatNet streaming (Enable; Broadcast Frame Data in older versions).',
      'Set Local Interface to the network adapter ShowTrak can reach. Loopback (127.0.0.1) only works when ShowTrak runs on the Motive PC.',
      'Point Address at that interface’s IPv4 address. Port is Motive’s Command Port (Streaming → advanced settings), default 1510. Allow UDP 1510 inbound on the Motive PC’s firewall.',
      'For rigid body tracking, also turn on Rigid Bodies under Streaming. In Multicast mode ShowTrak joins the group Motive reports (default 239.255.42.99) on the Data Port (default 1511), so multicast must reach ShowTrak and UDP 1511 must be free or shared on the ShowTrak PC. In Unicast mode frames are sent straight back to ShowTrak.',
      'List rigid bodies by their name in the Assets pane or by their Streaming ID. Rigid body tracking needs NatNet 3.0 (Motive 2.0) or later; names are fully resolved on NatNet 4.1 (Motive 3.1) or later.',
    ],
    Links: [
      {
        Label: 'NatNet remote requests/commands',
        Url: 'https://docs.optitrack.com/developer-tools/natnet-sdk/natnet-remote-requests-commands',
      },
      {
        Label: 'NatNet 4.5 overview',
        Url: 'https://docs.optitrack.com/developer-tools/natnet-sdk/natnet-4.5',
      },
      {
        Label: 'Motive streaming settings',
        Url: 'https://docs.optitrack.com/motive-ui-panes/settings/settings-streaming',
      },
      {
        Label: 'NatNet sample projects',
        Url: 'https://docs.optitrack.com/developer-tools/natnet-sdk/natnet-sample-projects',
      },
    ],
  },
  'brompton-tessera': {
    Summary:
      'Reads a Brompton Tessera LED processor (SX40, S8, S4, M2, T1, T8) over its HTTP IP control API in one request: model, software version, active input and format, panel counts, blackout, freeze and test pattern, active preset, failover partner, cable loops and processor temperatures. By default flags panels that are offline or reporting errors; optional toggles also flag blackout, freeze, test pattern, an unexpected or missing input format, hot sensors, a missing failover partner and broken cable loops. Degraded = the processor answered but an enabled assertion failed; Offline = no answer, or not the Tessera API.',
    Setup: [
      'In Tessera open the Live Control tile and enable IP control. The API is served on port 80 and has no password.',
      'Expected panels: leave at 0 to expect every panel the processor controls to be online, or enter the number that should be online.',
      'Temperatures and fan readings need newer Tessera firmware. Older versions simply do not report them. Brompton does not document their unit, so temperatures are taken to be °C.',
      'Actions: Blackout, Freeze and Recall Preset ask for confirmation. Clear Blackout, Unfreeze and Test Pattern Off restore the picture. Recall Preset lists the presets the processor reports.',
    ],
    Links: [
      {
        Label: 'Tessera IP Control API (3.1.0)',
        Url: 'https://github.com/bitfocus/companion-module-brompton-tessera/blob/main/docs/TesseraIPControlAPI3_1_0_Beta4.pdf',
      },
      {
        Label: 'Companion Brompton Tessera module',
        Url: 'https://github.com/bitfocus/companion-module-brompton-tessera',
      },
    ],
  },
  'barco-eventmaster': {
    Summary:
      'Calls a Barco Event Master processor (E2, S3, EX, Encore3) over its JSON-RPC API on port 9999: frame type and software version, card over-temperature and fan warnings, power supply status and the video status of every input source. By default flags card temperature or fan warnings and a power supply that has lost AC or DC; optional toggles also flag cards that are not Ready, an empty power supply slot, sources without valid video and frozen sources. Degraded = the processor answered but an enabled assertion failed; Offline = no answer, or not Event Master.',
    Setup: [
      'Point the check at the host processor. In a host and client system, Event Master only answers JSON-RPC on the host unit.',
      'Port 9999 is fixed by Barco. No login is needed.',
      'To watch input signal, enable Check input signal and list the source names to watch, or leave the list empty to watch every live input.',
      'Actions: Recall Preset to Preview runs straight away; Recall Preset to Program, Take and Cut ask for confirmation first. Take and Cut act on every armed destination, as the buttons on the controller do.',
      'If multi-operator mode is on in Event Master, set Multi-operator mode under Advanced so the actions run as an operator or the super operator.',
    ],
    Links: [
      {
        Label: 'Barco JSON-RPC for Encore3 v10.0',
        Url: 'https://github.com/bitfocus/companion-module-barco-eventmaster/blob/master/docs/Barco%20JSON%20RPC%20with%20Encore3%20processors%20v10.0-Final.pdf',
      },
      {
        Label: 'Barco JSON-RPC for Event Master 8.2',
        Url: 'https://github.com/bitfocus/companion-module-barco-eventmaster/blob/master/docs/JSON_RPC_with_EM_processors_Doc_8_2.docx',
      },
      {
        Label: 'Companion Barco Event Master module',
        Url: 'https://github.com/bitfocus/companion-module-barco-eventmaster',
      },
    ],
  },
  'analogway-livepremier': {
    Summary:
      'Reads an Analog Way LivePremier unit (Aquilon RS and C series, firmware 4.0 or later) over its REST API: model, label and firmware version, plus whether each listed input has a valid signal, is enabled and is frozen. Optional toggles flag inputs without a valid signal and an unexpected firmware version. The REST API does not report power supplies, fans or temperatures. Degraded = the unit answered but the password is missing or wrong, or an enabled assertion failed; Offline = no answer, or not the LivePremier REST API.',
    Setup: [
      'In the Web RCS open Application Programming Interfaces and enable the REST API.',
      'If the Web RCS is password protected, enter the password. ShowTrak logs in as Admin and reuses the session.',
      'To watch inputs, enable Check input signal and list the input numbers as shown in the Web RCS.',
      'Actions: Load Memory to Preview runs straight away; Load Memory to Program and Take (one screen) ask for confirmation first. They use the same password as the check.',
    ],
    Links: [
      {
        Label: 'LivePremier REST API Programmer’s Guide v4.01',
        Url: "https://s3.eu-west-3.amazonaws.com/aw.store01/Site+Internet/Series/LivePremier/Common/Rest+API+Programmer's+Guide/livepremier_rest_api_programmers_guide_v4.1.pdf",
      },
      {
        Label: 'LivePremier REST API Programmer’s Guide v4.0',
        Url: "https://s3.eu-west-3.amazonaws.com/aw.store01/Site+Internet/Series/LivePremier/Common/Rest+API+Programmer's+Guide/livepremier_rest_api_programmers_guide_v4.0.pdf",
      },
    ],
  },
  'aja-device': {
    Summary:
      "Reads an AJA Ki Pro, HELO / HELO Plus, FS-series frame sync or other AJA network device over AJA's REST parameter API (HTTP /config), sending only get requests. It lists the device's own alarms from its parameter descriptors (desc.json) and reads the recorder state, media remaining, video input and name where the device has them. Degraded by default when the device raises an alarm (input loss, temperature, dropped frames and so on) or its recorder or streamer reports a failure. Enable the recording toggle to flag a device that is not recording, and the media toggle to flag free space below a minimum (default 10%). Controls: Record and Stop on a Ki Pro or HELO, Play on a Ki Pro, and Start / Stop Streaming on a HELO.",
    Setup: [
      "Set Address to the device's IP address, the same one you open its web interface with. The port is 80 unless it has been changed.",
      'If authentication is turned on in the device, enter its password. Leave it blank otherwise.',
      'Choose the lowest alarm severity that should degrade the check. Alarms below it are still shown.',
      'Enable Check recording for the period the recorder should be rolling, e.g. the show.',
      'Model and firmware are not shown: AJA does not document a parameter for them.',
      'Alarms the device has been told to suppress are still shown: AJA does not document how to tell which alarm a suppression setting belongs to.',
      "The controls send AJA's documented transport commands. Stop on a Ki Pro pauses first; pressed again it returns to idle. A control the device does not have (streaming on a Ki Pro, play on a HELO) is refused without sending anything.",
    ],
    Links: [
      {
        Label: 'AJA REST API (AJA Video Systems)',
        Url: 'https://gitlab.aja.com/pub/rest_api',
      },
      {
        Label: 'AJA alarm parameters (protobuf)',
        Url: 'https://gitlab.aja.com/pub/rest_api/-/blob/master/08_Protobuf_Encoded_Parameters.md',
      },
      {
        Label: 'HELO REST commands',
        Url: 'https://gitlab.aja.com/pub/rest_api/-/blob/master/HELO/03_HELO_Commands.md',
      },
      {
        Label: 'Ki Pro Ultra Plus / Ultra 12G REST commands',
        Url: 'https://gitlab.aja.com/pub/rest_api/-/blob/master/KiProUltraPlus_KiProUltra12G/06_KPUP_KPU12G_Commands.md',
      },
    ],
  },
  'ptz-camera': {
    Summary:
      'Queries a PTZ camera, sending only inquiries. Panasonic AW-series cameras are read over their HTTP control interface (power, model, software version, error information, red tally); Sony cameras over VISCA over IP on UDP 52381 (power, model and ROM version, pan/tilt mechanism status, red tally where the model supports it). Degraded by default when the camera is in standby or reports an error such as a fan, temperature, motor or pan/tilt fault. Controls: Power On, Standby and Recall Preset.',
    Setup: [
      "Choose the protocol, then set Address to the camera's IP address.",
      'Panasonic: the HTTP port is 80. If the camera requires authentication for control commands, enter its username and password; Digest and Basic are both supported.',
      'Sony: turn on VISCA over IP in the camera. The port is 52381. If the camera answers other controllers but never this check, set Receive replies on to UDP 52381 under Advanced.',
      'Panasonic error codes vary by model. Codes that mean the same on every model are named; others are shown as their hex code, to look up in the camera’s interface specification.',
      'Turn off Check standby for cameras that are meant to sit in standby between shows.',
      'Recall Preset takes the preset number as the camera shows it, starting at 1 (Panasonic 1 to 100). A camera in standby refuses presets until it is powered on.',
    ],
    Links: [
      {
        Label: 'Panasonic HD/4K Integrated Camera Interface Specifications',
        Url: 'https://eww.pass.panasonic.co.jp/pro-av/support/content/guide/DEF/InterfaceSpecifications_CompatibleModelTable_E.pdf',
      },
      {
        Label: 'Panasonic camera protocol notes (Bitfocus Companion)',
        Url: 'https://github.com/bitfocus/companion-module-panasonic-cameras',
      },
      {
        Label: 'Sony BRC-X400 / SRG-X400 VISCA Command List (VISCA over IP)',
        Url: 'https://sony.net/Products/CameraSystem/CA/BRC_X400_SRG_X400/Technical_Document/E042100211.pdf',
      },
      {
        Label: 'Sony VISCA command lists (Bitfocus Companion)',
        Url: 'https://github.com/bitfocus/companion-module-sony-visca/tree/main/protocol',
      },
    ],
  },
  'datapath-fx4': {
    Summary:
      'Reads a Datapath Fx4, Fx4-SDI or Fx4-HDR video wall controller over its REST API: serial, firmware, friendly name, active and preferred input, the active input format, power supply rails, temperature, HDCP and, for each output in use, whether it is on, live or showing a test pattern, and its format. By default flags no input signal, a power supply fault and an HDCP failure; optional toggles also flag a fallback from the preferred input, an unexpected input format, outputs switched off, test patterns and a high temperature. Degraded = the controller answered but an enabled assertion failed; Offline = no answer, or not the Fx4 REST API.',
    Setup: [
      'Connect one of the Fx4 LAN ports to the show network and give it an IP address in Wall Designer (Devices, device properties). The REST API is served on port 80.',
      'The check only reads, and reads need no password. If a password has been set on the Fx4, enter it under Device password so the actions work.',
      'Outputs in use: set how many outputs feed screens, counting from output 1, so an unused output is not checked.',
      'Check preferred input: the Fx4 falls back to another input when the preferred one loses its signal. Turn this on to be told when that happens.',
      'Datapath does not publish a temperature limit. Leave the temperature check off, or set the limit a few degrees above what the controller normally reads.',
      'Actions: Set Preferred Input, Show Test Pattern and Switch Output Off ask for confirmation. Show Live Input and Switch Output On restore the picture. Changes are not saved to the controller, so a restart brings back its saved settings.',
    ],
    Links: [
      {
        Label: 'Fx4-HDR, Fx4-SDI and Fx4 REST API v3.0.1 (SDK download)',
        Url: 'https://www.datapathsoftware.com/downloads/fx4-hdr-fx4-sdi-and-fx4-rest-api-v3-0-1-2/',
      },
      {
        Label: 'Fx4-HDR user guide',
        Url: 'https://www.datapathdocuments.co.uk/wp-content/uploads/Fx4-HDR_User_Guide_EN.pdf',
      },
      {
        Label: 'Companion Datapath Fx4 module',
        Url: 'https://github.com/bitfocus/companion-module-datapath-fx4',
      },
    ],
  },
  'blackmagic-camera': {
    Summary:
      'Reads a Blackmagic camera (URSA Broadcast G2, URSA Cine, PYXIS, Cinema Camera 6K, Studio Camera 4K/6K Plus/Pro, Micro Studio Camera 4K G2) over the Blackmagic Camera Control REST API: model and software version, recording state, timecode, video format and codec, each media slot with its recording time left, power and batteries, tally and reference lock. By default it is Degraded when no media is inserted or no slot is active. Optional checks also flag a camera that is not recording, recording time left below a minimum, an unexpected format or codec, a low battery or the wrong power source, and loss of reference lock. Offline = no answer, or not the camera REST API.',
    Setup: [
      'In Blackmagic Camera Setup, turn on Web Media Manager under Network Access. The REST API only answers while it is on.',
      'Set Address to the camera’s IP address or its Web Media Manager name, both shown in Blackmagic Camera Setup. Choose HTTPS only if secure access is turned on there.',
      'Enable Check recording for the period the camera should be rolling, e.g. the show.',
      'Set the minimum recording time to the longest stretch that must record without a card change. It counts the active slot by default. Under Advanced, count every slot if the camera continues recording on the next card.',
      'For Check recording format, copy the video format and codec exactly as the last response shows them.',
      'Check power and Check reference lock need camera firmware that includes the power and reference API. On older firmware they report “not reported”.',
      'Actions: Start Recording and Stop Recording. Stop asks for confirmation. Neither sends anything if the camera is already in the requested state.',
    ],
    Links: [
      {
        Label: 'REST API for Blackmagic Cameras (Blackmagic Design)',
        Url: 'https://documents.blackmagicdesign.com/DeveloperManuals/RESTAPIforBlackmagicCameras.pdf',
      },
      {
        Label: 'Camera SDK and software (Blackmagic Design developer)',
        Url: 'https://www.blackmagicdesign.com/developer/products/camera/sdk-and-software',
      },
    ],
  },
  propresenter: {
    Summary:
      'Reads Renewed Vision ProPresenter 7 (7.9 and later) over its network API: version, audience and stage screen state, the live look, the active presentation, cue and playlist, the layers showing, timers and the stage message. By default it is Degraded when the audience screens are off. Optional checks also flag stage screens that are off, a look other than the expected one, and a presentation other than the expected one. Offline = no answer, or Network not enabled.',
    Setup: [
      'In ProPresenter’s Network settings, turn on Enable Network and note the port. Set Port to that number.',
      'Set Address to the ProPresenter computer’s IP address. Its firewall must allow incoming connections on that port.',
      'Expected look and Expected presentation are matched by name, ignoring case. Leave them blank to skip them.',
      'Actions: Next Cue and Previous Cue, Audience Screens On and Stage Screens On. Trigger Clear Group, Clear Layer, Clear All, Set Look and the screens Off actions ask for confirmation. Clear groups and looks are offered from the names ProPresenter last reported.',
    ],
    Links: [
      {
        Label: 'ProPresenter API (OpenAPI, Renewed Vision)',
        Url: 'https://openapi.propresenter.com/',
      },
    ],
  },
  'opengear-frame': {
    Summary:
      'Ross openGear frame health (OG3-FR, OGX-FR, DFR-8300) over SNMP from the frame controller (MFC-OG3-N, MFC-8322-S), using Ross’s published OPEN-GEAR-FRAME and OPEN-GEAR-CARD MIBs. Degraded on any frame status fault (PSU fuse, fault, overload, AC missing or switched off, stalled fans, fan door open too long, missing reference card, card error or warning), a faulty power supply, a monitored slot that is empty or offline, and optionally a missing second PSU or a hot intake. Per-card health is not in the public MIBs: card faults come from the frame status, which does not say which slot.',
    Setup: [
      'SNMP is a licensed option on the frame controller. Enable it on the SNMP tab of the frame controller in DashBoard (an activation key from Ross is needed) and set the community or v3 user.',
      'Point Address at the frame controller and choose the SNMP version configured there.',
      'List the slots that must hold an online card under Monitored slots, using the numbers DashBoard shows.',
      'Card errors are only raised while the frame is set to notify on card faults (its default). The debug panel shows when the frame is set to ignore them.',
      'The check uses SNMP rather than the DashBoard connection (TCP 5253), so it never locks DashBoard out of the frame.',
    ],
    Links: [
      {
        Label: 'Ross Video SNMP MIBs',
        Url: 'https://www.rossvideo.com/support/software-downloads/ross-video-snmp-mibs',
      },
      {
        Label: 'SNMP Support in the openGear Frame (Ross)',
        Url: 'https://documentation.rossvideo.com/files/openGear%20Partners/SNMP%20support%20in%20the%20openGear%20frame%20v1.pdf',
      },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
