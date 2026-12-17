// What the Script Manager shows about a script's platforms and files: the
// platform list, the current machine's platform, path normalisation, file
// icons and the per-platform OS chips. Split out of script-manager.ts, which
// re-exports all of it.
import { Safe } from './utils';

// Platform display metadata, in preferred display order.
export const SCRIPT_MANAGER_PLATFORMS = [
  { key: 'Windows', icon: 'bi-windows', label: 'Windows' },
  { key: 'macOS', icon: 'bi-apple', label: 'macOS' },
  { key: 'Linux', icon: 'bi-ubuntu', label: 'Linux' },
];

// Minimal shape needed to render the per-platform OS chips. Satisfied by both
// ScriptManagerEntry rows and the synthesized template-preview objects.
interface ScriptOSChipsSource {
  platforms?: Record<string, string>;
  compatiblePlatforms?: string[];
}

export function GetScriptManagerPlatformKey() {
  const ua = String(navigator.userAgent || '').toLowerCase();
  const platform = String(navigator.platform || '').toLowerCase();
  if (platform.includes('win') || ua.includes('windows')) return 'Windows';
  if (platform.includes('mac') || ua.includes('mac os')) return 'macOS';
  return 'Linux';
}

export function NormalizeScriptManagerPath(Value: unknown) {
  return String(Value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

// Pick a Bootstrap icon for a file based on its extension.
export function ScriptManagerFileIcon(FilePath: string) {
  const Lower = String(FilePath || '').toLowerCase();
  const Ext = Lower.includes('.') ? Lower.slice(Lower.lastIndexOf('.')) : '';
  switch (Ext) {
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.command':
    case '.bat':
    case '.cmd':
    case '.ps1':
      return 'bi-terminal';
    case '.exe':
      return 'bi-windows';
    case '.py':
      return 'bi-filetype-py';
    case '.js':
      return 'bi-filetype-js';
    case '.json':
      return 'bi-filetype-json';
    case '.txt':
      return 'bi-filetype-txt';
    case '.md':
      return 'bi-filetype-md';
    default:
      return 'bi-file-earmark';
  }
}

export function RenderScriptManagerOSChips(Script: ScriptOSChipsSource) {
  const Platforms = Script.platforms || {};
  const Compatible = new Set(Script.compatiblePlatforms || []);
  return SCRIPT_MANAGER_PLATFORMS.map((p) => {
    const Path = typeof Platforms[p.key] === 'string' ? Platforms[p.key]!.trim() : ''; // typeof guard ensures string

    // Always show every platform and mark missing paths in red so authoring
    // gaps are immediately visible.
    if (!Path) {
      return `<span class="script-manager-os-chip missing" title="${p.label}: no script configured"><i class="bi ${p.icon}"></i>${p.label}</span>`;
    }

    const State = Compatible.has(p.key) ? 'compatible' : 'broken';
    const Title = Compatible.has(p.key)
      ? `${p.label}: ${Safe(Path)}`
      : `${p.label}: file "${Safe(Path)}" not found`;
    return `<span class="script-manager-os-chip ${State}" title="${Title}"><i class="bi ${p.icon}"></i>${p.label}</span>`;
  }).join('');
}
