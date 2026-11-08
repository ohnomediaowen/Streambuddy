// Per-canvas layer order (compositor.js layerOrder / moveLayer / placeLayer).
import assert from 'node:assert/strict';
globalThis.window = { SBLayout: {} };
const { layerOrder, moveLayer, placeLayer } = await import('../src/renderer/js/compositor.js');

const mk = () => ({ items: ['a', 'b', 'c', 'd'].map((id) => ({ id })) });
const ids = (sc, k) => layerOrder(sc, k).map((i) => i.id).join('');
const item = (sc, id) => sc.items.find((i) => i.id === id);

let sc = mk();
assert.equal(ids(sc, 'horizontal'), 'abcd');
assert.equal(ids(sc, 'vertical'), 'abcd', 'vertical follows horizontal by default');

// Horizontal move without an own vertical order: vertical follows.
moveLayer(sc, item(sc, 'a'), 'top', 'horizontal');
assert.equal(ids(sc, 'horizontal'), 'bcda');
assert.equal(ids(sc, 'vertical'), 'bcda');

// Moving on vertical splits it off; horizontal is untouched.
moveLayer(sc, item(sc, 'a'), 'bottom', 'vertical');
assert.equal(ids(sc, 'vertical'), 'abcd');
assert.equal(ids(sc, 'horizontal'), 'bcda');
// ...and from then on horizontal moves leave vertical alone.
moveLayer(sc, item(sc, 'b'), 1, 'horizontal');
assert.equal(ids(sc, 'horizontal'), 'cbda');
assert.equal(ids(sc, 'vertical'), 'abcd');

// New items land on top of the vertical stack; removed ones disappear.
sc.items.push({ id: 'e' });
assert.equal(ids(sc, 'vertical'), 'abcde');
sc.items = sc.items.filter((i) => i.id !== 'c');
assert.equal(ids(sc, 'vertical'), 'abde');

// Drag placement.
sc = mk();
placeLayer(sc, item(sc, 'd'), 0, 'vertical');
assert.equal(ids(sc, 'vertical'), 'dabc');
assert.equal(ids(sc, 'horizontal'), 'abcd');
placeLayer(sc, item(sc, 'a'), 3, 'horizontal');
assert.equal(ids(sc, 'horizontal'), 'bcda');
assert.equal(moveLayer(sc, item(sc, 'a'), 1, 'horizontal'), false, 'already on top');
console.log('layers OK');
