// Fixtures for the renderer-audio-devices*.test.js files: the capability sets
// a client reports per platform, and builders for an audio endpoint, a client
// carrying an audio report, and an endpoint's critical conditions. Each builder
// takes overrides: endpoint() and client() on top of a connected default
// MacBook Pro Speakers output on a macOS client, critical() on a two-channel
// 48 kHz baseline that requires the default device.

const MAC_CAPS = {
  DefaultDevice: true,
  Channels: true,
  SampleRate: true,
  Transport: true,
  InputVolume: 'default',
  OutputVolume: 'default',
  InputMute: 'none',
  OutputMute: 'default',
};
const FULL_CAPS = {
  ...MAC_CAPS,
  InputVolume: 'device',
  OutputVolume: 'device',
  InputMute: 'device',
  OutputMute: 'device',
};
const ALSA_CAPS = {
  DefaultDevice: false,
  Channels: false,
  SampleRate: false,
  Transport: false,
  InputVolume: 'none',
  OutputVolume: 'none',
  InputMute: 'none',
  OutputMute: 'none',
};

function endpoint(overrides = {}) {
  return {
    EndpointID: 'coreaudio:output:apple-inc:macbook-pro-speakers',
    Direction: 'output',
    Name: 'MacBook Pro Speakers',
    Manufacturer: 'Apple Inc.',
    Transport: 'builtin',
    Channels: 2,
    SampleRate: 48000,
    IsDefault: true,
    Volume: 31,
    Muted: false,
    IsConnected: true,
    IsCritical: false,
    Missing: false,
    Issues: [],
    Critical: null,
    ...overrides,
  };
}

function client(overrides = {}, audio = {}) {
  return {
    UUID: 'c1',
    Version: '3.21.0',
    Online: true,
    OperatingSystem: 'macOS 15',
    AudioDevices: {
      SampledAt: 1,
      Status: { State: 'ok', Message: null, Platform: 'darwin', Backend: 'coreaudio' },
      Capabilities: MAC_CAPS,
      Endpoints: [endpoint()],
      ...audio,
    },
    ...overrides,
  };
}

function critical(overrides = {}) {
  return {
    EndpointID: 'x',
    Channels: 2,
    SampleRate: 48000,
    RequireDefault: true,
    RequireUnmuted: false,
    MinVolume: null,
    MaxVolume: null,
    ...overrides,
  };
}

module.exports = { MAC_CAPS, FULL_CAPS, ALSA_CAPS, endpoint, client, critical };
