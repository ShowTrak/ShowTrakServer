// Check-editor help for the Lighting methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const LightingInfo = {
  'sacn-universe': {
    Summary:
      'Passively listens for sACN (E1.31) streaming DMX and confirms a source is transmitting the given universe (1–63999). Online = packets seen recently from that source; Offline = none within the grace window.',
    Setup: [
      "Enter the transmitter's source IP in the Address field and set the universe.",
      'ShowTrak must be on the same network / VLAN as the sACN multicast traffic.',
    ],
  },
  'sacn-universe-priority': {
    Summary:
      'As the sACN universe check, but also asserts the stream arrives at a specific per-packet priority (0–200). Offline = no such universe from that source, or at a different priority than expected.',
    Setup: ['Enter the source IP, universe, and expected priority.'],
  },
  'artnet-universe': {
    Summary:
      'Passively listens for Art-Net (ArtDmx) on UDP 6454 and confirms a source is transmitting the given universe. Online = ArtDmx seen recently from that source.',
    Setup: [
      "Enter the transmitter's source IP and the Art-Net universe.",
      'ShowTrak must be on the same network as the Art-Net traffic to receive it.',
    ],
  },
  eos: {
    Summary:
      'Connects to an ETC Eos-family console (Eos Ti, Gio, Ion Xe, Element, ETCnomad) over OSC, measures round-trip liveness, and reads the software version, cue-list count and patch count in one connection. Acts as background OSC user 0 and never touches the live command line. Online when the console answers; enable the version and show toggles to also flag an unexpected version or an empty/default show.',
    Setup: [
      'On the console, enable OSC under Setup → System → Show Control → OSC (RX and TX).',
      'The default OSC port is TCP 3032, framed as OSC 1.0 (packet length). Use OSC 1.1 (SLIP) on port 3037.',
    ],
  },
  ma2: {
    Summary:
      'Connects to a grandMA2 console or onPC on its Telnet remote (TCP 30000) and confirms it responds as a grandMA2, sending no commands, so it is safe against a live desk. Enable the version or show toggle to also log in and check the software version or loaded show file.',
    Setup: [
      'Enable the Telnet remote under Setup → Console → Global Settings → Telnet (Login Enabled). It is off by default.',
      'Leave the login user and password blank for a read-only liveness check. The version and show toggles require credentials; use a dedicated Telnet user rather than a live operator account.',
    ],
  },
  ma3: {
    Summary:
      'Confirms a grandMA3 console or onPC is reachable by opening and immediately closing a TCP connection to its Web Remote port (default 8080). Liveness only: grandMA3 exposes no safe read-only status API over the network, and opening a full Web Remote session can crash a live console.',
    Setup: ['Enable the Web Remote on the console under the Network menu.'],
  },
  avolites: {
    Summary:
      'Connects to an Avolites Titan console over the Titan WebAPI (HTTP, TCP 4430) and reads the software version and current show name. Read-only: it issues only /titan/get requests. Not available on Titan One / T1. Online when the WebAPI answers; enable the version and show toggles to also flag an unexpected version or a wrong loaded show.',
    Setup: [
      'Enable the WebAPI on the console. If the port is refused, the check reports that it needs enabling.',
    ],
  },
  chamsys: {
    Summary:
      'Connects to a ChamSys MagicQ console over its built-in web server (HTTP, default TCP 8080), confirms it responds as MagicQ, and reads the software version where the page exposes it. The web server is used rather than OSC because MagicQ OSC has no query/echo and a stray message can fire a playback. Enable the version toggle to flag an unexpected software version.',
    Setup: ['Enable the web server under Setup → Network Settings.'],
  },
  'artnet-node': {
    Summary:
      'Unicasts an ArtPoll to an Art-Net node on UDP 6454 and reads its ArtPollReply: short and long name, node report, firmware, OEM/ESTA codes, MAC and the status of every DMX port (merging the replies of nodes with more than four ports). Online = a reply after the poll within the timeout. Degraded = a port reports a DMX output short or input receive errors, the node report carries a fault code, or (opt-in) the name does not match.',
    Setup: [
      "Enter the node's IPv4 address in the Address field. Art-Net always uses UDP port 6454.",
      'ShowTrak must be on the same network as the node (usually the 2.x.x.x or 10.x.x.x Art-Net range) with UDP 6454 allowed through the firewall.',
      "Close other Art-Net software on the ShowTrak machine (consoles, DMX-Workshop) or run it elsewhere: with two applications bound to UDP 6454, the node's unicast reply can reach the other application instead.",
      "Optionally enable the name check and enter the node's short or long name.",
    ],
    Links: [
      { Label: 'Art-Net 4 specification', Url: 'https://art-net.org.uk/downloads/art-net.pdf' },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
