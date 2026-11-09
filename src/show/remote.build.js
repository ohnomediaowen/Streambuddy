// GENERATED from remote.js by scripts/build-remote.cjs — edit remote.js, then run that script.
(function () {
"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
// Cue Stream touch remote. Runs in Safari on an iPad (or any browser) and sends commands to the
// computer running the show; it never plays sound itself.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls)
    e.className = cls; if (text != null)
    e.textContent = text; return e; };
const store = {
    get(k) { try {
        return localStorage.getItem(k);
    }
    catch (_a) {
        return null;
    } },
    set(k, v) { try {
        localStorage.setItem(k, v);
    }
    catch ( /* private mode */_a) { /* private mode */ } },
};
const R = {
    pin: store.get('cueline.remote.pin') || '',
    view: store.get('cueline.remote.view') || 'deck',
    bankId: store.get('cueline.remote.bank') || null,
    scope: 'both', structure: null, live: null, es: null, connected: false,
    rows: new Map(), tiles: new Map(), lastStop: 0,
};
// ---------- formatting ----------
function fmt(sec) {
    if (sec == null || !Number.isFinite(sec))
        return '';
    const t = Math.max(0, sec);
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    const d = Math.floor((t * 10) % 10);
    return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}.${d}`;
}
const setColor = (node, color) => {
    node.classList.toggle('colored', !!color);
    if (color)
        node.style.setProperty('--qc', `var(--q-${color})`);
    else
        node.style.removeProperty('--qc');
};
// ---------- talking to the computer ----------
function send(action) {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            const r = yield fetch('/api/action', {
                method: 'POST', keepalive: true,
                headers: { 'content-type': 'application/json', 'x-cueline-pin': R.pin },
                body: JSON.stringify(action),
            });
            if (r.status === 401)
                askPin('That PIN didn’t work.');
        }
        catch (_a) {
            setConnected(false);
        }
    });
}
function setConnected(on) {
    R.connected = on;
    $('conn').classList.toggle('on', on);
    $('conn').title = on ? 'Connected' : 'Not connected';
}
function overlay(title, text, { pin = false } = {}) {
    const ov = $('overlay');
    if (!title) {
        ov.hidden = true;
        return;
    }
    ov.hidden = false;
    $('ov-title').textContent = title;
    $('ov-text').textContent = text || '';
    $('pin-form').hidden = !pin;
    if (pin)
        setTimeout(() => $('pin').focus(), 50);
}
function askPin(msg) {
    var _a;
    (_a = R.es) === null || _a === void 0 ? void 0 : _a.close();
    R.es = null;
    setConnected(false);
    overlay('Enter the PIN', msg || 'This computer asks for a PIN. You’ll find it in Cue Stream › Settings › Remote.', { pin: true });
}
function connect() {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        (_a = R.es) === null || _a === void 0 ? void 0 : _a.close();
        R.es = null;
        let res;
        try {
            res = yield fetch(`/api/state?pin=${encodeURIComponent(R.pin)}`, { cache: 'no-store' });
        }
        catch (_b) {
            setConnected(false);
            overlay('Can’t reach Cue Stream', 'Check that this device is on the same network as the show computer and that remote control is turned on there. Retrying…');
            setTimeout(connect, 2000);
            return;
        }
        if (res.status === 401) {
            askPin(R.pin ? 'That PIN didn’t work.' : '');
            return;
        }
        if (!res.ok) {
            overlay('Remote control is off', 'Turn it on in Cue Stream › Settings › Remote. Retrying…');
            setTimeout(connect, 3000);
            return;
        }
        apply(yield res.json());
        const es = new EventSource(`/api/events?pin=${encodeURIComponent(R.pin)}`);
        R.es = es;
        es.addEventListener('hello', (e) => { apply(JSON.parse(e.data)); setConnected(true); overlay(null); });
        es.addEventListener('structure', (e) => { R.structure = JSON.parse(e.data); renderStructure(); });
        es.addEventListener('live', (e) => { R.live = JSON.parse(e.data); paintLive(); });
        es.addEventListener('deck', (e) => { if (D.editing || D.saving)
            return; const d = JSON.parse(e.data); D.deck = d && Array.isArray(d.pages) ? d : null; renderDeck(); });
        es.onopen = () => { setConnected(true); overlay(null); };
        es.onerror = () => {
            setConnected(false);
            if (es.readyState === EventSource.CLOSED) {
                overlay('Connection lost', 'Reconnecting…');
                setTimeout(connect, 1500);
            }
        };
    });
}
function apply(snap) {
    R.scope = snap.scope || 'both';
    if (snap.deck !== undefined && !D.editing)
        D.deck = snap.deck && Array.isArray(snap.deck.pages) ? snap.deck : null;
    if (snap.structure)
        R.structure = snap.structure;
    if (snap.live)
        R.live = snap.live;
    renderStructure();
    paintLive();
    if (!snap.structure)
        overlay('Waiting for the show…', 'Cue Stream is starting up.');
    else if (R.connected)
        overlay(null);
}
// ---------- views ----------
// Which pages this computer allows: "pads" scope is sound pad + playlist only; "list" scope is the
// cue list (and scenes); scenes need the Cue Stream studio.
function viewAllowed(v) {
    var _a;
    if (v === 'deck')
        return R.scope === 'both';
    if (v === 'scenes')
        return R.scope !== 'pads' && !!((_a = R.structure) === null || _a === void 0 ? void 0 : _a.scenes);
    if (R.scope === 'list')
        return v === 'list';
    if (R.scope === 'pads')
        return v === 'pads' || v === 'playlist';
    return true;
}
function setView(v) {
    if (!viewAllowed(v))
        v = ['list', 'pads', 'scenes'].find(viewAllowed) || 'list';
    R.view = v;
    store.set('cueline.remote.view', v);
    $('app').className = `view-${v}`;
    let shown = 0;
    for (const b of $('tabs').children) {
        b.setAttribute('aria-selected', String(b.dataset.view === v));
        b.hidden = !viewAllowed(b.dataset.view);
        if (!b.hidden)
            shown++;
    }
    $('tabs').classList.toggle('single', shown < 2);
    frames();
}
function renderStructure() {
    const st = R.structure;
    setView(R.view);
    if (!st)
        return;
    $('show-name').textContent = st.show || '';
    document.title = `${st.show || 'Cue Stream'} · Remote`;
    renderCues();
    renderPads();
    renderPlaylist();
    renderScenes();
    renderDeck();
}
// ---------- scenes (studio switcher) ----------
const scTiles = new Map();
function renderScenes() {
    var _a;
    const scenes = ((_a = R.structure) === null || _a === void 0 ? void 0 : _a.scenes) || [];
    const key = scenes.map((s) => `${s.id}:${s.name}`).join('|');
    const grid = $('sc-grid');
    if (grid.dataset.key === key)
        return;
    grid.dataset.key = key;
    scTiles.clear();
    grid.replaceChildren(...scenes.map((s, i) => {
        const t = el('button', 'sc-tile');
        t.append(el('span', 'sc-num', s.hotkey || (i < 9 ? String(i + 1) : '')), el('span', 'sc-name', s.name));
        let lastTap = 0;
        // Tap: preview in studio mode (program otherwise). Double-tap: straight to program.
        t.addEventListener('pointerdown', (e) => {
            var _a, _b;
            if (e.button > 0)
                return;
            e.preventDefault();
            t.classList.add('hit');
            setTimeout(() => t.classList.remove('hit'), 120);
            const now = Date.now();
            const dbl = now - lastTap < 350;
            lastTap = now;
            send({ type: 'scene', id: s.id, to: dbl && ((_b = (_a = R.live) === null || _a === void 0 ? void 0 : _a.studio) === null || _b === void 0 ? void 0 : _b.studioMode) ? 'program' : undefined });
        });
        scTiles.set(s.id, t);
        return t;
    }));
    paintScenes();
}
function paintScenes() {
    var _a, _b, _c, _d;
    const st = (_a = R.live) === null || _a === void 0 ? void 0 : _a.studio;
    if (!st)
        return;
    const names = new Map((((_b = R.structure) === null || _b === void 0 ? void 0 : _b.scenes) || []).map((s) => [s.id, s.name]));
    for (const [id, t] of scTiles) {
        t.classList.toggle('pgm', id === st.program);
        t.classList.toggle('pvw', !!st.studioMode && id === st.preview && id !== st.program);
        let tag = t.querySelector('.tag');
        const want = id === st.program ? ['pgm', 'Program'] : st.studioMode && id === st.preview ? ['pvw', 'Preview'] : null;
        if (!want) {
            tag === null || tag === void 0 ? void 0 : tag.remove();
            continue;
        }
        if (!tag) {
            tag = el('span', 'tag');
            t.append(tag);
        }
        tag.className = `tag ${want[0]}`;
        tag.textContent = want[1];
    }
    $('sc-pgm-name').textContent = names.get(st.program) || '';
    $('sc-pvw-name').textContent = names.get(st.preview) || '';
    $('sc-monitors').classList.toggle('single', !st.studioMode);
    const sb = $('sc-studio');
    sb.setAttribute('aria-pressed', String(!!st.studioMode));
    const same = !st.studioMode || st.preview === st.program;
    $('sc-take').disabled = same;
    $('sc-cut').disabled = same;
    $('sc-take').hidden = !st.studioMode;
    $('sc-cut').hidden = !st.studioMode;
    const sel = $('sc-trans');
    if (document.activeElement !== sel)
        sel.value = ((_c = st.transition) === null || _c === void 0 ? void 0 : _c.type) || 'fade';
    const on = [((_d = st.live) === null || _d === void 0 ? void 0 : _d.horizontal) && 'LIVE', st.recording && 'REC'].filter(Boolean).join(' · ');
    $('sc-onair').textContent = on;
    $('sc-hint').textContent = st.studioMode
        ? 'Tap a scene to put it in Preview, then Transition. Double-tap to send it straight to Program.'
        : 'Tap a scene to put it on Program. Turn on Studio mode to set up the next scene in Preview first.';
}
// Program / preview pictures, a few a second while this page is open.
function frames() {
    var _a, _b;
    clearTimeout(R.frameTimer);
    if (R.view !== 'scenes' || document.hidden)
        return;
    const load = (kind, img) => __awaiter(this, void 0, void 0, function* () {
        try {
            const r = yield fetch(`/api/frame/${kind}?t=${Date.now()}`, { cache: 'no-store', headers: { 'x-cueline-pin': R.pin } });
            if (r.status !== 200)
                return;
            const url = URL.createObjectURL(yield r.blob());
            const old = img.dataset.url;
            img.src = url;
            img.dataset.url = url;
            if (old)
                setTimeout(() => URL.revokeObjectURL(old), 1000);
        }
        catch ( /* offline: the connection banner says so */_a) { /* offline: the connection banner says so */ }
    });
    Promise.all([load('program', $('sc-pgm')), ((_b = (_a = R.live) === null || _a === void 0 ? void 0 : _a.studio) === null || _b === void 0 ? void 0 : _b.studioMode) ? load('preview', $('sc-pvw')) : null])
        .finally(() => { R.frameTimer = setTimeout(frames, 250); });
}
// ---------- playlist ----------
const plRows = new Map();
function plList() {
    var _a;
    const pl = (_a = R.structure) === null || _a === void 0 ? void 0 : _a.playlists;
    if (!pl)
        return null;
    return pl.lists.find((l) => l.id === (R.plListId || pl.currentId)) || pl.lists[0];
}
function renderPlaylist() {
    var _a, _b;
    const pl = R.structure.playlists;
    if (!pl)
        return;
    const lists = $('pl-lists');
    lists.replaceChildren();
    for (const l of pl.lists) {
        const b = el('button', null, l.name);
        b.dataset.id = l.id;
        b.setAttribute('aria-selected', String(l.id === ((_a = plList()) === null || _a === void 0 ? void 0 : _a.id)));
        b.addEventListener('click', () => { R.plListId = l.id; send({ type: 'playlistSelect', listId: l.id }); renderPlaylist(); paintLive(); });
        lists.append(b);
    }
    const box = $('pl-tracks');
    const scroll = box.scrollTop;
    box.replaceChildren();
    plRows.clear();
    (((_b = plList()) === null || _b === void 0 ? void 0 : _b.tracks) || []).forEach((t, i) => {
        const r = el('div', 'pt');
        const play = el('button', null, '▶');
        play.setAttribute('aria-label', `Play ${t.name} now`);
        play.addEventListener('click', () => send({ type: 'playlist', op: 'play', trackId: t.id }));
        const next = el('button', null, 'Next');
        next.setAttribute('aria-label', `Play ${t.name} next`);
        next.addEventListener('click', () => send({ type: 'playlist', op: 'cue', trackId: t.id }));
        const bar = el('i', 'bar');
        r.append(el('span', 'pt-n', String(i + 1)), el('span', 'pt-name', t.name), el('span', 'pt-dur', t.duration != null ? fmt(t.duration).replace(/\.\d$/, '') : ''), next, play, bar);
        box.append(r);
        plRows.set(t.id, { r, bar });
    });
    box.scrollTop = scroll;
}
function paintPlaylist() {
    var _a, _b;
    const p = (_a = R.live) === null || _a === void 0 ? void 0 : _a.playlist;
    const pl = (_b = R.structure) === null || _b === void 0 ? void 0 : _b.playlists;
    if (!p || !pl)
        return;
    const all = pl.lists.flatMap((l) => l.tracks);
    const find = (id) => all.find((t) => t.id === id);
    const view = $('pl-view');
    const playing = p.playing && !p.loading;
    view.classList.toggle('playing', playing);
    view.classList.toggle('paused', !!p.paused);
    const cur = find(p.trackId);
    $('pl-state').textContent = p.loading ? 'Loading…' : p.paused ? 'Paused' : playing ? 'Now playing' : cur ? 'Ready' : 'Stopped';
    $('pl-title').textContent = cur ? cur.name : 'Nothing queued';
    const nx = find(p.nextId);
    $('pl-next').textContent = playing && nx ? `Next: ${nx.name}` : '';
    $('pl-el').textContent = playing ? fmt(p.elapsed).replace(/\.\d$/, '') : '0:00';
    $('pl-rem').textContent = playing && p.remaining != null ? `-${fmt(p.remaining).replace(/\.\d$/, '')}` : '--:--';
    $('pl-fill').style.width = `${(playing ? p.progress || 0 : 0) * 100}%`;
    $('pl-play').textContent = playing && !p.paused ? '❚❚' : '▶';
    const vol = $('pl-vol');
    if (!R.plVolDrag) {
        vol.value = p.volume;
        $('pl-vol-val').textContent = `${p.volume > 0 ? '+' : ''}${p.volume.toFixed(1)} dB`;
    }
    for (const [id, row] of plRows) {
        const on = playing && id === p.trackId;
        row.r.classList.toggle('playing', on);
        row.r.classList.toggle('next', playing && id === p.nextId);
        row.bar.style.width = on ? `${(p.progress || 0) * 100}%` : '0';
    }
    for (const b of $('pl-lists').children)
        b.classList.toggle('live', playing && b.dataset.id === p.listId);
}
function renderCues() {
    const box = $('cues');
    const scroll = box.scrollTop;
    box.replaceChildren();
    R.rows.clear();
    for (const c of R.structure.cues) {
        const row = el('div', `cue${c.type === 'memo' ? ' memo' : ''}${c.armed ? '' : ' disarmed'}`);
        row.setAttribute('role', 'listitem');
        setColor(row, c.color);
        const num = el('span', 'cue-num', c.number);
        const name = el('span', 'cue-name');
        if (c.depth) {
            const ind = el('span', 'cue-ind');
            ind.style.setProperty('--d', c.depth);
            name.append(ind);
        }
        name.append(c.name);
        const time = el('span', 'cue-time', c.duration != null ? fmt(c.duration) : '');
        const bar = el('i', 'bar');
        row.append(num, name, time, bar);
        // Tap a cue to put it on standby (it moves the playhead; it doesn't play).
        row.addEventListener('click', () => send({ type: 'setPlayhead', cueId: c.id }));
        box.append(row);
        R.rows.set(c.id, { row, time, bar, cue: c });
    }
    box.scrollTop = scroll;
}
function bank() {
    var _a;
    const banks = ((_a = R.structure) === null || _a === void 0 ? void 0 : _a.pads.banks) || [];
    return banks.find((b) => b.id === R.bankId) || banks[0] || null;
}
function renderPads() {
    var _a, _b;
    const sp = R.structure.pads;
    const banks = $('banks');
    banks.replaceChildren();
    for (const b of sp.banks) {
        const btn = el('button', 'bank', b.name);
        btn.dataset.id = b.id;
        btn.setAttribute('aria-selected', String(b.id === ((_a = bank()) === null || _a === void 0 ? void 0 : _a.id)));
        btn.addEventListener('click', () => { R.bankId = b.id; store.set('cueline.remote.bank', b.id); renderPads(); paintLive(); });
        banks.append(btn);
    }
    const grid = $('pad-grid');
    grid.style.gridTemplateColumns = `repeat(${sp.cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${sp.rows}, minmax(0, 1fr))`;
    grid.replaceChildren();
    R.tiles.clear();
    for (const p of ((_b = bank()) === null || _b === void 0 ? void 0 : _b.pads) || []) {
        const t = el('div', `pad${p.has ? '' : ' empty'}`);
        setColor(t, p.has ? p.color : '');
        const fill = el('span', 'fill');
        const label = el('div', 'pad-label', p.label);
        const foot = el('div', 'pad-foot');
        const time = el('span', 'pad-time');
        let loopBtn = null;
        if (p.has) {
            const tx = el('div', 'pad-tx');
            const mk = (op, txt, title) => {
                const b = el('button', null, txt);
                b.title = title;
                b.setAttribute('aria-label', `${title} ${p.label}`);
                b.addEventListener('pointerdown', (e) => e.stopPropagation());
                b.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'padTransport', padId: p.id, op }); });
                return b;
            };
            loopBtn = mk('loop', '⟲', 'Loop');
            loopBtn.classList.toggle('on', p.mode === 'loop');
            tx.append(mk('play', '▶', 'Play'), mk('pause', '❚❚', 'Pause'), mk('stop', '■', 'Stop'), loopBtn);
            foot.append(tx);
            if (p.mode === 'hold')
                foot.append(el('span', 'pad-mode', 'Hold'));
            // Pads respond on touch-down; "play while held" pads stop on release.
            t.addEventListener('pointerdown', (e) => {
                if (e.button > 0)
                    return;
                try {
                    t.setPointerCapture(e.pointerId);
                }
                catch ( /* ignore */_a) { /* ignore */ }
                t.classList.add('down');
                send({ type: 'pad', padId: p.id, down: true });
            });
            const up = () => {
                if (!t.classList.contains('down'))
                    return;
                t.classList.remove('down');
                send({ type: 'pad', padId: p.id, down: false });
            };
            t.addEventListener('pointerup', up);
            t.addEventListener('pointercancel', up);
        }
        foot.append(time);
        t.append(fill, label, foot);
        grid.append(t);
        R.tiles.set(p.id, { t, fill, time });
    }
}
// ---------- live state ----------
function paintLive() {
    var _a, _b, _c;
    const st = R.structure;
    const live = R.live;
    if (!st || !live)
        return;
    const byId = new Map(st.cues.map((c) => [c.id, c]));
    const next = byId.get(live.playhead);
    const armed = live.standby;
    $('next').classList.toggle('armed', !!next && armed);
    $('next-state').textContent = !next ? 'End of list' : st.goMode !== 'standby' ? 'Next' : armed ? 'Standby' : 'Ready';
    $('next-num').textContent = (next === null || next === void 0 ? void 0 : next.number) ? `Q ${next.number}` : '';
    $('next-name').textContent = next ? next.name : 'Tap a cue to stand by';
    $('next-notes').textContent = (next === null || next === void 0 ? void 0 : next.notes) || '';
    const go = $('btn-go');
    const toArm = !!next && st.goMode === 'standby' && !armed;
    go.disabled = !next;
    go.classList.toggle('unarmed', toArm);
    $('go-word').textContent = toArm ? 'STANDBY' : 'GO';
    const pause = $('btn-pause');
    pause.textContent = live.paused ? 'Resume all' : 'Pause all';
    pause.classList.toggle('on', !!live.paused);
    // cue rows
    const running = new Map(live.running.map((r) => [r.id, r]));
    for (const [id, r] of R.rows) {
        const run = running.get(id);
        r.row.classList.toggle('playhead', id === live.playhead);
        r.row.classList.toggle('armed', id === live.playhead && armed);
        r.row.classList.toggle('running', !!run);
        r.row.classList.toggle('paused', !!(run === null || run === void 0 ? void 0 : run.paused));
        r.row.classList.toggle('warn', (run === null || run === void 0 ? void 0 : run.warn) === 'warn');
        r.row.classList.toggle('alert', (run === null || run === void 0 ? void 0 : run.warn) === 'alert');
        if (run) {
            r.time.textContent = run.phase !== 'action' ? 'waiting' : run.remaining != null ? `-${fmt(run.remaining)}` : fmt(run.elapsed);
            r.bar.style.width = `${((_a = run.progress) !== null && _a !== void 0 ? _a : (run.remaining == null ? 1 : 0)) * 100}%`;
        }
        else {
            r.time.textContent = r.cue.duration != null ? fmt(r.cue.duration) : '';
            r.bar.style.width = '0';
        }
    }
    if (live.playhead && live.playhead !== R.lastPlayhead) {
        R.lastPlayhead = live.playhead;
        (_b = R.rows.get(live.playhead)) === null || _b === void 0 ? void 0 : _b.row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    // active cues
    const act = $('active');
    const key = live.running.map((r) => r.id).join(',');
    if (act.dataset.key !== key) {
        act.dataset.key = key;
        act.replaceChildren(...live.running.map((r) => {
            const card = el('div', 'act');
            card.dataset.id = r.id;
            setColor(card, r.color);
            const stop = el('button', 'act-stop', '■');
            stop.setAttribute('aria-label', `Stop ${r.name}`);
            stop.addEventListener('click', () => send({ type: 'stopCue', cueId: r.id }));
            card.append(el('span', 'act-name', `${r.number ? `${r.number}  ` : ''}${r.name}`), el('span', 'act-time'), el('span', 'act-sub'), stop);
            return card;
        }));
    }
    for (const card of act.children) {
        const r = running.get(card.dataset.id);
        if (!r)
            continue;
        card.classList.toggle('paused', r.paused);
        card.classList.toggle('warn', r.warn === 'warn');
        card.classList.toggle('alert', r.warn === 'alert');
        card.style.setProperty('--p', `${((_c = r.progress) !== null && _c !== void 0 ? _c : 0) * 100}%`);
        card.querySelector('.act-time').textContent = r.phase !== 'action' ? 'waiting' : r.remaining != null ? `-${fmt(r.remaining)}` : '∞';
        card.querySelector('.act-sub').textContent = r.phase === 'action' ? `${fmt(r.elapsed)} played${r.paused ? ' · paused' : ''}` : 'pre-wait';
    }
    paintPlaylist();
    paintScenes();
    paintDeck();
    // pads
    const livePads = live.pads || {};
    for (const [id, tile] of R.tiles) {
        const s = livePads[id];
        tile.t.classList.toggle('playing', !!s);
        tile.t.classList.toggle('paused', !!(s === null || s === void 0 ? void 0 : s.paused));
        tile.t.classList.toggle('looping', !!(s === null || s === void 0 ? void 0 : s.loop));
        tile.fill.style.width = (s === null || s === void 0 ? void 0 : s.progress) != null ? `${s.progress * 100}%` : '0';
        tile.time.textContent = !s ? '' : s.loading ? '…' : `${s.paused ? '❚❚ ' : ''}${s.remaining != null ? `-${fmt(s.remaining)}` : fmt(s.elapsed)}`;
    }
    const liveSet = new Set(Object.keys(livePads));
    for (const btn of $('banks').children) {
        const b = st.pads.banks.find((x) => x.id === btn.dataset.id);
        btn.classList.toggle('live', !!(b === null || b === void 0 ? void 0 : b.pads.some((p) => liveSet.has(p.id))));
    }
}
// ---------- controls ----------
function tapButton(id, fn) {
    const b = $(id);
    // Fire on touch-down for the quickest response, like a hardware button.
    b.addEventListener('pointerdown', (e) => {
        if (e.button > 0 || b.disabled)
            return;
        e.preventDefault();
        b.classList.add('hit');
        setTimeout(() => b.classList.remove('hit'), 120);
        fn();
    });
}
tapButton('btn-go', () => send({ type: 'go' }));
tapButton('btn-stop', () => {
    const now = Date.now();
    const hard = now - R.lastStop < 600;
    R.lastStop = now;
    send({ type: 'stopAll', hard });
});
tapButton('btn-prev', () => send({ type: 'playhead', delta: -1 }));
tapButton('btn-next', () => send({ type: 'playhead', delta: 1 }));
tapButton('btn-pause', () => { var _a; return send({ type: ((_a = R.live) === null || _a === void 0 ? void 0 : _a.paused) ? 'resumeAll' : 'pauseAll' }); });
tapButton('pads-stop', () => send({ type: 'padStopAll' }));
tapButton('pl-prev', () => send({ type: 'playlist', op: 'previous' }));
tapButton('pl-play', () => send({ type: 'playlist', op: 'toggle' }));
tapButton('pl-stop', () => send({ type: 'playlist', op: 'stop' }));
tapButton('pl-nextb', () => send({ type: 'playlist', op: 'next' }));
{
    const vol = $('pl-vol');
    let t = 0;
    const push = (final) => {
        $('pl-vol-val').textContent = `${+vol.value > 0 ? '+' : ''}${(+vol.value).toFixed(1)} dB`;
        const now = Date.now();
        if (final || now - t > 60) {
            t = now;
            send({ type: 'playlistVolume', db: +vol.value });
        }
    };
    vol.addEventListener('pointerdown', () => { R.plVolDrag = true; });
    vol.addEventListener('input', () => push(false));
    vol.addEventListener('change', () => { push(true); R.plVolDrag = false; });
    vol.addEventListener('pointerup', () => { R.plVolDrag = false; });
}
tapButton('pads-fade', () => send({ type: 'padFadeAll' }));
tapButton('sc-take', () => send({ type: 'transition' }));
tapButton('sc-cut', () => send({ type: 'cut' }));
tapButton('sc-studio', () => { var _a, _b; return send({ type: 'studioMode', on: !((_b = (_a = R.live) === null || _a === void 0 ? void 0 : _a.studio) === null || _b === void 0 ? void 0 : _b.studioMode) }); });
$('sc-trans').addEventListener('change', (e) => send({ type: 'transitionType', value: e.target.value }));
for (const b of $('tabs').children)
    b.addEventListener('click', () => { setView(b.dataset.view); paintLive(); });
$('pin-form').addEventListener('submit', (e) => {
    e.preventDefault();
    R.pin = $('pin').value.trim();
    store.set('cueline.remote.pin', R.pin);
    overlay('Connecting…', '');
    connect();
});
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => { if (!document.hidden && !R.connected)
    connect(); frames(); });
setView(R.view);
overlay('Connecting…', '');
connect();
// ---------- deck: our own Stream-Deck-style button grid ----------
// A grid of big buttons, laid out on the iPad and saved on the show computer (every remote shares
// it). Buttons switch scenes, transition, go live, fire cues and pads, run the playlist… and light
// up to show what's on program, in preview, live or playing.
const ICONS = {
    scene: '<rect x="3" y="6" width="18" height="12" rx="1.5"/><path d="M7 3h10M9 21h6M6 9.5h4"/><circle cx="15" cy="10.5" r="1.6"/><path d="M12.5 15c.4-1.4 1.4-2.2 2.5-2.2s2.1.8 2.5 2.2"/>',
    camera: '<rect x="3" y="7" width="13" height="10" rx="2"/><path d="M16 11l5-3v8l-5-3z"/>',
    person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
    people: '<circle cx="9" cy="8.5" r="3"/><circle cx="17" cy="9.5" r="2.4"/><path d="M3 19.5c.6-3 2.9-4.7 6-4.7s5.4 1.7 6 4.7M15.5 14.6c2.6-.3 4.8 1.2 5.5 4"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
    image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
    next: '<path d="M5 5l9 7-9 7zM18 5v14"/>',
    prev: '<path d="M19 5l-9 7 9 7zM6 5v14"/>',
    go: '<path d="M5 12h13M13 6l6 6-6 6"/>',
    transition: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
    cut: '<circle cx="6" cy="7" r="2.5"/><circle cx="6" cy="17" r="2.5"/><path d="M8 8.5L20 18M8 15.5L20 6"/>',
    live: '<circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 16.2a6 6 0 0 0 0-8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 19.1a10 10 0 0 0 0-14.2"/>',
    record: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
    grid: '<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/>',
    star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
    alert: '<path d="M12 4L2.5 20h19z"/><path d="M12 10v4.5M12 17.5v.01"/>',
    heart: '<path d="M12 20s-7.5-4.6-7.5-10A4.2 4.2 0 0 1 12 7.5 4.2 4.2 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5h4"/>',
    money: '<path d="M12 3v18M16.5 7.5C15.8 6 14.2 5.5 12 5.5c-2.6 0-4.3 1.2-4.3 3s1.6 2.5 4.3 3 4.5 1.3 4.5 3.3-1.9 3.2-4.5 3.2c-2.3 0-4-.7-4.8-2.3"/>',
};
const COLORS = ['#4f8a83', '#3f6fb5', '#7f55b5', '#b5508a', '#b9474a', '#c27330', '#b5962a', '#3d8b52', '#555c66', '#1f2329'];
// What a button can do: label in the editor, default icon, what to choose, and whether it needs a
// press-and-hold (things you don't want to set off by brushing the screen).
const KINDS = [
    ['scene', 'Switch scene', 'scene', 'scene'],
    ['transition', 'Transition (preview → program)', 'transition'],
    ['cut', 'Cut (preview → program)', 'cut'],
    ['studioMode', 'Studio mode on / off', 'grid'],
    ['live', 'Go live / end stream (hold)', 'live', null, true],
    ['record', 'Record on / off (hold)', 'record', null, true],
    ['go', 'GO (cue list)', 'go'],
    ['cue', 'Start a cue', 'play', 'cue'],
    ['stopAll', 'Stop all cues', 'stop'],
    ['pause', 'Pause / resume all cues', 'pause'],
    ['next', 'Next cue (move playhead)', 'next'],
    ['prev', 'Previous cue (move playhead)', 'prev'],
    ['pad', 'Sound pad button', 'music', 'pad'],
    ['padStop', 'Stop all pads', 'stop'],
    ['plToggle', 'Playlist play / pause', 'music'],
    ['plNext', 'Playlist next track', 'next'],
    ['plStop', 'Playlist stop', 'stop'],
    ['page', 'Go to deck page', 'grid', 'page'],
];
const KIND = Object.fromEntries(KINDS.map(([id, label, icon, target, hold]) => [id, { id, label, icon, target, hold: !!hold }]));
const D = { deck: null, page: 0, editing: false, keys: [], saving: 0 };
function scenesList() { var _a; return ((_a = R.structure) === null || _a === void 0 ? void 0 : _a.scenes) || []; }
function sceneFor(b) { const l = scenesList(); return l.find((s) => s.id === b.sceneId) || l.find((s) => s.name === b.sceneName) || null; }
function padFor(b) {
    var _a, _b;
    for (const bank of ((_b = (_a = R.structure) === null || _a === void 0 ? void 0 : _a.pads) === null || _b === void 0 ? void 0 : _b.banks) || [])
        for (let i = 0; i < bank.pads.length; i++)
            if (bank.pads[i].id === b.padId)
                return { bank, pad: bank.pads[i], i };
    return null;
}
function cueFor(b) { var _a, _b; return ((_b = (_a = R.structure) === null || _a === void 0 ? void 0 : _a.cues) === null || _b === void 0 ? void 0 : _b.find((c) => c.id === b.cueId)) || null; }
function defaultLabel(b) {
    var _a;
    if (!b)
        return '';
    if (b.type === 'scene')
        return ((_a = sceneFor(b)) === null || _a === void 0 ? void 0 : _a.name) || b.sceneName || 'Scene';
    if (b.type === 'cue') {
        const c = cueFor(b);
        return c ? `${c.number ? `${c.number} ` : ''}${c.name}` : 'Cue';
    }
    if (b.type === 'pad') {
        const p = padFor(b);
        return p ? (p.pad.label || `${p.bank.name}${p.i + 1}`) : 'Pad';
    }
    if (b.type === 'page')
        return `Page ${(b.page || 0) + 1}`;
    return ({ transition: 'Transition', cut: 'Cut', studioMode: 'Studio Mode', live: 'Go Live', record: 'Record', go: 'GO', stopAll: 'Stop All', pause: 'Pause', next: 'Next Cue', prev: 'Prev Cue', padStop: 'Stop Pads', plToggle: 'Music', plNext: 'Next Song', plStop: 'Stop Music' })[b.type] || '';
}
// A fresh deck: every scene in order, then a page of show controls.
function defaultDeck() {
    const cols = 5;
    const rows = 3;
    const per = cols * rows;
    const scenes = scenesList().map((s) => ({ type: 'scene', sceneId: s.id, sceneName: s.name }));
    const pages = [];
    for (let i = 0; i < Math.max(1, scenes.length); i += per)
        pages.push({ buttons: scenes.slice(i, i + per) });
    pages.push({ buttons: ['transition', 'cut', 'studioMode', 'live', 'record', 'go', 'stopAll', 'pause', 'prev', 'next', 'plToggle', 'plNext', 'plStop', 'padStop'].map((type) => ({ type })) });
    return { cols, rows, pages };
}
// Until the first save, the deck follows the studio's scenes.
function deck() {
    if (D.deck)
        return D.deck;
    const d = defaultDeck();
    if (scenesList().length || D.editing)
        D.deck = d;
    return d;
}
function saveDeck() {
    return __awaiter(this, void 0, void 0, function* () {
        D.saving++;
        try {
            yield fetch('/api/deck', { method: 'POST', headers: { 'content-type': 'application/json', 'x-cueline-pin': R.pin }, body: JSON.stringify(deck()) });
        }
        catch ( /* offline: kept on this iPad until the next save */_a) { /* offline: kept on this iPad until the next save */ }
        finally {
            D.saving--;
        }
    });
}
function keyNode(b) {
    var _a, _b;
    const k = el('div', 'dk-key');
    const face = el('div', 'dk-face');
    k.append(face);
    if (!b) {
        k.classList.add('empty');
        return k;
    }
    k.style.setProperty('--kc', b.color || COLORS[b.type === 'live' || b.type === 'record' ? 4 : 0]);
    const icon = b.icon === 'none' ? null : ICONS[b.icon || ((_a = KIND[b.type]) === null || _a === void 0 ? void 0 : _a.icon)];
    if (icon)
        face.insertAdjacentHTML('beforeend', `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`);
    else
        face.classList.add('text-only');
    face.append(el('span', 'dk-label', b.label || defaultLabel(b)));
    if ((_b = KIND[b.type]) === null || _b === void 0 ? void 0 : _b.hold) {
        const hold = el('span', 'dk-hold');
        hold.append(el('i'));
        k.append(hold);
    }
    return k;
}
function renderDeck() {
    const dk = deck();
    D.page = Math.min(D.page, dk.pages.length - 1);
    const page = dk.pages[D.page];
    const n = dk.cols * dk.rows;
    const grid = $('dk-grid');
    D.keys = [];
    const nodes = [];
    for (let i = 0; i < n; i++) {
        const b = page.buttons[i] || null;
        const k = keyNode(b);
        k.dataset.i = i;
        bindKey(k, i);
        D.keys.push({ k, b });
        nodes.push(k);
    }
    grid.replaceChildren(...nodes);
    const pages = $('dk-pages');
    pages.replaceChildren(...dk.pages.map((_, i) => {
        const p = el('button', null, String(i + 1));
        if (i === D.page)
            p.setAttribute('aria-current', 'true');
        p.addEventListener('click', () => { D.page = i; renderDeck(); });
        return p;
    }));
    pages.hidden = dk.pages.length < 2 && !D.editing;
    $('dk-cols').value = dk.cols;
    $('dk-rows').value = dk.rows;
    layoutDeck();
    paintDeck();
}
// On a phone in portrait the deck shows three keys across (same order, more rows).
const phoneMQ = window.matchMedia ? window.matchMedia('(max-width: 600px)') : { matches: false };
function deckShape() {
    const dk = deck();
    const n = dk.cols * dk.rows;
    if (!phoneMQ.matches || dk.cols <= 3)
        return { cols: dk.cols, rows: dk.rows };
    return { cols: 3, rows: Math.ceil(n / 3) };
}
function layoutDeck() {
    const grid = $('dk-grid');
    const { cols, rows } = deckShape();
    grid.style.setProperty('--cols', cols);
    const r = grid.getBoundingClientRect();
    if (!r.width || !r.height)
        return;
    const gap = parseFloat(getComputedStyle(grid).columnGap) || 12;
    const byW = (r.width - gap * (cols - 1)) / cols;
    const byH = (r.height - gap * (rows - 1)) / rows;
    // Phones scroll a tall page rather than shrinking the keys below a thumb's width.
    const size = Math.floor(phoneMQ.matches ? Math.min(byW, Math.max(byH, Math.min(byW, 110))) : Math.min(byW, byH));
    grid.style.setProperty('--key', `${Math.max(56, size)}px`);
}
// Lights: program/preview scenes, live, recording, studio mode, playing pads and cues, music.
function paintDeck() {
    var _a, _b, _c, _d, _e, _f, _g, _h;
    if (!D.keys.length)
        return;
    const live = R.live || {};
    const st = live.studio || {};
    const running = new Set((live.running || []).map((r) => r.id));
    for (const { k, b } of D.keys) {
        k.classList.remove('pgm', 'pvw', 'on', 'live', 'rec');
        (_a = k.querySelector('.dk-badge')) === null || _a === void 0 ? void 0 : _a.remove();
        if (!b)
            continue;
        let badge = null;
        if (b.type === 'scene') {
            const sc = sceneFor(b);
            if (sc && sc.id === st.program) {
                k.classList.add('pgm');
                badge = ['', 'PGM'];
            }
            else if (sc && st.studioMode && sc.id === st.preview) {
                k.classList.add('pvw');
                badge = ['pvw', 'PVW'];
            }
        }
        else if (b.type === 'live' && (((_b = st.live) === null || _b === void 0 ? void 0 : _b.horizontal) || ((_c = st.live) === null || _c === void 0 ? void 0 : _c.vertical))) {
            k.classList.add('on', 'live');
            badge = ['', 'LIVE'];
        }
        else if (b.type === 'record' && st.recording) {
            k.classList.add('on', 'rec');
            badge = ['', 'REC'];
        }
        else if (b.type === 'studioMode' && st.studioMode)
            k.classList.add('on');
        else if (b.type === 'pad' && ((_d = live.pads) === null || _d === void 0 ? void 0 : _d[b.padId]))
            k.classList.add('on');
        else if (b.type === 'cue' && running.has(b.cueId))
            k.classList.add('on');
        else if (b.type === 'plToggle' && ((_e = live.playlist) === null || _e === void 0 ? void 0 : _e.playing) && !((_f = live.playlist) === null || _f === void 0 ? void 0 : _f.paused))
            k.classList.add('on');
        else if (b.type === 'pause' && live.paused)
            k.classList.add('on');
        else if (b.type === 'page' && b.page === D.page)
            k.classList.add('on');
        if (badge) {
            const t = el('span', `dk-badge ${badge[0]}`, badge[1]);
            k.append(t);
        }
    }
    const names = new Map(scenesList().map((s) => [s.id, s.name]));
    const status = $('dk-status');
    const onAir = ((_g = st.live) === null || _g === void 0 ? void 0 : _g.horizontal) || ((_h = st.live) === null || _h === void 0 ? void 0 : _h.vertical);
    status.innerHTML = '';
    if (st.program)
        status.append(`Program: ${names.get(st.program) || ''}`);
    if (st.studioMode && st.preview)
        status.append(`  ·  Preview: ${names.get(st.preview) || ''}`);
    if (onAir || st.recording) {
        status.append('  ·  ');
        status.append(el('b', 'live', [onAir && 'LIVE', st.recording && 'REC'].filter(Boolean).join(' · ')));
    }
}
// ---------- pressing ----------
function fire(b, down) {
    var _a, _b, _c, _d, _e;
    switch (b.type) {
        case 'scene': {
            if (!down)
                return;
            const sc = sceneFor(b);
            if (!sc) {
                flashHint('That scene isn’t in the studio any more. Edit the button to pick another.');
                return;
            }
            const now = Date.now();
            const dbl = D.lastScene === sc.id && now - D.lastSceneAt < 350;
            D.lastScene = sc.id;
            D.lastSceneAt = now;
            send({ type: 'scene', id: sc.id, to: dbl && ((_b = (_a = R.live) === null || _a === void 0 ? void 0 : _a.studio) === null || _b === void 0 ? void 0 : _b.studioMode) ? 'program' : undefined });
            return;
        }
        case 'pad':
            if (b.padId)
                send({ type: 'pad', padId: b.padId, down });
            return;
        default:
    }
    if (!down)
        return;
    switch (b.type) {
        case 'transition': return send({ type: 'transition' });
        case 'cut': return send({ type: 'cut' });
        case 'studioMode': return send({ type: 'studioMode', on: !((_d = (_c = R.live) === null || _c === void 0 ? void 0 : _c.studio) === null || _d === void 0 ? void 0 : _d.studioMode) });
        case 'live': return send({ type: 'goLive' });
        case 'record': return send({ type: 'record' });
        case 'go': return send({ type: 'go' });
        case 'stopAll': return send({ type: 'stopAll' });
        case 'pause': return send({ type: ((_e = R.live) === null || _e === void 0 ? void 0 : _e.paused) ? 'resumeAll' : 'pauseAll' });
        case 'next': return send({ type: 'playhead', delta: 1 });
        case 'prev': return send({ type: 'playhead', delta: -1 });
        case 'cue': return b.cueId ? send({ type: 'startCue', cueId: b.cueId }) : undefined;
        case 'padStop': return send({ type: 'padStopAll' });
        case 'plToggle': return send({ type: 'playlist', op: 'toggle' });
        case 'plNext': return send({ type: 'playlist', op: 'next' });
        case 'plStop': return send({ type: 'playlist', op: 'stop' });
        case 'page': {
            D.page = Math.min(b.page || 0, deck().pages.length - 1);
            renderDeck();
            return undefined;
        }
        default: return undefined;
    }
}
function flashHint(text) {
    const h = $('dk-hint');
    h.textContent = text;
    h.hidden = false;
    clearTimeout(D.hintTimer);
    D.hintTimer = setTimeout(() => { if (!D.editing)
        h.hidden = true;
    else
        h.textContent = 'Tap a button to change it. Long-press and drag to move it.'; }, 2600);
}
function bindKey(k, i) {
    let holdTimer = 0;
    let dragTimer = 0;
    let dragging = false;
    let pressed = false;
    let fired = false;
    const b = () => deck().pages[D.page].buttons[i] || null;
    k.addEventListener('pointerdown', (e) => {
        var _a, _b;
        if (e.button > 0)
            return;
        e.preventDefault();
        (_a = k.setPointerCapture) === null || _a === void 0 ? void 0 : _a.call(k, e.pointerId);
        pressed = true;
        fired = false;
        if (D.editing) {
            dragTimer = setTimeout(() => { dragging = true; k.classList.add('dragging'); }, 380);
            return;
        }
        const btn = b();
        if (!btn)
            return;
        k.classList.add('down');
        if ((_b = KIND[btn.type]) === null || _b === void 0 ? void 0 : _b.hold) {
            k.classList.add('holding');
            holdTimer = setTimeout(() => { fired = true; k.classList.remove('holding'); fire(btn, true); }, 800);
            return;
        }
        fire(btn, true);
    });
    k.addEventListener('pointermove', (e) => {
        var _a;
        if (!D.editing || !dragging)
            return;
        for (const { k: o } of D.keys)
            o.classList.remove('drop');
        const over = (_a = document.elementFromPoint(e.clientX, e.clientY)) === null || _a === void 0 ? void 0 : _a.closest('.dk-key');
        if (over && over !== k && over.dataset.i != null)
            over.classList.add('drop');
    });
    const end = (e, cancelled) => {
        var _a, _b;
        if (!pressed)
            return;
        pressed = false;
        k.classList.remove('down');
        if (D.editing) {
            clearTimeout(dragTimer);
            if (dragging) {
                dragging = false;
                k.classList.remove('dragging');
                const over = !cancelled && ((_a = document.elementFromPoint(e.clientX, e.clientY)) === null || _a === void 0 ? void 0 : _a.closest('.dk-key'));
                for (const { k: o } of D.keys)
                    o.classList.remove('drop');
                if (over && over !== k && over.dataset.i != null) {
                    const arr = deck().pages[D.page].buttons;
                    const j = +over.dataset.i;
                    const a = arr[i] || null;
                    arr[i] = arr[j] || null;
                    arr[j] = a;
                    saveDeck();
                    renderDeck();
                }
            }
            else if (!cancelled)
                openEditor(i);
            return;
        }
        const btn = b();
        if (!btn)
            return;
        if ((_b = KIND[btn.type]) === null || _b === void 0 ? void 0 : _b.hold) {
            clearTimeout(holdTimer);
            k.classList.remove('holding');
            if (!fired)
                flashHint(`Hold “${btn.label || defaultLabel(btn)}” for a moment to use it.`);
            return;
        }
        fire(btn, false);
    };
    k.addEventListener('pointerup', (e) => end(e, false));
    k.addEventListener('pointercancel', (e) => end(e, true));
}
// ---------- editing ----------
function setEditing(on) {
    D.editing = on;
    D.deck = deck();
    $('deck-view').classList.toggle('editing', on);
    $('dk-editbar').hidden = !on;
    $('dk-edit').hidden = on;
    $('dk-hint').hidden = !on;
    $('dk-hint').textContent = 'Tap a button to change it. Long-press and drag to move it.';
    renderDeck();
}
function openEditor(i) {
    const page = deck().pages[D.page];
    const orig = page.buttons[i] || null;
    const b = orig ? Object.assign({}, orig) : { type: 'scene' };
    if (!orig && scenesList()[0]) {
        b.sceneId = scenesList()[0].id;
        b.sceneName = scenesList()[0].name;
    }
    const type = $('f-type');
    const target = $('f-target');
    const label = $('f-label');
    type.replaceChildren(...KINDS.map(([id, text]) => { const o = el('option', null, text); o.value = id; return o; }));
    type.value = b.type;
    const fillTarget = () => {
        var _a, _b, _c, _d, _e;
        const kind = KIND[b.type];
        $('f-target-wrap').hidden = !kind.target;
        $('f-text-wrap').hidden = true;
        let opts = [];
        if (kind.target === 'scene')
            opts = scenesList().map((s) => [s.id, s.name]);
        if (kind.target === 'cue')
            opts = (((_a = R.structure) === null || _a === void 0 ? void 0 : _a.cues) || []).map((c) => [c.id, `${c.number ? `${c.number} · ` : ''}${'  '.repeat(c.depth || 0)}${c.name}`]);
        if (kind.target === 'pad')
            for (const bank of ((_c = (_b = R.structure) === null || _b === void 0 ? void 0 : _b.pads) === null || _c === void 0 ? void 0 : _c.banks) || [])
                bank.pads.forEach((p, n) => { if (p.has)
                    opts.push([p.id, `${bank.name}${n + 1} · ${p.label}`]); });
        if (kind.target === 'page')
            opts = deck().pages.map((_, n) => [String(n), `Page ${n + 1}`]);
        if (kind.target && !opts.length)
            opts = [['', kind.target === 'scene' ? 'No scenes yet' : kind.target === 'pad' ? 'No sound pad buttons have sounds yet' : 'Nothing to choose yet']];
        target.replaceChildren(...opts.map(([v, t]) => { const o = el('option', null, t); o.value = v; return o; }));
        const cur = kind.target === 'scene' ? (((_d = sceneFor(b)) === null || _d === void 0 ? void 0 : _d.id) || '') : kind.target === 'cue' ? b.cueId : kind.target === 'pad' ? b.padId : kind.target === 'page' ? String((_e = b.page) !== null && _e !== void 0 ? _e : 0) : '';
        if (cur != null && opts.some(([v]) => v === cur))
            target.value = cur;
        readTarget();
    };
    const readTarget = () => {
        var _a;
        const kind = KIND[b.type];
        const v = target.value;
        if (kind.target === 'scene') {
            b.sceneId = v;
            b.sceneName = ((_a = scenesList().find((s) => s.id === v)) === null || _a === void 0 ? void 0 : _a.name) || '';
        }
        if (kind.target === 'cue')
            b.cueId = v;
        if (kind.target === 'pad')
            b.padId = v;
        if (kind.target === 'page')
            b.page = parseInt(v, 10) || 0;
        preview();
    };
    const preview = () => {
        label.placeholder = defaultLabel(b);
        const node = keyNode(Object.assign(Object.assign({}, b), { label: label.value.trim() }));
        $('dk-preview').replaceWith(node);
        node.id = 'dk-preview';
        for (const btn of $('f-icons').children)
            btn.setAttribute('aria-pressed', String((b.icon || KIND[b.type].icon) === btn.dataset.icon));
        for (const btn of $('f-colors').children)
            btn.setAttribute('aria-pressed', String((b.color || COLORS[b.type === 'live' || b.type === 'record' ? 4 : 0]) === btn.dataset.color));
    };
    type.onchange = () => { const keepIcon = b.icon && b.icon !== KIND[b.type].icon; b.type = type.value; if (!keepIcon)
        delete b.icon; fillTarget(); };
    target.onchange = readTarget;
    label.value = (orig === null || orig === void 0 ? void 0 : orig.label) || '';
    label.oninput = preview;
    $('f-icons').replaceChildren(...[...Object.keys(ICONS), 'none'].map((name) => {
        const btn = el('button');
        btn.type = 'button';
        btn.dataset.icon = name;
        if (name === 'none') {
            btn.classList.add('none');
            btn.textContent = 'Text';
        }
        else
            btn.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[name]}</svg>`;
        btn.addEventListener('click', () => { b.icon = name; preview(); });
        return btn;
    }));
    $('f-colors').replaceChildren(...COLORS.map((c) => {
        const btn = el('button');
        btn.type = 'button';
        btn.dataset.color = c;
        btn.style.background = c;
        btn.setAttribute('aria-label', `Colour ${c}`);
        btn.addEventListener('click', () => { b.color = c; preview(); });
        return btn;
    }));
    $('dk-form-title').textContent = orig ? 'Edit button' : 'New button';
    fillTarget();
    const close = () => { $('dk-sheet').hidden = true; };
    $('dk-form').onsubmit = (e) => {
        e.preventDefault();
        // Keep only what this kind of button uses.
        const keep = { scene: ['sceneId', 'sceneName'], cue: ['cueId'], pad: ['padId'], page: ['page'] }[KIND[b.type].target] || [];
        const out = { type: b.type, label: label.value.trim() };
        for (const f of [...keep, 'icon', 'color'])
            if (b[f] != null && b[f] !== '')
                out[f] = b[f];
        if (!out.label)
            delete out.label;
        page.buttons[i] = out;
        close();
        saveDeck();
        renderDeck();
    };
    $('f-clear').onclick = () => { page.buttons[i] = null; close(); saveDeck(); renderDeck(); };
    $('f-cancel').onclick = close;
    $('dk-sheet').hidden = false;
}
// ---------- deck controls ----------
for (const [id, max] of [['dk-cols', 8], ['dk-rows', 6]]) {
    const sel = $(id);
    for (let n = 2; n <= max; n++) {
        const o = el('option', null, String(n));
        o.value = n;
        sel.append(o);
    }
    sel.addEventListener('change', () => {
        const dk = deck();
        const oldCols = dk.cols;
        const cols = +$('dk-cols').value;
        const rows = +$('dk-rows').value;
        // Keep each button in its row and column when the grid changes size.
        for (const p of dk.pages) {
            const next = [];
            p.buttons.forEach((btn, n) => { const r = Math.floor(n / oldCols); const c = n % oldCols; if (btn && r < rows && c < cols)
                next[r * cols + c] = btn; });
            p.buttons = Array.from({ length: cols * rows }, (_, n) => next[n] || null);
        }
        dk.cols = cols;
        dk.rows = rows;
        saveDeck();
        renderDeck();
    });
}
$('dk-edit').addEventListener('click', () => setEditing(true));
$('dk-done').addEventListener('click', () => setEditing(false));
$('dk-addpage').addEventListener('click', () => { const dk = deck(); dk.pages.push({ buttons: [] }); D.page = dk.pages.length - 1; saveDeck(); renderDeck(); });
$('dk-delpage').addEventListener('click', () => {
    const dk = deck();
    if (dk.pages.length < 2) {
        dk.pages[0].buttons = [];
    }
    else {
        dk.pages.splice(D.page, 1);
        D.page = Math.max(0, D.page - 1);
    }
    saveDeck();
    renderDeck();
});
$('dk-fill').addEventListener('click', () => {
    const dk = deck();
    const per = dk.cols * dk.rows;
    dk.pages[D.page].buttons = scenesList().slice(0, per).map((s) => ({ type: 'scene', sceneId: s.id, sceneName: s.name }));
    saveDeck();
    renderDeck();
});
new ResizeObserver(() => layoutDeck()).observe($('dk-grid'));
if (phoneMQ.addEventListener)
    phoneMQ.addEventListener('change', () => layoutDeck());
else if (phoneMQ.addListener)
    phoneMQ.addListener(() => layoutDeck());
// "Add to Home Screen" tip on iPhone/iPad Safari, until it's opened from the Home Screen or dismissed.
(() => {
    const standalone = navigator.standalone || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (standalone || !ios || store.get('cueline.remote.installTip') === 'no')
        return;
    $('install').hidden = false;
    document.body.classList.add('has-install');
    $('install-x').addEventListener('click', () => { $('install').hidden = true; document.body.classList.remove('has-install'); store.set('cueline.remote.installTip', 'no'); });
})();

})();
