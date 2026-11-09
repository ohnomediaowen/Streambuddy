// Fills in what older iPad Safari (iOS 12 and earlier) lacks, so the remote works on iPads that
// can't update: pointer events, replaceChildren, Object.fromEntries, flatMap, ResizeObserver,
// CSS inset and flexbox gap. Plain ES5 on purpose; loaded before remote.build.js.
(function () {
  'use strict';
  var w = window, d = document;

  // Anything that still breaks shows on the screen instead of a silent "Connecting…".
  w.addEventListener('error', function (e) {
    var t = d.getElementById('ov-text');
    if (t && e && e.message) t.textContent = 'This iPad hit a problem: ' + e.message + ' (iOS ' + ((navigator.userAgent.match(/OS (\d+)_(\d+)/) || []).slice(1).join('.') || '?') + ')';
  });

  if (!Object.fromEntries) {
    Object.fromEntries = function (it) {
      var o = {};
      Array.from(it).forEach(function (kv) { o[kv[0]] = kv[1]; });
      return o;
    };
  }
  if (!Array.prototype.flatMap) {
    Object.defineProperty(Array.prototype, 'flatMap', {
      configurable: true, writable: true,
      value: function (fn, self) { return [].concat.apply([], this.map(fn, self)); },
    });
  }
  if (!Array.prototype.flat) {
    Object.defineProperty(Array.prototype, 'flat', {
      configurable: true, writable: true,
      value: function () { return [].concat.apply([], this); },
    });
  }
  [Element.prototype, DocumentFragment.prototype].forEach(function (P) {
    if (!P.replaceChildren) {
      P.replaceChildren = function () {
        while (this.firstChild) this.removeChild(this.firstChild);
        for (var i = 0; i < arguments.length; i++) {
          var n = arguments[i];
          this.appendChild(typeof n === 'string' ? d.createTextNode(n) : n);
        }
      };
    }
  });

  if (!w.ResizeObserver) {
    w.ResizeObserver = function (cb) {
      var els = [];
      var fire = function () { cb(els.map(function (el) { return { target: el, contentRect: el.getBoundingClientRect() }; })); };
      w.addEventListener('resize', fire);
      w.addEventListener('orientationchange', function () { setTimeout(fire, 300); });
      this.observe = function (el) { els.push(el); setTimeout(fire, 0); };
      this.unobserve = function (el) { els = els.filter(function (x) { return x !== el; }); };
      this.disconnect = function () { els = []; };
    };
  }

  // Pointer events from touch (and mouse). Each listener for pointerX also hears the matching
  // touch/mouse events, turned into an object with the fields the remote reads.
  if (!w.PointerEvent) {
    var TOUCH = { pointerdown: 'touchstart', pointermove: 'touchmove', pointerup: 'touchend', pointercancel: 'touchcancel' };
    var MOUSE = { pointerdown: 'mousedown', pointermove: 'mousemove', pointerup: 'mouseup' };
    var lastTouch = 0;
    var wrapTouch = function (fn) {
      return function (e) {
        lastTouch = Date.now();
        var t = (e.changedTouches && e.changedTouches[0]) || {};
        var ev = {
          type: e.type, target: e.target, currentTarget: e.currentTarget, pointerId: t.identifier || 1, pointerType: 'touch',
          clientX: t.clientX, clientY: t.clientY, pageX: t.pageX, pageY: t.pageY, button: 0, buttons: e.type === 'touchend' ? 0 : 1, isPrimary: true,
          shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, timeStamp: e.timeStamp, original: e,
          preventDefault: function () { if (e.cancelable && e.type !== 'touchstart') e.preventDefault(); }, stopPropagation: function () { e.stopPropagation(); },
        };
        return fn.call(this, ev);
      };
    };
    var wrapMouse = function (fn) {
      return function (e) {
        if (Date.now() - lastTouch < 800) return; // the mouse event iOS fires after a tap
        try { Object.defineProperty(e, 'pointerId', { value: 1 }); Object.defineProperty(e, 'pointerType', { value: 'mouse' }); } catch (x) { /* read-only */ }
        return fn.call(this, e);
      };
    };
    var add = EventTarget.prototype.addEventListener;
    var remove = EventTarget.prototype.removeEventListener;
    var MAP = typeof WeakMap === 'function' ? new WeakMap() : null;
    EventTarget.prototype.addEventListener = function (type, fn, opts) {
      if (!TOUCH[type] || !fn || !MAP) return add.call(this, type, fn, opts);
      var pair = MAP.get(fn) || { t: wrapTouch(fn), m: wrapMouse(fn) };
      MAP.set(fn, pair);
      add.call(this, TOUCH[type], pair.t, { passive: false, capture: !!(opts && opts.capture === true) || opts === true });
      if (MOUSE[type]) add.call(this, MOUSE[type], pair.m, opts);
    };
    EventTarget.prototype.removeEventListener = function (type, fn, opts) {
      if (!TOUCH[type] || !fn || !MAP) return remove.call(this, type, fn, opts);
      var pair = MAP.get(fn);
      if (!pair) return;
      remove.call(this, TOUCH[type], pair.t, { capture: !!(opts && opts.capture === true) || opts === true });
      if (MOUSE[type]) remove.call(this, MOUSE[type], pair.m, opts);
    };
    if (!Element.prototype.setPointerCapture) Element.prototype.setPointerCapture = function () {};
    if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = function () {};
    if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = function () { return false; };
  }

  // Flexbox gap (Safari 14.1). The other CSS fallbacks are written into remote.build.css.
  var flexGap = (function () {
    var f = d.createElement('div');
    f.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
    f.appendChild(d.createElement('div')); f.appendChild(d.createElement('div'));
    (d.body || d.documentElement).appendChild(f);
    var ok = f.scrollHeight === 1;
    f.parentNode.removeChild(f);
    return ok;
  })();
  if (!flexGap) {
    // Space the children of flex boxes with margins, from each box's own gap value.
    var fixGaps = function () {
      var all = d.body.getElementsByTagName('*');
      for (var i = 0; i < all.length; i++) {
        var el = all[i], cs = getComputedStyle(el);
        if (cs.display !== 'flex' && cs.display !== 'inline-flex') continue;
        var col = cs.flexDirection.indexOf('column') === 0;
        var g = parseFloat(col ? (cs.rowGap || cs.gridRowGap) : (cs.columnGap || cs.gridColumnGap)) || 0;
        var g2 = parseFloat(col ? (cs.columnGap || cs.gridColumnGap) : (cs.rowGap || cs.gridRowGap)) || 0;
        if (!g && !g2) continue;
        var first = true;
        for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
          if (c.hidden || getComputedStyle(c).display === 'none' || getComputedStyle(c).position === 'absolute') continue;
          if (col) c.style.marginTop = first ? '' : g + 'px';
          else { c.style.marginLeft = first ? '' : g + 'px'; if (cs.flexWrap === 'wrap' && g2) c.style.marginBottom = g2 + 'px'; }
          first = false;
        }
      }
    };
    var queued = false;
    var schedule = function () { if (queued) return; queued = true; setTimeout(function () { queued = false; fixGaps(); }, 50); };
    d.addEventListener('DOMContentLoaded', function () {
      fixGaps();
      new MutationObserver(schedule).observe(d.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
      w.addEventListener('resize', schedule);
    });
  }
})();
