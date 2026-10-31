// App preferences: per-computer settings kept in localStorage (the app:// origin is stable).
// Show-specific settings live in the show file instead.

export const PREF_DEFAULTS = {
  // Playback
  goMode: 'standby', // 'standby': first GO arms the playhead cue, later GOs play | 'direct': every GO plays
  goLockout: 0.25, // seconds during which a second GO is ignored
  selectionFollowsPlayhead: true,
  playheadFollowsSelection: true,
  wrapAtEnd: false,
  stopAllFade: 0.5,
  doubleEscHardStop: true,
  skipSeconds: 5,
  countdownWarn: 10, // countdowns turn amber this many seconds before a cue ends (red in the last 5); 0 = off
  // Audio
  outputDeviceId: 'default',
  outputChannelStart: 0, // cue list plays on outputs start+1 / start+2 (Dante or multichannel interfaces)
  masterVolume: 0,
  streamLongFilesMB: 50, // audio files bigger than this play from disk instead of memory (0 = never)
  // Sound pad
  padOutputDeviceId: '', // '' = same device as the cue list
  padChannelStart: 0,
  padStopsWithStopAll: true,
  padKeysOnlyWhenOpen: false,
  // Playlist
  playlistOutputDeviceId: '', // '' = same device as the cue list
  playlistChannelStart: 0,
  playlistStopsWithStopAll: true,
  // Network link
  netEnabled: false,
  netRole: 'peer', // peer: mirror keystrokes both ways | main | backup: follows the main and can take over
  backupMuted: false, // a backup stays silent until the main is lost
  backupAutoTakeover: true, // unmute and take control when the main stops responding
  netName: '',
  // Remote control (iPad, Stream Deck, Companion)
  remoteEnabled: false,
  remotePort: 53080, // the iPad page and the HTTP commands
  remotePin: '',
  remoteScope: 'both', // 'both' | 'list' | 'pads': what remotes may control
  oscEnabled: true,
  oscPort: 53001,
  netGroup: 'show',
  netPort: 53535,
  netSend: true,
  netReceive: true,
  netPeers: '',
  // MIDI
  midiEnabled: true,
  midiGo: null,
  midiStopAll: null,
  midiPauseAll: null,
  midiPadWindow: null,
  // Video
  videoDisplayId: null,
  videoWindowed: false,
  videoBackground: '#000000',
  videoAutoOpen: true,
  // New cues
  autoNumber: true,
  numberStep: 1,
  autoTarget: true,
  defaultContinue: 'none',
  defaultPreWait: 0,
  defaultPostWait: 0,
  defaultFadeDuration: 5,
  defaultFadeCurve: 'scurve',
  defaultAudioFadeIn: 0,
  defaultAudioFadeInCurve: 'scurve',
  defaultAudioFadeOut: 0,
  defaultAudioFadeOutCurve: 'scurve',
  defaultImageDuration: 0,
  defaultVideoFit: 'contain',
  defaultVisualFadeIn: 0,
  defaultVisualFadeOut: 0,
  // Appearance
  theme: 'dark', // dark | midnight | light
  accent: 'blue', // blue | green | amber | violet | pink (selection and focus)
  goColor: 'green', // green | blue | white
  density: 'compact', // compact | comfortable | large
  fontSize: 13,
  goSize: 'large', // small | medium | large | huge
  showTargetColumn: true,
  showPreWaitColumn: true,
  showPostWaitColumn: true,
  showNotesColumn: false,
  showLevelColumn: true,
  showActivePanel: true,
  showInspector: true,
  showTransport: true,
  inspectorHeight: 300,
  columnWidths: {}, // { name: 220, action: 150, ... } set by dragging the cue list header; missing = default
  activeWidth: 248,
  // Keyboard
  goKey: 'Space', // older setting, migrated into keymap
  keymap: null, // { go: ['Space'], stopAll: ['Escape'], ... } — see keys.js
  confirmDelete: false,
  // Files
  reopenLastShow: false,
  lastShowPath: '',
};

const KEY = 'cueline.prefs.v1';
const listeners = new Set();
let current = load();

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    return { ...PREF_DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...PREF_DEFAULTS };
  }
}

function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* storage unavailable */ }
}

export const prefs = new Proxy({}, {
  get: (_t, k) => current[k],
  set: (_t, k, v) => { setPref(k, v); return true; },
});

export function setPref(key, value) {
  if (current[key] === value) return;
  current[key] = value;
  persist();
  for (const fn of listeners) fn(key, value);
}

export function resetPrefs(keys = null) {
  for (const k of keys || Object.keys(PREF_DEFAULTS)) current[k] = PREF_DEFAULTS[k];
  persist();
  for (const fn of listeners) fn('*', null);
}

// Picks up changes another window saved (the sound pad window follows the show window's theme).
export function reloadPrefs() {
  current = load();
  for (const fn of listeners) fn('*', null);
}

export function onPrefChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
