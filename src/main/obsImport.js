'use strict';
// Import OBS Studio scene collections (the JSON files in
// obs-studio/basic/scenes/) into a Cue Stream scene collection.

const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../shared/layout');

const SCREEN_TYPES = new Set(['monitor_capture', 'display_capture', 'xshm_input', 'pipewire-desktop-capture-source']);
const WINDOW_TYPES = new Set(['window_capture', 'game_capture', 'xcomposite_input', 'pipewire-window-capture-source']);
const CAMERA_TYPES = new Set(['dshow_input', 'av_capture_input', 'av_capture_input_v2', 'macos-avcapture', 'macos-avcapture-fast', 'v4l2_input']);
const MIC_TYPES = new Set(['wasapi_input_capture', 'coreaudio_input_capture', 'pulse_input_capture', 'alsa_input_capture', 'jack_output_capture']);
const DESKTOP_AUDIO_TYPES = new Set(['wasapi_output_capture', 'coreaudio_output_capture', 'pulse_output_capture', 'wasapi_process_output_capture', 'sck_audio_capture']);

const GLOBAL_AUDIO_KEYS = ['DesktopAudioDevice1', 'DesktopAudioDevice2', 'AuxAudioDevice1', 'AuxAudioDevice2', 'AuxAudioDevice3', 'AuxAudioDevice4'];

function obsColor(n, fallback) {
  // OBS stores colours as 0xAABBGGRR
  if (typeof n !== 'number') return fallback;
  const v = n >>> 0;
  const r = v & 0xff, g = (v >>> 8) & 0xff, b = (v >>> 16) & 0xff, a = ((v >>> 24) & 0xff) / 255;
  return `rgba(${r}, ${g}, ${b}, ${+a.toFixed(3)})`;
}

function baseType(id) {
  // OBS versioned ids look like text_gdiplus_v2 / color_source_v3
  return String(id || '').replace(/_v\d+$/, '');
}

function convertSource(src, warnings) {
  const s = src.settings || {};
  const t = baseType(src.versioned_id || src.id);
  const id = String(src.id || '');
  const out = {
    id: L.uid('src'), name: src.name || 'Untitled', settings: {},
    volume: typeof src.volume === 'number' ? src.volume : 1,
    muted: !!src.muted,
    monitor: src.monitoring_type === 1 || src.monitoring_type === 2,
    obsType: id,
  };
  if (SCREEN_TYPES.has(id) || (id === 'screen_capture' && (s.type === 0 || s.type === undefined))) {
    out.type = 'screen';
    out.settings = { captureKind: 'screen', hint: s.monitor_name || s.display_name || '', captureAudio: !!s.capture_audio };
    out.needsSetup = true;
  } else if (WINDOW_TYPES.has(id) || id === 'screen_capture') {
    out.type = 'screen';
    const win = String(s.window || s.application || '');
    out.settings = { captureKind: 'window', hint: win.split(':')[0] || win };
    out.needsSetup = true;
    if (id === 'game_capture') warnings.push(`"${out.name}" was a Game Capture; it has been converted to a window capture.`);
  } else if (CAMERA_TYPES.has(id)) {
    out.type = 'camera';
    out.settings = { hint: s.video_device_id || s.device_name || s.device || '' };
    out.needsSetup = true;
  } else if (MIC_TYPES.has(id)) {
    out.type = 'audio_in';
    out.settings = { hint: s.device_id || '' };
    out.needsSetup = true;
  } else if (DESKTOP_AUDIO_TYPES.has(id)) {
    out.type = 'audio_out';
    out.settings = {};
  } else if (t === 'image_source') {
    out.type = 'image';
    out.settings = { file: s.file || '' };
  } else if (t === 'slideshow') {
    out.type = 'image';
    const first = (s.files || [])[0];
    out.settings = { file: first ? (first.value || '') : '' };
    warnings.push(`Slideshow "${out.name}" was imported as a single image (first slide).`);
  } else if (t === 'ffmpeg_source') {
    out.type = 'media';
    const local = s.is_local_file !== false;
    out.settings = { file: local ? (s.local_file || '') : '', url: local ? '' : (s.input || ''), loop: !!s.looping, restartOnActivate: s.restart_on_activate !== false };
  } else if (t === 'vlc_source') {
    out.type = 'media';
    const first = (s.playlist || [])[0];
    out.settings = { file: first ? (first.value || '') : '', loop: s.loop !== false };
  } else if (t === 'text_gdiplus' || t === 'text_ft2_source') {
    out.type = 'text';
    const font = s.font || {};
    const isFt2 = t === 'text_ft2_source';
    out.settings = {
      text: s.read_from_file ? `[text from file: ${s.file || ''}]` : (s.text || ''),
      font: font.face || 'Arial',
      size: font.size || 64,
      bold: !!(font.flags & 1),
      italic: !!(font.flags & 2),
      color: obsColor(isFt2 ? s.color1 : s.color, '#ffffff'),
      outline: !!s.outline,
      outlineColor: obsColor(s.outline_color, '#000000'),
      outlineSize: s.outline_size || 2,
      align: s.align || 'left',
    };
  } else if (t === 'color_source') {
    out.type = 'color';
    out.settings = { color: obsColor(s.color, 'rgba(209, 209, 209, 1)'), width: s.width || 0, height: s.height || 0 };
  } else if (t === 'browser_source') {
    out.type = 'browser';
    const url = s.is_local_file ? (s.local_file ? 'file://' + s.local_file.replace(/\\/g, '/') : '') : (s.url || '');
    out.settings = { url, width: s.width || 800, height: s.height || 600, css: s.css || '' };
  } else if (id === 'scene') {
    out.type = 'scene';
  } else if (id === 'group') {
    out.type = 'group';
  } else {
    out.type = 'unsupported';
    out.settings = {};
    warnings.push(`"${out.name}" uses an OBS source type Cue Stream doesn't support yet (${id}); it was imported as a placeholder.`);
  }
  return out;
}

function naturalSize(src, H) {
  if (!src) return null;
  if (src.type === 'color') return { w: src.settings.width || H.width, h: src.settings.height || H.height };
  if (src.type === 'browser') return { w: src.settings.width, h: src.settings.height };
  if (src.type === 'scene') return { w: H.width, h: H.height };
  return null;
}

// Convert one OBS scene item's transform to a Cue Stream box in its parent space.
function convertTransform(item, nat) {
  const pos = item.pos || { x: 0, y: 0 };
  const scale = item.scale || { x: 1, y: 1 };
  const align = typeof item.align === 'number' ? item.align : (L.ALIGN_LEFT | L.ALIGN_TOP);
  const crop = { l: item.crop_left || 0, t: item.crop_top || 0, r: item.crop_right || 0, b: item.crop_bottom || 0 };
  const t = { x: 0, y: 0, w: 0, h: 0, rot: item.rot || 0, visible: item.visible !== false, crop, fit: 'stretch', flipH: false, flipV: false };
  const bt = item.bounds_type || 0;
  if (bt > 0 && item.bounds && item.bounds.x > 0 && item.bounds.y > 0) {
    t.w = item.bounds.x; t.h = item.bounds.y;
    const { ox, oy } = L.alignOffset(align, t.w, t.h);
    t.x = pos.x - ox; t.y = pos.y - oy;
    t.fit = bt === 1 ? 'stretch' : bt === 3 ? 'cover' : 'contain';
    if (scale.x < 0) t.flipH = true;
    if (scale.y < 0) t.flipV = true;
    return t;
  }
  t.pending = { sx: scale.x, sy: scale.y, align, px: pos.x, py: pos.y };
  if (nat) L.resolvePending(t, nat.w, nat.h);
  return t;
}

// Map a child transform (in group space) into the parent space of the group item.
function composeIntoGroup(child, groupItem, groupW, groupH) {
  const gs = groupItem.scale || { x: 1, y: 1 };
  const gAlign = typeof groupItem.align === 'number' ? groupItem.align : (L.ALIGN_LEFT | L.ALIGN_TOP);
  const gw = groupW * Math.abs(gs.x), gh = groupH * Math.abs(gs.y);
  const { ox, oy } = L.alignOffset(gAlign, gw, gh);
  const gx = (groupItem.pos ? groupItem.pos.x : 0) - ox;
  const gy = (groupItem.pos ? groupItem.pos.y : 0) - oy;
  const sx = Math.abs(gs.x), sy = Math.abs(gs.y);
  const out = { ...child, crop: { ...child.crop } };
  out.visible = child.visible && groupItem.visible !== false;
  if (child.pending) {
    out.pending = { ...child.pending, sx: child.pending.sx * sx, sy: child.pending.sy * sy, px: gx + child.pending.px * sx, py: gy + child.pending.py * sy };
  } else {
    out.x = gx + child.x * sx; out.y = gy + child.y * sy; out.w = child.w * sx; out.h = child.h * sy;
  }
  return out;
}

function importObsCollection(json, opts = {}) {
  const H = { width: opts.baseWidth || 1920, height: opts.baseHeight || 1080 };
  const V = { width: opts.verticalWidth || 1080, height: opts.verticalHeight || 1920 };
  const warnings = [];
  const raw = typeof json === 'string' ? JSON.parse(json) : json;
  if (!raw || !Array.isArray(raw.sources)) throw new Error('This does not look like an OBS scene collection (no "sources" list).');

  const byKey = new Map(); // uuid or name -> converted source
  const rawByName = new Map();
  const sources = {};
  const all = [...raw.sources, ...(raw.groups || [])];

  for (const src of all) {
    const conv = convertSource(src, warnings);
    sources[conv.id] = conv;
    if (src.uuid) byKey.set('uuid:' + src.uuid, conv);
    byKey.set('name:' + src.name, conv);
    rawByName.set(src.name, src);
    if (src.uuid) rawByName.set('uuid:' + src.uuid, src);
  }

  // Global audio devices (Desktop Audio, Mic/Aux) live at the top level.
  for (const key of GLOBAL_AUDIO_KEYS) {
    const src = raw[key];
    if (!src || !src.id) continue;
    const conv = convertSource(src, warnings);
    conv.global = true;
    sources[conv.id] = conv;
  }

  const lookup = (item) => (item.source_uuid && byKey.get('uuid:' + item.source_uuid)) || byKey.get('name:' + item.name);
  const lookupRaw = (item) => (item.source_uuid && rawByName.get('uuid:' + item.source_uuid)) || rawByName.get(item.name);

  const scenes = [];
  const sceneIdByName = new Map();
  const sceneRaws = raw.sources.filter((s) => s.id === 'scene');

  // order scenes by scene_order when present
  const order = (raw.scene_order || []).map((s) => s.name);
  sceneRaws.sort((a, b) => {
    const ia = order.indexOf(a.name), ib = order.indexOf(b.name);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
  });

  for (const sr of sceneRaws) {
    const sceneSrc = byKey.get('name:' + sr.name);
    const scene = { id: sceneSrc.id, name: sr.name, items: [] };
    sceneIdByName.set(sr.name, scene.id);
    const addItem = (srcConv, hT) => {
      if (!srcConv) return;
      const item = { id: L.uid('item'), sourceId: srcConv.id, locked: false, h: hT, v: null };
      if (hT.pending) item.v = { derive: true, visible: hT.visible };
      else item.v = L.deriveVertical(hT, H, V);
      scene.items.push(item);
    };
    for (const it of ((sr.settings || {}).items || [])) {
      const conv = lookup(it);
      if (!conv) { warnings.push(`Scene "${sr.name}": item "${it.name}" references a missing source and was skipped.`); continue; }
      if (conv.type === 'group') {
        const graw = lookupRaw(it) || {};
        const gs = graw.settings || {};
        const gW = gs.cx || H.width, gH = gs.cy || H.height;
        for (const child of (gs.items || [])) {
          const cconv = lookup(child);
          if (!cconv || cconv.type === 'group') continue;
          const ct = convertTransform(child, naturalSize(cconv, H));
          addItem(cconv, composeIntoGroup(ct, it, gW, gH));
        }
        continue;
      }
      addItem(conv, convertTransform(it, naturalSize(conv, H)));
    }
    scenes.push(scene);
  }

  // remove group pseudo-sources and scene sources that are only scenes (scenes are kept, as nested-scene sources)
  for (const [id, s] of Object.entries(sources)) if (s.type === 'group') delete sources[id];

  // drop sources that aren't used anywhere (OBS keeps orphans around), but keep global audio
  const used = new Set();
  for (const sc of scenes) for (const it of sc.items) used.add(it.sourceId);
  for (const [id, s] of Object.entries(sources)) {
    if (s.type === 'scene') continue; // scenes are always kept
    if (!s.global && !used.has(id)) delete sources[id];
  }

  if (raw.sources.some((s) => (s.filters || []).length)) warnings.push('OBS filters (chroma key, colour correction, etc.) are not imported.');
  if (!scenes.length) throw new Error('No scenes were found in this OBS scene collection.');

  const current = sceneIdByName.get(raw.current_scene) || scenes[0].id;
  return {
    collection: { version: 1, name: raw.name || 'Imported from OBS', sources, scenes, currentSceneId: current },
    warnings: [...new Set(warnings)],
    stats: { scenes: scenes.length, sources: Object.keys(sources).length },
  };
}

// ---------- discovering local OBS installs ----------
function obsConfigDir() {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'obs-studio');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'obs-studio');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'obs-studio');
}

function parseIni(text) {
  const out = {};
  let sec = '';
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) { sec = m[1]; out[sec] = out[sec] || {}; continue; }
    const kv = line.match(/^\s*([^=;#]+?)\s*=\s*(.*)$/);
    if (kv && sec) out[sec][kv[1]] = kv[2];
  }
  return out;
}

function findObsCollections() {
  const dir = obsConfigDir();
  const scenesDir = path.join(dir, 'basic', 'scenes');
  const result = { configDir: dir, collections: [], baseWidth: null, baseHeight: null };
  try {
    for (const f of fs.readdirSync(scenesDir)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(scenesDir, f);
      let name = f.replace(/\.json$/, '');
      try { name = JSON.parse(fs.readFileSync(file, 'utf8')).name || name; } catch (e) { continue; }
      result.collections.push({ name, file });
    }
  } catch (e) { /* OBS not installed */ }
  // base canvas resolution from the active (or first) profile
  try {
    let profile = null;
    for (const ini of ['user.ini', 'global.ini']) {
      try { profile = parseIni(fs.readFileSync(path.join(dir, ini), 'utf8')).Basic?.ProfileDir; } catch (e) { /* none */ }
      if (profile) break;
    }
    const profilesDir = path.join(dir, 'basic', 'profiles');
    const candidates = profile ? [profile, ...fs.readdirSync(profilesDir)] : fs.readdirSync(profilesDir);
    for (const p of candidates) {
      try {
        const ini = parseIni(fs.readFileSync(path.join(profilesDir, p, 'basic.ini'), 'utf8'));
        const w = parseInt(ini.Video?.BaseCX, 10), h = parseInt(ini.Video?.BaseCY, 10);
        if (w && h) { result.baseWidth = w; result.baseHeight = h; break; }
      } catch (e) { /* try next */ }
    }
  } catch (e) { /* none */ }
  return result;
}

module.exports = { importObsCollection, findObsCollections, obsColor, convertSource, convertTransform, composeIntoGroup, parseIni };
