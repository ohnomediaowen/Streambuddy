// In Cue Stream the show runs inside the studio window (the Show tab) and uses the studio's
// bridge to the main process. Same origin, so the studio can also hear the show's audio.
(function () {
  try {
    if (!window.cueline && window.parent !== window) window.cueline = window.parent.cueStreamShowApi || window.parent.cueline;
  } catch (e) { /* not inside the studio */ }
})();
