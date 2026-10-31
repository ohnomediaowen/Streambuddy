'use strict';
// Import Streamlabs Desktop scene collections into a Cue Stream scene collection.
//
// Two kinds of file:
//  - Scene collections: slobs-client/SceneCollections/<id>.json (what Streamlabs saves as you
//    work). Sources are OBS sources (same types and settings as OBS Studio); scenes hold
//    "scene items" with a top-left position, scale, rotation and crop. Streamlabs' dual output
//    keeps separate vertical items, linked to the horizontal ones by a node map.
//  - Overlays: .overlay files (Scene Collections › Export as overlay, and overlay themes). A zip
//    with config.json plus the images and videos; positions and scales are fractions of the
//    canvas so they fit any resolution.
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../shared/layout');
const { convertSource, convertTransform } = require('./obsImport');

const TOP_LEFT = L.ALIGN_LEFT | L.ALIGN_TOP;

function isStreamlabsCollection(raw) {
  return !!(raw && raw.scenes && Array.isArray(raw.scenes.items) && raw.sources && Array.isArray(raw.sources.items));
}

function isStreamlabsOverlay(raw) {
  return !!(raw && raw.scenes && Array.isArray(raw.scenes.items) && raw.scenes.items.some((s) => s && s.slots));
}

const base = (b, fw, fh) => ({ width: (b && b.baseWidth) || fw, height: (b && b.baseHeight) || fh });

// An OBS-style item (what convertTransform expects) from a Streamlabs node with absolute values.
function obsItem(n, abs) {
  const crop = n.crop || {};
  return {
    pos: { x: abs.x, y: abs.y },
    scale: { x: abs.sx, y: abs.sy },
    rot: n.rotation || 0,
    align: TOP_LEFT,
    visible: n.visible !== false,
    crop_left: crop.left || 0, crop_top: crop.top || 0, crop_right: crop.right || 0, crop_bottom: crop.bottom || 0,
  };
}

function naturalSize(src, C) {
  if (!src) return null;
  if (src.type === 'color') return { w: src.settings.width || C.width, h: src.settings.height || C.height };
  if (src.type === 'browser') return { w: src.settings.width, h: src.settings.height };
  if (src.type === 'scene') return { w: C.width, h: C.height };
  return null;
}

// Newer Streamlabs files say "relativeCoordinates": true. Their positions are normally still
// pixels (libobs reports absolute positions), but if the numbers are clearly canvas-relative we
// convert them: libobs' scheme centres the canvas at 0 with its height spanning -1..1; a plain
// fraction scheme puts 0..1 across the canvas.
function coordinateMode(raw) {
  if (raw.relativeCoordinates !== true) return 'absolute';
  const vals = [];
  for (const sc of raw.scenes.items) for (const n of ((sc.sceneItems || {}).items || [])) {
    if (n.sceneNodeType === 'folder') continue;
    if (typeof n.x === 'number') vals.push(n.x);
    if (typeof n.y === 'number') vals.push(n.y);
  }
  if (!vals.length || vals.some((v) => Math.abs(v) > 4)) return 'absolute';
  if (vals.every((v) => v === 0)) return 'absolute';
  return vals.some((v) => v < -0.01) ? 'obs-relative' : 'fraction';
}

function toAbsolute(n, C, mode) {
  const x = n.x || 0, y = n.y || 0;
  const sx = n.scaleX == null ? 1 : n.scaleX, sy = n.scaleY == null ? 1 : n.scaleY;
  if (mode === 'obs-relative') return { x: (x * C.height + C.width) / 2, y: (y * C.height + C.height) / 2, sx, sy };
  if (mode === 'fraction') {
    const tiny = Math.abs(sx) < 0.02 && Math.abs(sy) < 0.02;
    return { x: x * C.width, y: y * C.height, sx: tiny ? sx * C.width : sx, sy: tiny ? sy * C.height : sy };
  }
  return { x, y, sx, sy };
}

// Shared by both formats: scenes of nodes -> Cue Stream scenes, with vertical items merged in.
function buildScenes(sceneList, { H, V, nodeMaps, warnings }) {
  const scenes = [];
  for (const sc of sceneList) {
    const scene = { id: sc.conv.id, name: sc.name, items: [] };
    const map = nodeMaps[sc.slobsId] || {};
    const vertById = new Map(sc.nodes.filter((n) => n.display === 'vertical').map((n) => [n.id, n]));
    const pairedVertical = new Set(Object.values(map));
    for (const n of sc.nodes) {
      if (n.display === 'vertical') continue;
      const src = n.conv;
      if (!src) continue;
      const hT = convertTransform(obsItem(n, n.abs(H)), naturalSize(src, H));
      const item = { id: L.uid('item'), sourceId: src.id, locked: !!n.locked, h: hT, v: null };
      const vn = map[n.id] && vertById.get(map[n.id]);
      if (vn && vn.conv) item.v = convertTransform(obsItem(vn, vn.abs(V)), naturalSize(src, V));
      else if (hT.pending) item.v = { derive: true, visible: hT.visible };
      else item.v = L.deriveVertical(hT, H, V);
      scene.items.push(item);
    }
    // Items that only exist on the vertical canvas.
    for (const n of sc.nodes) {
      if (n.display !== 'vertical' || pairedVertical.has(n.id) || !n.conv) continue;
      const vT = convertTransform(obsItem(n, n.abs(V)), naturalSize(n.conv, V));
      const hT = convertTransform(obsItem(n, n.abs(H)), naturalSize(n.conv, H));
      hT.visible = false;
      scene.items.push({ id: L.uid('item'), sourceId: n.conv.id, locked: !!n.locked, h: hT, v: vT });
    }
    if (sc.missing) warnings.push(`Scene "${sc.name}": ${sc.missing} item${sc.missing === 1 ? '' : 's'} pointed at a missing source and ${sc.missing === 1 ? 'was' : 'were'} skipped.`);
    scenes.push(scene);
  }
  return scenes;
}

function finish({ name, sources, scenes, currentSlobsId, sceneConvBySlobs, warnings, base: b }) {
  const used = new Set();
  for (const sc of scenes) for (const it of sc.items) used.add(it.sourceId);
  for (const [id, s] of Object.entries(sources)) {
    if (s.type === 'scene') continue;
    if (!s.global && !used.has(id)) delete sources[id];
  }
  if (!scenes.length) throw new Error('No scenes were found in this Streamlabs file.');
  const cur = currentSlobsId && sceneConvBySlobs.get(currentSlobsId);
  return {
    collection: { version: 1, name, sources, scenes, currentSceneId: cur ? cur.id : scenes[0].id },
    warnings: [...new Set(warnings)],
    stats: { scenes: scenes.length, sources: Object.keys(sources).length },
    base: b,
    format: 'streamlabs',
  };
}

// ---------- scene collection (.json) ----------
function importStreamlabsCollection(json, opts = {}) {
  const raw = typeof json === 'string' ? JSON.parse(json) : json;
  if (!isStreamlabsCollection(raw)) throw new Error('This does not look like a Streamlabs scene collection.');
  const H = base(raw.baseResolutions && raw.baseResolutions.horizontal || raw.baseResolution, opts.baseWidth || 1920, opts.baseHeight || 1080);
  const V = base(raw.baseResolutions && raw.baseResolutions.vertical, opts.verticalWidth || 1080, opts.verticalHeight || 1920);
  const warnings = [];
  const sources = {};
  const byId = new Map();
  for (const s of raw.sources.items) {
    if (!s || !s.type) continue;
    const conv = convertSource({
      id: s.type, versioned_id: s.type, name: s.name, settings: s.settings || {},
      volume: s.volume, muted: s.muted, monitoring_type: s.monitoringType, filters: (s.filters && s.filters.items) || [],
    }, warnings);
    conv.obsType = s.type;
    if (s.channel) conv.global = true;
    if (s.propertiesManager === 'widget' && conv.type === 'browser') conv.name = conv.name || 'Streamlabs widget';
    if (s.type === 'mediasoupconnector') warnings.push(`"${s.name}" is a Streamlabs Collab Cam guest; use a Phone camera or Camera source instead.`);
    sources[conv.id] = conv;
    byId.set(s.id, conv);
  }
  if (raw.sources.items.some((s) => s && s.filters && (s.filters.items || []).length)) warnings.push('Streamlabs filters (chroma key, colour correction, etc.) are not imported.');

  const sceneConvBySlobs = new Map();
  for (const sc of raw.scenes.items) {
    const conv = { id: L.uid('scene'), name: sc.name || 'Scene', type: 'scene', settings: {} };
    sources[conv.id] = conv;
    sceneConvBySlobs.set(sc.id, conv);
  }
  const mode = coordinateMode(raw);
  if (mode !== 'absolute') warnings.push('This collection stores positions relative to the canvas; check that layers sit where you expect.');
  const sceneList = raw.scenes.items.map((sc) => {
    let missing = 0;
    const nodes = ((sc.sceneItems || {}).items || []).filter((n) => n && n.sceneNodeType !== 'folder').map((n) => {
      const conv = byId.get(n.sourceId) || sceneConvBySlobs.get(n.sourceId) || null;
      if (!conv) missing++;
      return { ...n, conv, abs: (C) => toAbsolute(n, C, mode) };
    });
    return { slobsId: sc.id, name: sc.name || 'Scene', conv: sceneConvBySlobs.get(sc.id), nodes, missing };
  });
  const nodeMaps = (raw.nodeMap && raw.nodeMap.sceneNodeMaps) || {};
  const scenes = buildScenes(sceneList, { H, V, nodeMaps, warnings });
  const active = (raw.scenes.activeId) || (raw.scenes.items.find((s) => s.active) || {}).id;
  return finish({ name: opts.name || raw.name || 'Imported from Streamlabs', sources, scenes, currentSlobsId: active, sceneConvBySlobs, warnings, base: { horizontal: H, vertical: raw.baseResolutions && raw.baseResolutions.vertical ? V : null } });
}

// ---------- overlay (.overlay zip, already extracted) ----------
const nodeType = (c) => (c && c.nodeType) || '';

function overlayContentToSource(slot, assets, sceneConvBySlobs, warnings) {
  const c = slot.content || {};
  const t = nodeType(c);
  const name = slot.name || 'Source';
  const file = (f) => (f ? path.join(assets, f) : '');
  const mk = (type, settings, extra = {}) => ({ id: L.uid('src'), name, type, settings, volume: 1, muted: false, ...extra });
  switch (t) {
    case 'ImageNode': return mk('image', { file: file(c.filename) });
    case 'VideoNode': {
      const s = c.settings || {};
      return mk('media', { file: file(c.filename), loop: s.looping !== false, restartOnActivate: s.restart_on_activate !== false });
    }
    case 'TextNode':
    case 'StreamlabelNode': {
      const ts = t === 'StreamlabelNode' ? ((c.textSource || {}).settings || {}) : (c.settings || {});
      const conv = convertSource({ id: 'text_gdiplus', versioned_id: 'text_gdiplus', name, settings: ts }, warnings);
      if (t === 'StreamlabelNode') {
        conv.settings.text = conv.settings.text || `[${c.labelType || 'stream label'}]`;
        warnings.push(`"${name}" was a Streamlabs stream label (${c.labelType || 'label'}); it was imported as plain text.`);
      }
      return conv;
    }
    case 'WebcamNode':
      return mk('camera', { hint: '' }, { needsSetup: true });
    case 'WidgetNode':
    case 'SmartBrowserNode': {
      const s = c.settings || {};
      warnings.push(`"${name}" was a Streamlabs widget. Paste its widget URL from streamlabs.com into the browser source's properties.`);
      return mk('browser', { url: s.url || '', width: s.width || 800, height: s.height || 600, css: s.css || '' });
    }
    case 'GameCaptureNode':
      warnings.push(`"${name}" was a Game Capture; it has been converted to a window capture.`);
      return mk('screen', { captureKind: 'window', hint: '' }, { needsSetup: true });
    case 'IconLibraryNode': {
      let first = '';
      try { first = fs.readdirSync(file(c.folder)).filter((f) => /\.(png|jpe?g|gif|webp|svg)$/i.test(f)).sort()[0] || ''; } catch (e) { /* no folder */ }
      return mk('image', { file: first ? path.join(file(c.folder), first) : '' });
    }
    case 'SceneSourceNode': return sceneConvBySlobs.get(c.sceneId) || null;
    default:
      warnings.push(`"${name}" (${t || 'unknown'}) isn't supported yet and was skipped.`);
      return null;
  }
}

function importStreamlabsOverlay(dir, opts = {}) {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  if (!isStreamlabsOverlay(raw)) throw new Error('This overlay has no scenes.');
  const H = { width: opts.baseWidth || 1920, height: opts.baseHeight || 1080 };
  const V = { width: opts.verticalWidth || 1080, height: opts.verticalHeight || 1920 };
  const warnings = [];
  const sources = {};
  const sceneConvBySlobs = new Map();
  for (const sc of raw.scenes.items) {
    const conv = { id: L.uid('scene'), name: sc.name || 'Scene', type: 'scene', settings: {} };
    sources[conv.id] = conv;
    sceneConvBySlobs.set(sc.sceneId, conv);
  }
  const sceneList = raw.scenes.items.map((sc) => {
    const nodes = (((sc.slots || {}).items) || []).filter((n) => n && n.sceneNodeType !== 'folder').map((slot) => {
      const conv = overlayContentToSource(slot, dir, sceneConvBySlobs, warnings);
      if (conv && conv.type !== 'scene') sources[conv.id] = conv;
      // Overlay positions and scales are fractions of the canvas (scale divided by the canvas size
      // it was made on), so pixel-sized content keeps its proportion on any canvas. A nested scene
      // is itself canvas-sized, so its scale is a plain fraction (assuming the usual 1920×1080).
      const isScene = conv && conv.type === 'scene';
      const abs = (C) => ({
        x: (slot.x || 0) * C.width, y: (slot.y || 0) * C.height,
        sx: (slot.scaleX || 0) * (isScene ? 1920 : C.width), sy: (slot.scaleY || 0) * (isScene ? 1080 : C.height),
      });
      return { ...slot, conv, abs };
    });
    if (sc.slots && sc.slots.items && sc.slots.items.some((s) => s.filters && s.filters.length)) warnings.push('Overlay filters (chroma key, colour correction, etc.) are not imported.');
    return { slobsId: sc.sceneId, name: sc.name || 'Scene', conv: sceneConvBySlobs.get(sc.sceneId), nodes, missing: 0 };
  });
  const nodeMaps = (raw.nodeMap && raw.nodeMap.sceneNodeMaps) || {};
  const scenes = buildScenes(sceneList, { H, V, nodeMaps, warnings });
  return finish({ name: opts.name || 'Streamlabs overlay', sources, scenes, currentSlobsId: null, sceneConvBySlobs, warnings, base: null });
}

// ---------- finding Streamlabs on this computer ----------
function streamlabsDir() {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'slobs-client');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'slobs-client');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'slobs-client');
}

function findStreamlabsCollections() {
  const dir = path.join(streamlabsDir(), 'SceneCollections');
  const out = [];
  let names = {};
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    for (const c of manifest.collections || []) if (c && c.id && !c.deleted) names[c.id] = c.name;
  } catch (e) { names = null; }
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json') || f === 'manifest.json' || /\.bak\.json$|backup/i.test(f)) continue;
      const id = f.replace(/\.json$/, '');
      if (names && !names[id]) continue; // deleted in Streamlabs
      out.push({ name: (names && names[id]) || id, file: path.join(dir, f), source: 'streamlabs' });
    }
  } catch (e) { /* Streamlabs not installed */ }
  return out;
}

module.exports = {
  importStreamlabsCollection, importStreamlabsOverlay, isStreamlabsCollection, isStreamlabsOverlay,
  findStreamlabsCollections, streamlabsDir, coordinateMode,
};
