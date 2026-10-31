// Show-window side of the playlists: owns the data (it lives in the show file), plays it on its
// own audio engine and output, and talks to the playlist window.
import * as M from './model.js';
import { PlaylistPlayer } from './playlist-player.js';

export function createPlaylistHost({ api, plAudio, getShow, mutate, onTransport, onChange, outputInfo = () => ({}) }) {
  const data = () => getShow().playlists;
  const player = new PlaylistPlayer({ audio: plAudio, clock: plAudio.clock, getData: data });
  let open = false;
  let lastKey = '';

  const tell = (msg) => { if (open) api.playlistSend(msg); };
  const flash = (text) => tell({ type: 'flash', text });

  const findList = (listId) => data().lists.find((l) => l.id === listId) || null;
  const findTrack = (trackId) => {
    for (const l of data().lists) {
      const i = l.tracks.findIndex((t) => t.id === trackId);
      if (i >= 0) return { list: l, index: i, track: l.tracks[i] };
    }
    return null;
  };

  // Durations and problems for the window. Durations come from file metadata only (tracks play
  // from disk), so long lists don't use memory.
  function trackInfo() {
    const out = {};
    for (const t of M.allTracks(data())) {
      const cue = { type: 'audio', file: t.file };
      const err = plAudio.fileError(cue);
      out[t.id] = { duration: plAudio.getDuration(cue), error: err };
    }
    return out;
  }

  function sendState() {
    tell({ type: 'state', playlists: data(), info: trackInfo(), output: outputInfo() });
  }

  function sendStatus(force = false) {
    if (!open) return;
    const st = player.status();
    const key = `${st.playing}|${st.paused}|${st.trackId}`;
    if (!force && !st.playing && key === lastKey) return;
    lastKey = key;
    api.playlistSend({ type: 'status', status: { ...st, meter: plAudio.meter() } });
  }

  function loadAll() {
    for (const t of M.allTracks(data())) {
      if (t.file) plAudio.ensureLoaded({ type: 'audio', file: t.file }).then(() => sendState(), () => sendState());
    }
  }

  function edit(label, fn, opts = {}) {
    // Playlists are meant to be changed during the show, so show mode doesn't lock them.
    const ok = mutate(label, fn, { render: 'none', allowInShowMode: true, ...opts });
    if (ok && !opts.quiet) sendState();
    if (ok) onChange();
    return ok;
  }

  function addFiles(listId, paths, at = null) {
    const list = findList(listId) || findList(data().currentId);
    const usable = paths.filter((p) => M.cueTypeForFile(p) === 'audio');
    if (!list || !usable.length) { if (paths.length) flash('Only audio files can go in a playlist'); return; }
    const tracks = usable.map((file) => M.createPlaylistTrack({ file }));
    edit(tracks.length > 1 ? `Add ${tracks.length} tracks` : 'Add track', () => {
      const i = at == null ? list.tracks.length : Math.max(0, Math.min(list.tracks.length, at));
      list.tracks.splice(i, 0, ...tracks);
    });
    for (const t of tracks) plAudio.ensureLoaded({ type: 'audio', file: t.file }).then(() => sendState(), () => sendState());
  }

  function handle(msg) {
    switch (msg.type) {
      case 'ready':
        open = true;
        sendState();
        sendStatus(true);
        break;
      case 'transport': onTransport({ op: msg.op, trackId: msg.trackId, t: msg.t }); break;
      case 'add': addFiles(msg.listId, msg.paths || [], msg.at); break;
      case 'remove': {
        const list = findList(msg.listId);
        const ids = new Set(msg.trackIds || []);
        if (!list || !ids.size) return;
        edit(ids.size > 1 ? `Remove ${ids.size} tracks` : 'Remove track', () => { list.tracks = list.tracks.filter((t) => !ids.has(t.id)); });
        break;
      }
      case 'move': {
        const list = findList(msg.listId);
        const ids = new Set(msg.trackIds || []);
        if (!list || !ids.size) return;
        edit('Reorder playlist', () => {
          const moving = list.tracks.filter((t) => ids.has(t.id));
          const before = list.tracks.slice(0, Math.max(0, msg.to)).filter((t) => !ids.has(t.id)).length;
          const rest = list.tracks.filter((t) => !ids.has(t.id));
          rest.splice(before, 0, ...moving);
          list.tracks = rest;
        });
        break;
      }
      case 'track': {
        const loc = findTrack(msg.trackId);
        if (!loc) return;
        const patch = {};
        if ('volume' in msg.patch) patch.volume = Math.max(M.SILENCE_DB, Math.min(12, Number(msg.patch.volume) || 0));
        if ('label' in msg.patch) patch.label = String(msg.patch.label || '').slice(0, 200);
        edit('volume' in patch ? 'Change track level' : 'Rename track', () => Object.assign(loc.track, patch), { coalesce: msg.live ? `pl:${msg.trackId}:vol` : null, quiet: !!msg.live });
        if ('volume' in patch) player.setTrackVolume(msg.trackId, patch.volume);
        break;
      }
      case 'settings': {
        const p = msg.patch || {};
        const patch = {};
        if ('volume' in p) patch.volume = Math.max(M.SILENCE_DB, Math.min(12, Number(p.volume) || 0));
        if ('crossfade' in p) patch.crossfade = Math.max(0, Math.min(30, Number(p.crossfade) || 0));
        if ('stopFade' in p) patch.stopFade = Math.max(0, Math.min(30, Number(p.stopFade) || 0));
        if ('loop' in p) patch.loop = !!p.loop;
        if ('shuffle' in p) patch.shuffle = !!p.shuffle;
        if ('curve' in p && M.FADE_CURVES.includes(p.curve)) patch.curve = p.curve;
        const live = 'volume' in patch && msg.live;
        edit('volume' in patch ? 'Change playlist level' : 'Change playlist settings', () => Object.assign(data(), patch), { coalesce: live ? 'pl:master' : null, quiet: live });
        if ('volume' in patch) plAudio.setMasterDb(patch.volume);
        if ('shuffle' in patch) player.plannedNext = null;
        break;
      }
      case 'list:select':
        if (findList(msg.listId) && data().currentId !== msg.listId) edit('Switch playlist', () => { data().currentId = msg.listId; });
        break;
      case 'list:add': {
        const pl = M.createPlaylist(msg.name || `Playlist ${data().lists.length + 1}`);
        edit('Add playlist', () => { data().lists.push(pl); data().currentId = pl.id; });
        break;
      }
      case 'list:rename': {
        const list = findList(msg.listId);
        if (list && msg.name) edit('Rename playlist', () => { list.name = String(msg.name).slice(0, 80); });
        break;
      }
      case 'list:remove': {
        const list = findList(msg.listId);
        if (!list || data().lists.length < 2) return;
        if (player.cur?.listId === list.id) player.stop(0.5);
        edit('Delete playlist', () => {
          data().lists = data().lists.filter((l) => l.id !== list.id);
          if (data().currentId === list.id) data().currentId = data().lists[0].id;
        });
        break;
      }
      default: break;
    }
  }

  // Runs the playlist forward and keeps the window's clock moving, only while it plays.
  let timer = null;
  const ensureTimer = () => {
    if (timer) return;
    timer = setInterval(() => {
      player.tick();
      sendStatus();
      if (!player.playing) { sendStatus(true); clearInterval(timer); timer = null; }
    }, 20);
  };
  player.on(() => { ensureTimer(); sendStatus(true); onChange(); });

  return {
    player,
    handle,
    sendState,
    loadAll,
    setOpen(v) { open = v; if (!v) lastKey = ''; },
    get open() { return open; },
    transport({ op, trackId, t }) {
      switch (op) {
        case 'play': player.play(trackId && findTrack(trackId) ? trackId : null); break;
        case 'pause': player.pause(); break;
        case 'toggle': player.toggle(); break;
        case 'stop': player.stop(); break;
        case 'stopNow': player.stop(0.05); break;
        case 'next': player.next(); break;
        case 'previous': player.previous(); break;
        case 'seek': if (Number.isFinite(t)) player.seek(t); break;
        case 'cue': if (findTrack(trackId)) player.cue(trackId); break;
        default: break;
      }
    },
    status: () => player.status(),
    findTrack: (id) => findTrack(id)?.track || null,
    applyVolume() { plAudio.setMasterDb(data().volume ?? 0); },
  };
}
