// Small stroke icons for cue types and continue modes (24×24 grid, currentColor).
const wrap = (body, extra = '') => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`;

export const TYPE_ICONS = {
  audio: wrap('<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a7.5 7.5 0 0 1 0 11"/>'),
  video: wrap('<rect x="3" y="5.5" width="13" height="13" rx="2"/><path d="M16 10.5l5-3v9l-5-3"/>'),
  image: wrap('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M20 16.5l-5-5-8.5 8"/>'),
  fade: wrap('<path d="M3 6h4l10 12h4"/><path d="M3 18h18" opacity=".4"/>'),
  wait: wrap('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2"/><path d="M10 2.5h4"/>'),
  group: wrap('<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M6 13h15M6 18h15M3.5 13v5"/>'),
  start: wrap('<path d="M7 4.5v15l12-7.5z"/>'),
  stop: wrap('<rect x="5.5" y="5.5" width="13" height="13" rx="2"/>'),
  pause: wrap('<path d="M8.5 5v14M15.5 5v14"/>'),
  goto: wrap('<path d="M4 12h12"/><path d="M12 7l5 5-5 5"/><path d="M20 4v16"/>'),
  memo: wrap('<path d="M6 3.5h9l4 4V20.5H6z"/><path d="M9 11h7M9 15h7"/>'),
  broadcast: wrap('<circle cx="12" cy="12" r="2.2"/><path d="M8 8a5.6 5.6 0 0 0 0 8M16 8a5.6 5.6 0 0 1 0 8"/><path d="M5 5a9.9 9.9 0 0 0 0 14M19 5a9.9 9.9 0 0 1 0 14"/>'),
};

export const CONTINUE_ICONS = {
  none: '',
  'auto-continue': wrap('<path d="M12 4v13"/><path d="M7 13l5 5 5-5"/>', 'class="ac"'),
  'auto-follow': wrap('<path d="M12 4v13"/><path d="M7 13l5 5 5-5"/><path d="M6 21h12"/>', 'class="af"'),
};

export const TWISTY = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 3l3.5 4 3.5-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
export const ICON_PAUSE = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="1.5" width="3" height="9" rx=".6"/><rect x="7" y="1.5" width="3" height="9" rx=".6"/></svg>';
export const ICON_PLAY = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.5v9l7.5-4.5z"/></svg>';
export const ICON_STOP = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>';

export const LINK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="2.5" y="5" width="8" height="6" rx="1"/><rect x="13.5" y="13" width="8" height="6" rx="1"/><path d="M6.5 11v4h11v-2M17.5 13V9h-6"/></svg>';
export const ICON_STOP_ALL = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="4.5" width="8" height="8" rx="1"/><rect x="6.5" y="2" width="8" height="8" rx="1" opacity=".55"/></svg>';

export const T_ICONS = {
  restart: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="1.8" height="10" rx=".5"/><path d="M13.5 3.2v9.6L5.6 8z"/></svg>',
  back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.6 3.5v9L1.5 8zM14.5 3.5v9L8.4 8z"/></svg>',
  play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9.5-5.5z"/></svg>',
  pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx=".7"/><rect x="9.5" y="2.5" width="3" height="11" rx=".7"/></svg>',
  fwd: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3.5v9L7.6 8zM8.4 3.5v9L14.5 8z"/></svg>',
  stop: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1.4"/></svg>',
  up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 4l5 6H3z"/></svg>',
  down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12L3 6h10z"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="13" rx="1.5"/><path d="M8.5 20.5h7M12 17v3.5"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
  panel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>',
};
