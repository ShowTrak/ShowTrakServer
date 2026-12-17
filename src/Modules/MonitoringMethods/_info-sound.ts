// Check-editor help for the Sound methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const SoundInfo = {
  qlab5: {
    Summary:
      'Holds a persistent OSC connection to QLab 5+ and subscribes to its live updates to check a workspace. Baseline: confirms a workspace is open. Optional assertions: workspace name, Show/Edit mode, whether listed cues are running, and whether any I/O override is engaged. Online = connected and a workspace is open; Degraded = an enabled assertion fails.',
    Setup: [
      'Requires QLab 5 or newer. Enable OSC under Workspace Settings → OSC with at least View access (add a passcode below if one is set).',
      'The default OSC port is 53000. Point the Address at the QLab machine.',
      'Leave the Workspace field blank to inspect whichever workspace is currently open, or name one to target it specifically.',
      'The overrides check flags any engaged override (MIDI, MSC, SysEx, timecode, DMX, or network I/O turned off in QLab’s Overrides window).',
      'Actions (GO, stop, show mode, overrides) need Control access. If QLab only grants that to a passcode, enter it under Advanced.',
    ],
    Links: [
      {
        Label: 'QLab OSC Dictionary',
        Url: 'https://qlab.app/docs/v5/scripting/osc-dictionary-v5/',
      },
    ],
  },
  qlab4: {
    Summary:
      'Lightweight check for legacy QLab 4 (end-of-life): connects over OSC (default TCP 53000) and confirms a workspace is open, matched by name, filename, or unique ID. Degraded = QLab replied but that workspace is not open. For mode, cue, and override inspection, use a QLab 5 machine with the QLab 5 check.',
    Setup: [
      'In QLab, enable OSC control under Workspace Settings → OSC. The default OSC port is 53000.',
      'Leave the Workspace field blank to accept any open workspace, or name one to require it specifically.',
      'Actions (GO, stop, show mode) are sent to that same workspace. If it has an OSC passcode, enter it under Advanced.',
    ],
  },
  'dante-device': {
    Summary:
      'Passively browses mDNS for Audinate Dante devices and confirms one matching the configured name is advertising. Browses both _netaudio-arc._udp (port 4440) and _netaudio-cmc._udp (port 8800), merging them into one device record, so a device stays Online while it answers on either. Reports presence only; Dante does not publish subscription state over mDNS.',
    Setup: [
      'Enter the device name exactly as it appears in Dante Controller, or a substring of it with Match mode set to Contains.',
      'ShowTrak must be on the same network / VLAN as the Dante primary interface. Dante devices do not answer mDNS across a router unless an mDNS reflector is configured.',
      'On a redundant (primary/secondary) Dante network, devices are discovered on whichever subnet the ShowTrak host is attached to. A device reachable only on the secondary network will read as Offline.',
      'Dante Via and Dante Virtual Soundcard advertise the same services as hardware and are discovered identically.',
    ],
    Links: [
      {
        Label: 'Which network ports does Dante use?',
        Url: 'https://support.getdante.com/hc/en-gb/articles/5508285534239-Which-network-ports-does-Dante-use',
      },
    ],
  },
  'shure-wireless': {
    Summary:
      'Shure ULX-D, QLX-D, SLX-D and Axient Digital receivers over Shure command strings (TCP 2202). One read-only GET ALL per interval reads every channel: transmitter presence and model, battery bars, charge and runtime, mute, RF level and RF warnings. Battery is checked by default: Degraded when a monitored channel’s pack is at or below the bar or minutes threshold. Require transmitter, Check mute and Check RF warnings are opt-in. Battery is only judged while a transmitter is on.',
    Setup: [
      'Point Address at the receiver’s control IP address, not its Dante address. Port 2202 is fixed by Shure.',
      'List the channel numbers to monitor, or leave Channels empty to monitor every channel the receiver reports.',
      'Runtime in minutes is reported only for Shure rechargeable packs; AA batteries are judged on bars only.',
      'Enable Require transmitter only on channels that must always have a pack on, so spares do not raise alerts.',
    ],
    Links: [
      {
        Label: 'ULX-D command strings (Shure)',
        Url: 'https://pubs.shure.com/command-strings/ULXD/en-US',
      },
      {
        Label: 'SLX-D command strings (Shure)',
        Url: 'https://pubs.shure.com/command-strings/SLXD/en-US',
      },
      {
        Label: 'Axient Digital command strings (Shure)',
        Url: 'https://pubs.shure.com/command-strings/AD4/en-US',
      },
    ],
  },
  'sennheiser-wireless': {
    Summary:
      'Sennheiser Digital 6000 (EM 6000, EM 6000 Dante) and EW-DX (EM 2, EM 2 Dante, EM 4 Dante) receivers over Sennheiser Sound Control (SSC v1, JSON over UDP 45). Read-only queries read every channel: transmitter link, battery level and runtime, mute, RF and link quality, and the receiver’s own warnings. Battery is checked by default: Degraded when a monitored channel’s pack is low or at or below the percentage or minutes threshold. Require transmitter, Check mute and Check receiver warnings are opt-in.',
    Setup: [
      'Point Address at the receiver’s control IP address. SSC uses UDP 45; if a Digital 6000 receiver does not answer, set Port to 6970.',
      'EW-DX firmware 4.0 and later answers SSC v1 only with Legacy Mode enabled for the receiver in Sennheiser Wireless Systems Manager (WSM). Firmware below 4.0 needs no change.',
      'List the channel numbers to monitor, or leave Channels empty to monitor every channel the receiver reports.',
      'Runtime in minutes is reported only for rechargeable packs (BA 70, BA 60/61); AA batteries are judged on percentage only.',
    ],
    Links: [
      {
        Label: 'Sennheiser Sound Control Protocol (SSC)',
        Url: 'https://docs.cloud.sennheiser.com/en-us/api-docs/api-docs/sound-control-protocol.html',
      },
      {
        Label: 'SSC developer guide for Digital 6000 (TI 1109)',
        Url: 'https://www.sennheiser.com/globalassets/digizuite/41931-en-ti_1109_v2.2_sennheiser_sound_control_protocol_digital_6000_en.pdf',
      },
    ],
  },
  'x32-console': {
    Summary:
      'Queries a Behringer X32 / Midas M32 console or a Behringer X-Air / Midas MR mixer over its OSC remote protocol (UDP) for model, network name and firmware. Optionally flags a different console name, a muted main bus or muted input channels. Degraded = something answered but is not a console of this family, or an enabled assertion failed; Offline = no reply. Channel mutes reflect each channel’s own mute; mute groups and DCA mutes are not included.',
    Setup: [
      'Point Address at the console. X32 and M32 listen on UDP 10023; X-Air (XR12/16/18) and MR mixers listen on UDP 10024, so set Port to 10024 for those.',
      'No console configuration is required; the OSC remote is always on. The console replies to the port the request came from, so no firewall rule is needed on ShowTrak for an inbound port.',
      'To check the console name, enter the network name shown under Setup → Network (e.g. X32-02-4A-53).',
    ],
    Links: [
      {
        Label: 'X32/M32 OSC protocol (P. Maillot)',
        Url: 'https://github.com/bitfocus/companion-module-behringer-x32/blob/master/docs/X32-OSC.pdf',
      },
      {
        Label: 'Companion X32 module',
        Url: 'https://github.com/bitfocus/companion-module-behringer-x32',
      },
    ],
  },
  'qsys-core': {
    Summary:
      'Q-SYS Core health over Q-SYS Remote Control (QRC, JSON-RPC 2.0 on TCP 1710). Reads platform, state (Active / Standby / Idle), running design, redundancy and emulator flags and the Core status in one read-only session. Degraded by default when the Core status is not OK or the Core is not Active; enable the design and Named Control toggles to also assert the running design and individual control values. Turn on Check design devices to also read the status of the amplifiers (CX-Q, DPA-Q, SPA-Q), I/O frames and peripherals (QIO, I/O-Frame, Core Flex I/O), NC Series cameras, PTZ-IP, I/O-USB and USB video bridges and TSC touch panels in the running design, plus amplifier channel Protect, Over Current and Short faults. Two actions, both confirmed before sending and only sent to the Active Core: Load Snapshot recalls a snapshot from a named bank, with an optional ramp, and Set Named Control sets one Named Control to a value. Works with hardware Cores and the Q-SYS Designer emulator.',
    Setup: [
      'Enable the Q-SYS Remote Control Protocol (JSONRPC) service, TCP 1710, for the Core LAN adapter ShowTrak can reach, in Core Manager → Network → Services (the service label varies by Q-SYS version).',
      'When Access Control is enabled, create a user with an external-control PIN in Q-SYS Administrator and enter it as User and PIN. Leave both blank when Access Control is off.',
      'For a redundant pair, add one check per Core and turn off Require Active state on the backup Core’s check, which sits in Standby by design.',
      'To assert controls, add each control to Named Controls in Q-SYS Designer, redeploy, and list them as Name=Value, e.g. MainMute=unmuted or MainGain=-6. Controls are read only while the Core is Active.',
      'To check design devices, Q-SYS must be told that outside systems may read them. In Q-SYS Designer, select each device’s Status component (and, for amplifier channel faults, its Amp Output component), open Properties, and set Script Access to External or All. The default, None, hides the component from ShowTrak completely. Save to the Core and run the design again.',
      'Choose Find them in the design to check every exposed device in the ticked categories, or Only the devices listed to name devices by the Code Name shown in their Properties. The debug panel lists exposed components that matched no category, with their type, so they can be listed by name instead.',
      'Devices are read only while the Core is Active. A device that is not required, or not yet paired, shows as Not Present; Q-SYS does not count that as a fault, so neither does ShowTrak unless Flag Not Present devices is on.',
      'Load Snapshot needs the snapshot bank’s name as given in Q-SYS Designer and the snapshot number. Set Named Control needs the control in the Named Controls list; the controls this check already asserts are offered as choices. Both use the same user and PIN as the check.',
    ],
    Links: [
      {
        Label: 'QRC overview (Q-SYS Help)',
        Url: 'https://help.qsys.com/Content/External_Control_APIs/QRC/QRC_Overview.htm',
      },
      {
        Label: 'QRC commands (Q-SYS Help)',
        Url: 'https://help.qsys.com/Content/External_Control_APIs/QRC/QRC_Commands.htm',
      },
      {
        Label: 'Code Name and Script Access (Q-SYS Help)',
        Url: 'https://help.qsys.com/Content/Control_Scripting/Code_Name_Script_Access.htm',
      },
      {
        Label: 'Status values (Q-SYS Help)',
        Url: 'https://help.qsys.com/Content/Control_Scripting/status_overview.htm',
      },
      {
        Label: 'Amp Output, CX-Q / DPA-Q (Q-SYS Help)',
        Url: 'https://help.qsys.com/Content/Schematic_Library/cxq_amplifier.htm',
      },
      {
        Label: 'Q-SYS component types (Q-SYS developer community)',
        Url: 'https://github.com/Q-SYS-Communities-for-Developers/reference-files/blob/main/Lua%20Modules/ComponentSelector/init.lua',
      },
    ],
  },
  'yamaha-console': {
    Summary:
      'Yamaha digital mixing console health over Yamaha’s Remote Control Protocol (RCP, plain text on TCP 49280). Reads model, firmware version, device name and run mode without changing anything on the desk. Degraded by default when the console is not in its normal run mode; enable the model, alert-status and stereo-master toggles to check those too. Covers CL, QL, TF, DM3, DM7 and RIVAGE PM.',
    Setup: [
      'Point Address at the console’s control IP, the NETWORK (Ethernet) port set on the console’s network setup screen, not its Dante primary or secondary port.',
      'Consoles accept only a few simultaneous remote-control clients (Companion, StageMix and editors count). ShowTrak connects for one query burst per interval and disconnects.',
      'Check stereo master is on reads MIXER:Current/St/Fader/On for the first stereo bus (ST L and ST R). Other Yamaha products (RIO, Tio, DME) report it as unsupported.',
    ],
    Links: [
      {
        Label: 'Yamaha RCP specification (DME7, same protocol family)',
        Url: 'https://data.yamaha.com/files/download/other_assets/8/1623778/DME7_remote_control_protocol_spec_v100_en.pdf',
      },
      {
        Label: 'Bitfocus Companion yamaha-rcp module',
        Url: 'https://github.com/bitfocus/companion-module-yamaha-rcp',
      },
    ],
  },
  'powersoft-amp': {
    Summary:
      'Queries a Powersoft X Series or Canali DSP amplifier (Duecanali, Quattrocanali, Ottocanali) over its UDP control protocol for the model, serial number, standby state, amplifier and channel alarms, and output mutes. Optionally flags standby, amplifier faults (mains phase, converter, AUX voltage, over-temperature, fan), channel faults (over-temperature, rail voltage, low load protection, thermal SOA, AUX current, other), input clip, muted outputs or a different serial number. Degraded = something answered but is not a Powersoft amplifier, or an enabled assertion failed; Offline = no reply. The check itself only reads; the Power On, Standby, Mute Output and Unmute Output actions are sent only when an operator presses them.',
    Setup: [
      'Point Address at the amplifier. It listens on UDP 1234 and replies to the port the request came from, so no inbound firewall rule is needed on ShowTrak.',
      'No amplifier configuration is required. Powersoft discourages using this protocol to change settings alongside ArmoníaPlus: the check only reads, and the actions change just standby and the output mutes.',
      'The mute actions use the output mute ("Way EQ" in Armonía), one channel or all of them. Channels are numbered from 1.',
      'Some alarms (mains phase, AUX voltage, power supply and moderate/high over-temperature, thermal SOA, AUX current) are reported by X Series amplifiers only.',
      'To check the serial number, enter the serial shown in ArmoníaPlus.',
    ],
    Links: [
      {
        Label: 'Powersoft X Series / Canali DSP UDP protocol (PDF)',
        Url: 'https://github.com/bitfocus/companion-module-powersoft-amplifiers/blob/main/docs/API_for_X_T_Canali-DSP_0.16.pdf',
      },
      {
        Label: 'Companion Powersoft module',
        Url: 'https://github.com/bitfocus/companion-module-powersoft-amplifiers',
      },
    ],
  },
  'dbaudio-amp': {
    Summary:
      'd&b audiotechnik amplifier health over AES70 (OCA), using the OCP.1 binary protocol on TCP. Reads model, firmware, device name, serial number, device state, power (on or standby) and each channel’s mute, input signal (ISP), limiter (GR) and overload (OVL) indicators in one read-only session. Degraded by default when the amplifier is in standby, reports an error or a channel is in overload; enable the mute, limiting, input signal and device name toggles to check those too. Covers D20, D40, D80, 10D, 30D, 40D and 5D.',
    Setup: [
      'Connect the amplifier’s Ethernet port to a network ShowTrak can reach and give it an IP address (d&b R1 or the amplifier’s front panel shows it). The amplifier must be on the same network that d&b R1 uses to control it.',
      'Leave Amplifier model on Detect automatically, or pick the model to skip the port search. D20, D80, 10D and 30D use port 30013; D40, 40D and 5D use port 50014.',
      'Overload is a momentary indicator, so a check only sees an overload that is happening as it runs.',
      'To catch a swapped amplifier, turn on Check device name and enter the name set in R1.',
      'The Power On, Standby, Mute Channel and Unmute Channel actions act on the same power and channel mute that R1 shows. If Power On reports that the object was not found, pick the amplifier model instead of Detect automatically.',
    ],
    Links: [
      {
        Label: 'd&b OCA / AES70 overview',
        Url: 'https://www.dbaudio.com/global/en/solutions/signal-distribution-and-networking/ocaaes70/',
      },
      {
        Label: 'AES70 standards (OCA Alliance)',
        Url: 'https://www.ocaalliance.com/resources/standards__specifications/',
      },
      {
        Label: 'NanoOcp d&b object definitions (GitHub)',
        Url: 'https://github.com/ChristianAhrens/NanoOcp/blob/main/Source/Ocp1ObjectDefinitions.h',
      },
      {
        Label: 'Companion d&b amps module (GitHub)',
        Url: 'https://github.com/bitfocus/companion-module-dbaudiotechnik-amps',
      },
    ],
  },
  'biamp-tesira': {
    Summary:
      'Biamp Tesira health over the Tesira Text Protocol (TTP) on Telnet, TCP 23. Reads model, serial number, firmware, hostname, network interface status and the active fault list in one read-only session. Degraded by default while the device has an active fault, including faults on expanders it proxies; enable the port and attribute toggles to also require link on named network ports and assert individual block attributes. Works with Tesira SERVER and SERVER-IO, TesiraFORTÉ and TesiraLUX.',
    Setup: [
      'Enable Telnet on the device: in Tesira software open Device Maintenance → Network Settings and tick Telnet under Services. Telnet has been off by default since 2016-era firmware.',
      'On an unprotected system leave the username and password as default / default. On a protected system enter a user configured in the system. The check only reads, so an observer-level user is enough for it; the Recall Preset, Mute and Unmute actions need a controller-level user or higher.',
      'The actions recall a preset by ID (such as 1001) or by name, and mute or unmute one channel of a level or mute block by its instance tag. Each press opens its own short session using the same port and login as the check.',
      'Add one check per Tesira server-class device. The fault list covers the device you connect to and any expanders that use it as their proxy, not other servers in the system.',
      'To assert block attributes, list each as instance tag, attribute and index, then =expected value, e.g. Level1 mute 1=false or Level1 level 1=-10. Instance tags are case sensitive; the Tesira Command String Calculator shows the right attribute names.',
      'SSH (TCP 22) is not supported; the check uses Telnet only.',
    ],
    Links: [
      {
        Label: 'Tesira Text Protocol (Biamp Cornerstone)',
        Url: 'https://support.biamp.com/Tesira/Control/Tesira_Text_Protocol',
      },
      {
        Label: 'TTP fault responses (Biamp Cornerstone)',
        Url: 'https://support.biamp.com/Tesira/Control/Tesira_TTP_fault_responses',
      },
      {
        Label: 'DEVICE attributes (Tesira Help)',
        Url: 'https://tesira-help.biamp.com/System_Control/Tesira_Text_Protocol/Attribute_tables/Service_Addresses/Device.html',
      },
      {
        Label: 'Telnet negotiation (Tesira Help)',
        Url: 'https://tesira-help.biamp.com/System_Control/Tesira_Text_Protocol/Telnet.htm',
      },
      {
        Label: 'TTP security and login (Tesira Help)',
        Url: 'https://tesira-help.biamp.com/System_Control/Tesira_Text_Protocol/TTP_Security.htm',
      },
    ],
  },
  'symetrix-dsp': {
    Summary:
      'Symetrix Composer DSP health over the Composer Control Protocol (plain text on TCP 48631). Confirms the unit answers commands (NOP), and reads its firmware version report and the last preset loaded, all read-only. The protocol has no fault or status command, so health beyond that comes from control numbers: enable the toggles to assert the loaded preset and the values of listed control numbers, such as the Status LEDs on Composer’s power supply and thermal diagnostics panels. Works with Radius NX, Edge, Prism, Solus NX and other Composer units.',
    Setup: [
      'No setup is needed on the unit for the connectivity and version check: the control port is always on TCP 48631.',
      'To check health, give control numbers to what matters in Composer, e.g. the Status LEDs on the Power Supply and Thermal diagnostics panels (0 = OK, 65535 = Failed), then push the site file. List them as 101=0, or with a comparison such as 205>=30000. Buttons and LEDs read 0 or 65535; on and off also work.',
      'Turn on Check last preset to confirm the expected preset is loaded. A unit that has not loaded a preset since it started reports none.',
      'The actions load a preset by number and set a control number to a position from 0 to 65535. Set Control offers the control numbers listed in the control assertions. Each press opens its own short session and closes it as soon as the unit answers.',
      'A unit accepts six TCP control sessions and closes the least recently used one when a seventh connects. If a control system already holds six, this check or an action can displace one of them.',
    ],
    Links: [
      {
        Label: 'Composer Control Protocol (Symetrix)',
        Url: 'https://composer-docs.symetrix.co/control/reference-topics/control-protocol/CP_Introduction.html',
      },
      {
        Label: 'Control commands: GS2, GPR, CS, LP (Symetrix)',
        Url: 'https://composer-docs.symetrix.co/control/reference-topics/control-protocol/CP_Control_Commands.html',
      },
      {
        Label: 'Setup commands: NOP, V (Symetrix)',
        Url: 'https://composer-docs.symetrix.co/control/reference-topics/control-protocol/CP_Setup_Commands.html',
      },
      {
        Label: 'Parameter notes: diagnostics values (Symetrix)',
        Url: 'https://composer-docs.symetrix.co/control/reference-topics/control-protocol/CP_Parameter_Notes.html',
      },
    ],
  },
  'tascam-mx8a': {
    Summary:
      'TASCAM MX-8A matrix mixer health over TEAC’s Ethernet control protocol (plain text on TCP 54726). Logs in, then reads the model, firmware version, serial number, sample rate and test tone state, all read-only. Can also show live input and output levels while the monitor’s view is open, and output levels on the dashboard tile. The protocol has no fault or temperature status, so health is the unit’s settings: Degraded while the test tone is on, and optionally while listed inputs, mix buses or outputs are muted. Operator actions identify the unit, stop the test tone, mute or unmute a channel and reboot; mute and reboot ask for confirmation first.',
    Setup: [
      'Give the unit a fixed IP address in MX Connect, and point Address at it. The control port is always TCP 54726.',
      'If a network password is set in MX Connect, enter it in Password. A new unit has none, so leave it blank.',
      'The unit accepts only one control connection at a time. While MX Connect or a control system is connected, the check reads online but cannot read the unit’s settings, and the actions are refused. A controller that connects during the check’s short session is turned away and has to retry.',
      'To check mutes, turn on Check mutes and list the inputs, mix buses and outputs, 1 to 8, that should never be muted. A muted channel is named with the name given under Input, Mix bus or Output names.',
      'Turn on Show live input levels and Show live output levels to see the eight input meters (pre-fader) and eight output meters on the monitor’s Status tab. They stream only while that view is open, on the desktop or in the Web UI. Meanwhile ShowTrak holds the unit’s only control connection, so MX Connect or a control system cannot connect until the view is closed. The check keeps running over the same connection.',
      'Turn on Live input control or Live output control to add a fader and a mute button under each channel’s meter in the monitor view. Changes go to the unit straight away, over the same connection. Fader moves are written to the audit log when the fader is let go, and mutes when pressed. In the Web UI they need Edit mode and monitoring management, like the actions.',
      'Give each input, mix bus and output a name under Input, Mix bus and Output names; a blank box keeps the default (Channel 1, Mix 1, Output 1). The names are used on the meters, the tile and in the check’s messages, and the unit itself is not changed. Treat as silence below hides the unit’s noise floor: a meter under it reads −∞.',
      'Turn on Show levels on the tile and tick the inputs, mix buses and outputs to draw their meters at the bottom of the monitor’s dashboard tile, in place of the reply time. This needs the MX-8A check to be the monitor’s only check, and shows only while the monitor is healthy: a degraded or offline tile shows its usual text. The tile meters stream whenever a dashboard is open and visible, so ShowTrak then holds the unit’s only control connection almost all the time.',
    ],
    Links: [
      {
        Label: 'MX-8A/DCP Series RS-232C/Ethernet protocol (TASCAM)',
        Url: 'https://tascam.jp/downloads/products/tascam/mx-8a/mx_dcp_protocolspec_v100_e.pdf',
      },
    ],
  },
  'allen-heath-console': {
    Summary:
      'Allen & Heath console health over the MIDI over TCP protocol (TCP 51325, or 51328 for a dLive Surface). On dLive and Avantis it asks for the name of Input 1, which proves the console is answering; an SQ has no such query, so without mute checks only the connection is tested. Optional checks flag a muted main mix (Main 1 on dLive, LR on SQ) and muted input channels on dLive and SQ. Avantis documents no mute query, so mutes are not read there. The check only sends documented queries. Operator actions recall a scene and mute or unmute an input channel; recall and mute ask for confirmation first.',
    Setup: [
      'Choose the console family, and point Address at the console: the dLive MixRack (port 51325) or Surface (port 51328), the Avantis, or the SQ network port. The encrypted ports (51327 and 51329) are not supported.',
      'Set Base MIDI channel to the channel set under Utility, Control, MIDI on dLive and Avantis (Avantis ships set to 12), or Utility, General, MIDI on SQ. With the wrong channel the console stays silent and the check reads offline.',
      'SQ mute checks need SQ firmware 1.5.0 or later. Older SQ firmware may treat the query as a mute toggle, so leave them off on older desks.',
      'The current scene is not reported: these consoles only send a scene number when a scene is recalled, and have no query for it.',
      'Mute checks read each channel’s own mute. Mute groups and DCA mutes are not reflected.',
      'Actions use the same base MIDI channel, so set it correctly before pressing one: a wrong channel would act on a different kind of channel. On dLive and Avantis the console must answer a name query before the action is sent. Scene recall on dLive needs the MixRack (port 51325), because the Surface treats the same message as a cue recall.',
    ],
    Links: [
      {
        Label: 'dLive MIDI over TCP/IP protocol V2.0',
        Url: 'https://www.allen-heath.com/content/uploads/2024/06/dLive-MIDI-Over-TCP-Protocol-V2.0.pdf',
      },
      {
        Label: 'SQ MIDI protocol (Issue 5)',
        Url: 'https://www.allen-heath.com/content/uploads/2023/11/SQ-MIDI-Protocol-Issue5.pdf',
      },
      {
        Label: 'Avantis MIDI TCP/IP protocol',
        Url: 'https://support.allen-heath.com/hc/en-gb/articles/45146889174801-Avantis-MIDI-TCP-IP-Protocol',
      },
      {
        Label: 'Bitfocus Companion allenheath-dlive module',
        Url: 'https://github.com/bitfocus/companion-module-allenheath-dlive',
      },
      {
        Label: 'Bitfocus Companion allenheath-sq module',
        Url: 'https://github.com/bitfocus/companion-module-allenheath-sq',
      },
    ],
  },
  'digico-console': {
    Summary:
      'DiGiCo SD and Quantum console health over the DiGiCo Pad (iPad) OSC interface. Reads the console name, the loaded session file and the current snapshot index. Optional checks flag a different session and muted input channels. The check only sends "/?" queries. Operator actions fire a snapshot and mute or unmute an input channel; each is sent once, only after the console has answered. Offline means the console did not answer, which is usually the External Control setup.',
    Setup: [
      'On the console, open System, External Control, set Enable External Control to Yes and add a DiGiCo Pad device with this computer’s IP address. Enable it.',
      'Set that device’s Send port to this check’s Listen port (default 7000) and its Rcv port to the Console receive port (default 7001). The console sends replies only to that IP and Send port, so the Listen port must be free on this computer (close Companion’s DiGiCo module if it uses the same port).',
      'Under Commands Allowed, load the iPad command file for the console (iPadv2sd8-9-11-12 on SD8, SD9, SD11 and SD12, ipad_q3 on Quantum). Without it the console ignores the queries.',
      'Current snapshot is the snapshot’s position in the list, not its number on the surface, so it is shown but not checked. Fire Snapshot takes the same position number.',
    ],
    Links: [
      {
        Label: 'Bitfocus Companion digico-osc module (command table)',
        Url: 'https://github.com/bitfocus/companion-module-digico-osc',
      },
      {
        Label: 'DiGiCo: generic OSC control on the SD range',
        Url: 'https://digico.biz/digico-opens-up-the-sd-range-with-generic-osc-control/',
      },
    ],
  },
  'behringer-wing': {
    Summary:
      'Queries a Behringer WING, WING Rack or WING Compact over its OSC remote protocol (UDP 2223) for the model, console name, serial and firmware, plus the clock, the open show and the active scene. Optionally flags a different console name, an unlocked clock or an unexpected clock source or sample rate, AES50 ports or StageConnect not reporting OK, a different show or scene, or listed strips that are muted (or whose faders are at −∞). Degraded = something answered but is not a WING, or an enabled check failed; Offline = no reply. A channel’s mute is its own mute button; DCA and mute group mutes are listed as their own strips.',
    Setup: [
      'Point Address at the console. WING answers OSC on UDP 2223, and the OSC server is always on.',
      'The console replies to the port the request came from, so ShowTrak needs no inbound firewall rule, and Companion or a tablet on the same computer is not affected.',
      'List strips as Main 1, Ch 12, Bus 3, Aux 2, Mtx 1, DCA 4 or Mgrp 1.',
      'Show and scene names can be entered bare (SHOW2, scene_1) or as the console shows them (I:SHOW2/scene_1.snap).',
      'Scene actions need a show to be open on the console. Scene numbers are positions in the open show’s list, starting at 1.',
    ],
    Links: [
      {
        Label: 'WING Remote Protocols (P. Maillot)',
        Url: 'https://docs.rs/crate/libwing/latest/source/Wing-Remote-Protocols.pdf',
      },
      {
        Label: 'Maillot’s WING tools and docs',
        Url: 'https://sites.google.com/site/patrickmaillot/wing',
      },
      {
        Label: 'Companion module: Behringer WING (Bitfocus)',
        Url: 'https://github.com/bitfocus/companion-module-behringer-wing',
      },
    ],
  },
  'clearcom-arcadia': {
    Summary:
      'Clear-Com Arcadia Central Station and FreeSpeak Edge base over the CCM REST API (HTTP or HTTPS). Each interval it signs in as admin when needed and makes three read-only requests: station model and firmware, every beltpack’s online state, role, battery, runtime, RSSI and link quality, and the role list. Battery is checked by default: Degraded when a monitored beltpack is at or below the percentage or minutes threshold. Listed roles or beltpacks must be online; link quality is opt-in.',
    Setup: [
      'Point Address at the station’s management IP address and enter the admin password you use for its web page.',
      'List the roles that must always have a beltpack on, e.g. Stage Manager. Leave the list empty to check battery and link on every online beltpack.',
      'Wired packs and panels appear alongside wireless beltpacks; battery is only judged on those that report one.',
    ],
    Links: [
      {
        Label: 'Companion module: Clear-Com REST (reference client)',
        Url: 'https://github.com/bitfocus/companion-module-clearcom-rest',
      },
      {
        Label: 'Arcadia online manual (Clear-Com)',
        Url: 'https://clearcom.com/DownloadCenter/manuals/Arcadia_Online_Manual/Content/Topics/Upgrading.htm',
      },
    ],
  },
  'clearcom-freespeak-ii': {
    Summary:
      'Clear-Com FreeSpeak II base station (FSII-BASE-II) over its CCM web interface (HTTP, no login). Three read-only requests per interval read base status and firmware, and every beltpack’s online state, role, battery, runtime, RSSI and link quality. Battery is checked by default: Degraded when a monitored beltpack is at or below the percentage or minutes threshold. Listed roles or beltpacks must be online; link quality is opt-in.',
    Setup: [
      'Point Address at the base station’s IP address. Leave Device ID at 1 unless the base is part of a linked system.',
      'List the roles that must always have a beltpack on, e.g. Stage Manager. Leave the list empty to check battery and link on every online beltpack.',
      'The base’s web interface has no authentication. Keep it on an isolated production network.',
    ],
    Links: [
      {
        Label: 'Companion module: Clear-Com FreeSpeak II (reference client)',
        Url: 'https://github.com/bitfocus/companion-module-clearcom-freespeakii',
      },
    ],
  },
  greengo: {
    Summary:
      'Wired Green-GO devices running Green-GO’s OSC remote script (OSC over UDP). Each interval asks the device for its state with the script’s read request and listens for its heartbeat, every 3 seconds. Online when the device answers or its heartbeat is recent. Reports each channel’s members, talk, call and listen state; Degraded when a channel listed as needing members has none. Wireless WBPX beltpacks and WAA antennas cannot run the script.',
    Setup: [
      'Add osc-remote.gg5t to the Green-GO configuration, set remoteIP to this computer’s IP address and controlPort to a free UDP port, compile it, and load it on the device.',
      'Enter the device’s IP address in Address and the script’s controlPort in Control port.',
      'The script sends to one remoteIP only, so a device reporting to ShowTrak cannot report to Companion at the same time.',
      'Allow the control port through this computer’s firewall.',
    ],
    Links: [
      {
        Label: 'Green-GO Companion guide (script setup)',
        Url: 'https://manual.greengoconnect.com/en/guides/companion/',
      },
      {
        Label: 'osc-remote.gg5t script',
        Url: 'https://github.com/bitfocus/companion-module-greengo-intercom/blob/master/osc-remote.gg5t',
      },
    ],
  },
  'dbaudio-ds100': {
    Summary:
      'd&b audiotechnik DS100 / DS100M Signal Engine (d&b Soundscape: En-Scene and En-Space) over the d&b OSC protocol on UDP. Reads the device name, firmware, general error flag and error text, status text, audio network sync, matrix size, current scene and En-Space room. Degraded by default when the DS100 raises its error flag or the audio network is not in sync; enable the name, scene, En-Space room and output mute toggles to check those too. Scene recall, next and previous are separate operator actions.',
    Setup: [
      'Give the DS100 an IP address ShowTrak can reach (d&b R1 shows it) and enter it as the address. The DS100 listens for OSC on UDP 50010.',
      'The DS100 always sends its replies to UDP 50011 on the computer that asked, so a firewall on this computer must allow incoming UDP 50011.',
      'Only one program on this computer can receive on UDP 50011. If a Soundscape controller (the d&b Soundscape plug-in, Companion’s d&b DSP module or another OSC controller) runs on the same computer, the check reports that the port is in use; run ShowTrak or that controller on a different computer.',
      'To catch a swapped unit, turn on Check device name and enter the name set in R1.',
      'Scenes are created in R1. Enter the expected scene as shown there, e.g. 7 or 12.05. The current scene and the En-Space room need DS100 firmware that reports them; the matrix size needs V3.00.01 or later.',
      'Recall Scene, Next Scene and Previous Scene change the show and ask for confirmation. Each is sent once and then confirmed by reading the scene back.',
    ],
    Links: [
      {
        Label: 'd&b OSC protocol for DS100 (PDF)',
        Url: 'https://www.dbaudio.com/assets/products/downloads/manuals-documentation/electronics/dbaudio-osc-protocol-ds100-1.3.12-en.pdf',
      },
      {
        Label: 'DS100 Signal Engine (d&b)',
        Url: 'https://www.dbaudio.com/global/en/products/electronics/ds100',
      },
      {
        Label: 'd&b Soundscape DAW plug-in (GitHub)',
        Url: 'https://github.com/dbaudio-soundscape/db-Soundscape-DAW-Plugins',
      },
      {
        Label: 'Companion module: d&b DSP (Bitfocus)',
        Url: 'https://github.com/bitfocus/companion-module-dbaudiotechnik-dsp',
      },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
