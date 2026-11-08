import { icon } from './dom.js';

const toolIcons = {
  sceneAdd: 'plus', sceneRemove: 'minus', sceneUp: 'up', sceneDown: 'down',
  srcAdd: 'plus', srcRemove: 'minus', srcUp: 'up', srcDown: 'down', srcProps: 'gear', srcCopy: 'copy', srcPaste: 'paste',
};
for (const [id, name] of Object.entries(toolIcons)) {
  const el = document.getElementById(id);
  if (el) el.append(icon(name));
}

import('./app.js');
