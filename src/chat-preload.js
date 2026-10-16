'use strict';
// Runs inside embedded chat pages (YouTube, Kick, TikTok, Discord, Facebook,
// Instagram popout chats). Watches the page for new chat messages and sends
// them to the studio so they appear in the combined feed and the on-stream
// chat overlay. Best effort: if a site changes its markup, its tab still works
// for reading and replying, only the merge into "All" stops.
const { ipcRenderer } = require('electron');

const RULES = [
  { host: /youtube\.com$/, item: 'yt-live-chat-text-message-renderer, yt-live-chat-paid-message-renderer', author: '#author-name', text: '#message' },
  { host: /kick\.com$/, item: '.chat-entry, [data-chat-entry], div[data-index] > div', author: '.chat-entry-username, button[title], [data-chat-entry-user]', text: '.chat-entry-content, span.font-normal, [data-chat-entry-content]' },
  { host: /tiktok\.com$/, item: '[data-e2e="chat-message"]', author: '[data-e2e="message-owner-name"]', text: '[data-e2e="chat-message"] > div:last-child, .comment-text' },
  { host: /discord\.com$/, item: 'li[id^="chat-messages-"]', author: 'span[id^="message-username-"] [class*="username"], span[id^="message-username-"]', text: 'div[id^="message-content-"]', inheritAuthor: true },
  { host: /facebook\.com$/, item: 'div[role="article"][aria-label^="Comment"]', author: 'a[role="link"] span, span[dir="auto"] > span', text: 'div[dir="auto"]' },
  { host: /instagram\.com$/, item: 'div[role="listitem"], ul li', author: 'h3 a, span a', text: 'span[dir="auto"]' },
  { host: /twitch\.tv$/, item: '.chat-line__message', author: '.chat-author__display-name', text: '[data-a-target="chat-line-message-body"], .message', skip: true },
];

const rule = RULES.find((r) => r.host.test(location.hostname));
const seen = new WeakSet();
let lastAuthor = '';
let ready = false;

function textOf(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }

function handle(node) {
  if (!rule || rule.skip || !(node instanceof Element)) return;
  const items = node.matches && node.matches(rule.item) ? [node] : [...node.querySelectorAll(rule.item)];
  for (const el of items) {
    if (seen.has(el)) continue;
    seen.add(el);
    let author = textOf(el.querySelector(rule.author));
    if (!author && rule.inheritAuthor) author = lastAuthor;
    if (author) lastAuthor = author;
    let text = textOf(el.querySelector(rule.text));
    if (!text) { text = textOf(el); if (author && text.startsWith(author)) text = text.slice(author.length).replace(/^[:\s]+/, ''); }
    if (!text || !ready) continue;
    ipcRenderer.sendToHost('chat-message', { author: author || 'Someone', text: text.slice(0, 500) });
  }
}

function start() {
  if (!rule || !document.body) return;
  // mark existing history as seen so only new messages are forwarded
  handle(document.body);
  ready = true;
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) handle(n);
  }).observe(document.body, { childList: true, subtree: true });
  ipcRenderer.sendToHost('chat-ready', { host: location.hostname });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 1500));
else setTimeout(start, 1500);
