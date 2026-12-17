// Per-method setup / usage help, surfaced in the check editor as an info panel
// below the method picker. Keyed by method ID. Kept in this module and its
// ./_info-<group> data files (rather than in each method file) so all editor
// copy lives in a few reviewable places; the registry attaches the matching
// entry to each method's public shape.
//
// This is informational only; it never affects how a check runs. When adding a
// new monitoring method, add its help to the data file for its group (see
// ./groups) and list it below (same discipline as registering it in index.ts).
//
// Style: state facts, not reassurances. Name supported vendors/ports/defaults
// explicitly rather than saying "most" or "best effort". Keep per-input hints on
// the setting's `Note` field (see MonitoringSettingField), not in Setup. Setup
// is for the sequence of actions, not for describing individual fields. Put
// specifications and API references in `Links`, not inline in the prose.
import type { MonitoringMethodInfo } from './types';
import { ShowControlInfo } from './_info-show-control';
import { LightingInfo } from './_info-lighting';
import { SoundInfo } from './_info-sound';
import { VideoInfo } from './_info-video';
import { PowerInfo } from './_info-power';
import { NetworkInfo } from './_info-network';
import { WebServicesInfo } from './_info-web-services';

// Every method's entry, in the order the methods were added.
const MethodInfo: Record<string, MonitoringMethodInfo> = {
  ping: WebServicesInfo.ping,
  'tcp-port': WebServicesInfo['tcp-port'],
  http: WebServicesInfo.http,
  'http-json': WebServicesInfo['http-json'],
  dns: WebServicesInfo.dns,
  qlab5: SoundInfo.qlab5,
  qlab4: SoundInfo.qlab4,
  'dante-device': SoundInfo['dante-device'],
  'sacn-universe': LightingInfo['sacn-universe'],
  'sacn-universe-priority': LightingInfo['sacn-universe-priority'],
  'artnet-universe': LightingInfo['artnet-universe'],
  eos: LightingInfo.eos,
  ma2: LightingInfo.ma2,
  ma3: LightingInfo.ma3,
  avolites: LightingInfo.avolites,
  chamsys: LightingInfo.chamsys,
  'ndi-source': VideoInfo['ndi-source'],
  'mqtt-topic': ShowControlInfo['mqtt-topic'],
  brightsign: VideoInfo.brightsign,
  'nut-ups': PowerInfo['nut-ups'],
  'snmp-ups': PowerInfo['snmp-ups'],
  'snmp-ups-v3': PowerInfo['snmp-ups-v3'],
  'watchout-status': VideoInfo['watchout-status'],
  'resolume-status': VideoInfo['resolume-status'],
  'companion-status': ShowControlInfo['companion-status'],
  'disguise-status': VideoInfo['disguise-status'],
  'millumin-status': VideoInfo['millumin-status'],
  pjlink: VideoInfo.pjlink,
  'snmp-projector': VideoInfo['snmp-projector'],
  hyperdeck: VideoInfo.hyperdeck,
  videohub: VideoInfo.videohub,
  atem: VideoInfo.atem,
  'artnet-node': LightingInfo['artnet-node'],
  'artnet-timecode': ShowControlInfo['artnet-timecode'],
  'shure-wireless': SoundInfo['shure-wireless'],
  'sennheiser-wireless': SoundInfo['sennheiser-wireless'],
  'x32-console': SoundInfo['x32-console'],
  pixera: VideoInfo.pixera,
  'obs-studio': VideoInfo['obs-studio'],
  'qsys-core': SoundInfo['qsys-core'],
  'yamaha-console': SoundInfo['yamaha-console'],
  '7thsense-delta': VideoInfo['7thsense-delta'],
  motive: VideoInfo.motive,
  'snmp-oid': WebServicesInfo['snmp-oid'],
  'powersoft-amp': SoundInfo['powersoft-amp'],
  'dbaudio-amp': SoundInfo['dbaudio-amp'],
  'biamp-tesira': SoundInfo['biamp-tesira'],
  'symetrix-dsp': SoundInfo['symetrix-dsp'],
  'tascam-mx8a': SoundInfo['tascam-mx8a'],
  'allen-heath-console': SoundInfo['allen-heath-console'],
  'digico-console': SoundInfo['digico-console'],
  'brompton-tessera': VideoInfo['brompton-tessera'],
  'barco-eventmaster': VideoInfo['barco-eventmaster'],
  'analogway-livepremier': VideoInfo['analogway-livepremier'],
  'aja-device': VideoInfo['aja-device'],
  'ptz-camera': VideoInfo['ptz-camera'],
  'datapath-fx4': VideoInfo['datapath-fx4'],
  'unifi-network': NetworkInfo['unifi-network'],
  'igmp-querier': NetworkInfo['igmp-querier'],
  'luminex-gigacore': NetworkInfo['luminex-gigacore'],
  'netgear-av': NetworkInfo['netgear-av'],
  'behringer-wing': SoundInfo['behringer-wing'],
  'ableton-link': ShowControlInfo['ableton-link'],
  'clearcom-arcadia': SoundInfo['clearcom-arcadia'],
  'clearcom-freespeak-ii': SoundInfo['clearcom-freespeak-ii'],
  greengo: SoundInfo.greengo,
  'dbaudio-ds100': SoundInfo['dbaudio-ds100'],
  'blackmagic-camera': VideoInfo['blackmagic-camera'],
  propresenter: VideoInfo.propresenter,
  'opengear-frame': VideoInfo['opengear-frame'],
  'shelly-gen2': PowerInfo['shelly-gen2'],
};

export { MethodInfo };
