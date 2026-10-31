'use strict';
// Streamlabs Desktop import: scene collections (.json, including dual output) and .overlay files.
//   node test/slobsImport.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { importStreamlabsCollection, importStreamlabsOverlay, isStreamlabsCollection, coordinateMode } = require('../src/main/slobsImport');
const { writeZip, extractZip } = require('../src/main/show/zip.cjs');

// A collection shaped like Streamlabs Desktop saves it (RootNode, schema 5, dual output).
function collection({ relative = false } = {}) {
  const pos = (x, y) => (relative ? { x: (2 * x - 1920) / 1080, y: (2 * y) / 1080 - 1 } : { x, y });
  const posV = (x, y) => (relative ? { x: (2 * x - 1080) / 1920, y: (2 * y) / 1920 - 1 } : { x, y });
  return {
    schemaVersion: 5, nodeType: 'RootNode', relativeCoordinates: relative,
    baseResolution: { baseWidth: 1920, baseHeight: 1080 },
    baseResolutions: { horizontal: { baseWidth: 1920, baseHeight: 1080 }, vertical: { baseWidth: 1080, baseHeight: 1920 } },
    dualOutputMode: true,
    sources: { schemaVersion: 5, nodeType: 'SourcesNode', items: [
      { id: 'image_source_1', name: 'Frame', type: 'image_source', settings: { file: 'C:/overlays/frame.png' }, volume: 1, filters: { items: [] } },
      { id: 'dshow_input_2', name: 'Facecam', type: 'dshow_input', settings: { video_device_id: 'Iriun Webcam:\\\\?\\usb' }, volume: 1, filters: { items: [{ name: 'Chroma', type: 'chroma_key_filter', settings: {} }] } },
      { id: 'wasapi_output_capture_3', name: 'Desktop Audio', type: 'wasapi_output_capture', settings: {}, volume: 0.5, channel: 1, filters: { items: [] } },
      { id: 'wasapi_input_capture_4', name: 'Mic/Aux', type: 'wasapi_input_capture', settings: { device_id: 'default' }, volume: 1, muted: true, channel: 3, filters: { items: [] } },
      { id: 'browser_source_5', name: 'Alert Box', type: 'browser_source', propertiesManager: 'widget', settings: { url: 'https://streamlabs.com/alert-box/v3/abc', width: 800, height: 600 }, volume: 1, filters: { items: [] } },
      { id: 'text_gdiplus_6', name: 'Title', type: 'text_gdiplus', settings: { text: 'Live now', font: { face: 'Arial', size: 72, flags: 1 }, color: 4294967295 }, volume: 1, filters: { items: [] } },
      { id: 'ffmpeg_source_7', name: 'Intro', type: 'ffmpeg_source', settings: { local_file: 'C:/videos/intro.mp4', looping: true }, volume: 1, filters: { items: [] } },
      { id: 'orphan_8', name: 'Unused', type: 'image_source', settings: { file: 'x.png' }, volume: 1, filters: { items: [] } },
    ] },
    scenes: { schemaVersion: 1, nodeType: 'ScenesNode', activeId: 'scene_main', items: [
      { id: 'scene_start', name: 'Starting Soon', active: false, sceneItems: { items: [
        { id: 'n1', sourceId: 'image_source_1', ...pos(0, 0), scaleX: 1, scaleY: 1, visible: true, crop: { top: 0, bottom: 0, left: 0, right: 0 }, rotation: 0, sceneNodeType: 'item', display: 'horizontal' },
        { id: 'n2', sourceId: 'text_gdiplus_6', ...pos(660, 480), scaleX: 1, scaleY: 1, visible: true, crop: {}, sceneNodeType: 'item', display: 'horizontal' },
      ] } },
      { id: 'scene_main', name: 'Main', active: true, sceneItems: { items: [
        { id: 'f1', name: 'Cams', sceneNodeType: 'folder', childrenIds: ['m2'], display: 'horizontal' },
        { id: 'm1', sourceId: 'scene_start', ...pos(0, 0), scaleX: 0.25, scaleY: 0.25, visible: true, crop: {}, sceneNodeType: 'item', display: 'horizontal' },
        { id: 'm2', sourceId: 'dshow_input_2', ...pos(1280, 600), scaleX: 0.5, scaleY: 0.5, visible: true, crop: { top: 10, bottom: 20, left: 30, right: 40 }, rotation: 0, locked: true, sceneNodeType: 'item', display: 'horizontal' },
        { id: 'm3', sourceId: 'browser_source_5', ...pos(560, 0), scaleX: 1, scaleY: 1, visible: false, crop: {}, sceneNodeType: 'item', display: 'horizontal' },
        { id: 'm4', sourceId: 'missing_source', x: 0, y: 0, scaleX: 1, scaleY: 1, visible: true, crop: {}, sceneNodeType: 'item', display: 'horizontal' },
        // vertical (dual output) partner of the camera, and a vertical-only item
        { id: 'v2', sourceId: 'dshow_input_2', ...posV(90, 1200), scaleX: 0.75, scaleY: 0.75, visible: true, crop: {}, sceneNodeType: 'item', display: 'vertical' },
        { id: 'v9', sourceId: 'ffmpeg_source_7', ...posV(0, 0), scaleX: 1, scaleY: 1, visible: true, crop: {}, sceneNodeType: 'item', display: 'vertical' },
      ] } },
    ] },
    nodeMap: { schemaVersion: 1, nodeType: 'NodeMapNode', sceneNodeMaps: { scene_main: { m2: 'v2' } } },
  };
}

(async () => {
  // ---- scene collection ----
  const raw = collection();
  assert.ok(isStreamlabsCollection(raw));
  assert.ok(!isStreamlabsCollection({ sources: [], scene_order: [] }), 'OBS files are not mistaken for Streamlabs');
  const res = importStreamlabsCollection(JSON.stringify(raw), { name: 'My Streamlabs Scenes' });
  const c = res.collection;
  const byName = (n) => Object.values(c.sources).find((s) => s.name === n);
  const scene = (n) => c.scenes.find((s) => s.name === n);

  assert.equal(c.name, 'My Streamlabs Scenes');
  assert.deepEqual(c.scenes.map((s) => s.name), ['Starting Soon', 'Main']);
  assert.equal(c.currentSceneId, scene('Main').id, 'active scene kept');
  assert.equal(byName('Frame').type, 'image');
  assert.equal(byName('Frame').settings.file, 'C:/overlays/frame.png');
  assert.equal(byName('Facecam').type, 'camera');
  assert.ok(byName('Facecam').needsSetup);
  assert.match(byName('Facecam').settings.hint, /Iriun/);
  assert.equal(byName('Desktop Audio').type, 'audio_out');
  assert.ok(byName('Desktop Audio').global, 'global audio channel kept');
  assert.equal(byName('Desktop Audio').volume, 0.5);
  assert.ok(byName('Mic/Aux').global && byName('Mic/Aux').muted);
  assert.equal(byName('Alert Box').type, 'browser');
  assert.equal(byName('Alert Box').settings.url, 'https://streamlabs.com/alert-box/v3/abc');
  assert.equal(byName('Title').type, 'text');
  assert.equal(byName('Title').settings.text, 'Live now');
  assert.ok(byName('Title').settings.bold);
  assert.equal(byName('Intro').type, 'media');
  assert.ok(!byName('Unused'), 'sources not used in any scene are dropped');
  assert.equal(scene('Starting Soon').items.length, 2);

  const main = scene('Main');
  // folder skipped, missing source skipped, vertical partner merged, vertical-only item added
  assert.equal(main.items.length, 4, JSON.stringify(main.items.map((i) => c.sources[i.sourceId] && c.sources[i.sourceId].name)));
  const nested = main.items[0];
  assert.equal(nested.sourceId, scene('Starting Soon').id, 'nested scene points at the imported scene');
  assert.equal(nested.h.w, 480); assert.equal(nested.h.h, 270);
  const cam = main.items[1];
  assert.equal(c.sources[cam.sourceId].name, 'Facecam');
  assert.ok(cam.locked);
  assert.deepEqual(cam.h.crop, { l: 30, t: 10, r: 40, b: 20 });
  assert.deepEqual(cam.h.pending, { sx: 0.5, sy: 0.5, align: 5, px: 1280, py: 600 }, 'camera size resolves once the device reports it');
  assert.deepEqual(cam.v.pending, { sx: 0.75, sy: 0.75, align: 5, px: 90, py: 1200 }, 'dual output vertical layout imported');
  const alert = main.items[2];
  assert.equal(alert.h.visible, false, 'hidden items stay hidden');
  assert.deepEqual([alert.h.x, alert.h.y, alert.h.w, alert.h.h], [560, 0, 800, 600]);
  const vOnly = main.items[3];
  assert.equal(c.sources[vOnly.sourceId].name, 'Intro');
  assert.equal(vOnly.h.visible, false, 'vertical-only item hidden on horizontal');
  assert.ok(vOnly.v.visible !== false);
  assert.ok(res.warnings.some((w) => /missing source/.test(w)));
  assert.ok(res.warnings.some((w) => /filters/.test(w)));
  assert.deepEqual(res.base, { horizontal: { width: 1920, height: 1080 }, vertical: { width: 1080, height: 1920 } });

  // ---- canvas-relative coordinates give the same layout ----
  const rel = collection({ relative: true });
  assert.equal(coordinateMode(rel), 'obs-relative');
  assert.equal(coordinateMode(collection()), 'absolute');
  const relScene = importStreamlabsCollection(rel).collection.scenes.find((s) => s.name === 'Main');
  const relAlert = relScene.items[2];
  assert.deepEqual([relAlert.h.x, relAlert.h.y], [560, 0]);
  assert.deepEqual(relScene.items[1].h.pending.px, 1280);
  assert.deepEqual(relScene.items[1].h.pending.py, 600);
  assert.deepEqual([relScene.items[1].v.pending.px, relScene.items[1].v.pending.py], [90, 1200], 'vertical canvas converted with its own size');
  // a relative-flagged file whose numbers are still pixels is read as pixels
  const pix = collection();
  pix.relativeCoordinates = true;
  assert.equal(coordinateMode(pix), 'absolute');

  // ---- .overlay ----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-overlay-'));
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const config = {
    schemaVersion: 1, nodeType: 'RootNode',
    scenes: { schemaVersion: 1, nodeType: 'ScenesNode', items: [
      { name: 'BRB', sceneId: 'sc_brb', slots: { schemaVersion: 1, nodeType: 'SlotsNode', items: [
        { id: 's1', name: 'Background', sceneNodeType: 'item', x: 0, y: 0, scaleX: 1 / 1920, scaleY: 1 / 1080, locked: false, visible: true, content: { schemaVersion: 1, nodeType: 'ImageNode', filename: 'bg.png' } },
        { id: 's2', name: 'Be right back', sceneNodeType: 'item', x: 0.25, y: 0.5, scaleX: 1 / 1920, scaleY: 1 / 1080, locked: false, content: { schemaVersion: 1, nodeType: 'TextNode', settings: { text: 'Be right back', font: { size: 96 }, color: 4294967295 } } },
        { id: 's3', name: 'Cam', sceneNodeType: 'item', x: 0.75, y: 0.75, scaleX: 0.5 / 1920, scaleY: 0.5 / 1080, locked: false, content: { schemaVersion: 1, nodeType: 'WebcamNode', width: 1920, height: 1080 } },
        { id: 's4', name: 'Follows', sceneNodeType: 'item', x: 0, y: 0, scaleX: 1 / 1920, scaleY: 1 / 1080, locked: false, content: { schemaVersion: 1, nodeType: 'WidgetNode', type: 0, settings: { width: 600, height: 400 } } },
      ] } },
      { name: 'Live', sceneId: 'sc_live', slots: { items: [
        { id: 'l1', name: 'BRB scene', sceneNodeType: 'item', x: 0.5, y: 0, scaleX: 0.5 / 1920, scaleY: 0.5 / 1080, locked: false, content: { schemaVersion: 1, nodeType: 'SceneSourceNode', sceneId: 'sc_brb' } },
      ] } },
    ] },
  };
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(tmp, 'bg.png'), png);
  const zip = path.join(tmp, 'Neon Theme.overlay');
  await writeZip(zip, [{ name: 'config.json', file: path.join(tmp, 'config.json') }, { name: 'bg.png', file: path.join(tmp, 'bg.png') }]);
  const dest = path.join(tmp, 'unpacked');
  await extractZip(zip, dest);
  const ov = importStreamlabsOverlay(dest, { baseWidth: 1280, baseHeight: 720, name: 'Neon Theme' });
  const oc = ov.collection;
  const os_ = (n) => Object.values(oc.sources).find((s) => s.name === n);
  assert.deepEqual(oc.scenes.map((s) => s.name), ['BRB', 'Live']);
  assert.equal(os_('Background').type, 'image');
  assert.ok(fs.existsSync(os_('Background').settings.file), 'image points at the unpacked asset');
  assert.equal(os_('Be right back').type, 'text');
  assert.equal(os_('Cam').type, 'camera');
  assert.equal(os_('Follows').type, 'browser');
  const brb = oc.scenes[0];
  const text = brb.items[1];
  assert.deepEqual([text.h.pending.px, text.h.pending.py], [320, 360], 'positions are fractions of the 1280x720 canvas');
  assert.ok(Math.abs(text.h.pending.sx - 1280 / 1920) < 1e-9, 'pixel content keeps its proportion of the canvas');
  const camItem = brb.items[2];
  assert.ok(Math.abs(camItem.h.pending.sx - 0.5 * 1280 / 1920) < 1e-9);
  const live = oc.scenes[1];
  assert.equal(live.items[0].sourceId, brb.id, 'nested scene from the overlay');
  assert.deepEqual([live.items[0].h.x, live.items[0].h.w], [640, 640]);
  assert.ok(ov.warnings.some((w) => /widget/.test(w)));

  console.log(`PASS slobsImport (collection: ${res.stats.scenes} scenes, ${res.stats.sources} sources; overlay: ${ov.stats.scenes} scenes)`);
})().catch((e) => { console.error('FAIL slobsImport', e); process.exit(1); });
