// Check-editor help for the Show Control methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const ShowControlInfo = {
  'mqtt-topic': {
    Summary:
      'Connects to an MQTT broker, subscribes to a topic, and confirms a message arrives within the timeout. Retained messages arrive immediately on subscribe; non-retained topics require a publish within the timeout window to count as Online.',
    Setup: [
      'Set the broker address, port (1883, or 8883 for MQTT over TLS), and topic. MQTT wildcards are supported.',
    ],
  },
  'companion-status': {
    Summary:
      'Confirms a Bitfocus Companion instance is up by reaching its web admin over HTTP (default port 8000). Companion 3.x exposes no version or health JSON endpoint, so this verifies reachability only.',
    Setup: ['Point Address at the Companion machine. No Companion configuration is required.'],
  },
  'artnet-timecode': {
    Summary:
      'Passively listens for Art-Net timecode (ArtTimeCode) on UDP 6454 and confirms a source is sending it now. Online = packets from that source within the grace period. Degraded = packets keep arriving but the time has not advanced (opt-out), or the timecode type differs from the expected frame rate (opt-in). Many generators stop sending ArtTimeCode when their clock is stopped, so this check suits moments when timecode must be running.',
    Setup: [
      "Enter the timecode generator's source IP in the Address field.",
      'ShowTrak must be on the same network as the generator, with UDP 6454 allowed through the firewall.',
      'Optionally enable the frame-rate check and choose Film 24, EBU 25, Drop-frame 29.97 or SMPTE 30.',
    ],
    Links: [
      { Label: 'Art-Net 4 specification', Url: 'https://art-net.org.uk/downloads/art-net.pdf' },
    ],
  },
  'ableton-link': {
    Summary:
      'Passively listens for Ableton Link on UDP 20808 (multicast 224.76.78.75) and reports how many Link peers are on the network, how many separate sessions they form, their tempo and whether the transport is playing. ShowTrak only listens: it never joins the session, so it never appears in the apps’ peer count. Online = at least the minimum number of peers heard; Degraded = a session split, or a tempo or transport that is not what you expect.',
    Setup: [
      'Turn on Link in each app (in Live: Preferences → Link, Tempo & MIDI → Show Link Toggle, then switch Link on in the toolbar).',
      'Discovery is network-wide; the Address field is not used. ShowTrak must be on the same subnet or VLAN as the Link apps, and the network must pass multicast to 224.76.78.75.',
      'Link apps announce themselves every 250 ms. The first check after ShowTrak starts listening waits under a second for those announcements.',
      'The transport check needs Start Stop Sync turned on in at least one Link app; otherwise the transport state is unknown.',
      'When two sessions meet they merge within a second or two, so a brief split can show while an app joins.',
    ],
    Links: [
      { Label: 'Link source code (GitHub)', Url: 'https://github.com/Ableton/link' },
      { Label: 'Link documentation (Ableton)', Url: 'https://ableton.github.io/link/' },
      { Label: 'Ableton Link overview', Url: 'https://www.ableton.com/en/link/' },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
