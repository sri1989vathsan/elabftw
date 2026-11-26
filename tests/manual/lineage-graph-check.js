#!/usr/bin/env node
/**
 * Lineage tab, database branch: the logic of web/lineage-graph.js on stub data, no stack and no browser (generations, loop check, layout, table text).
 *   node tests/manual/lineage-graph-check.js
 */
const assert = require('assert');
const G = require('../../web/lineage-graph.js');
let failed = 0;
const check = (name, fn) => { try { fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '  -> ' + e.message); } };

// links are [daughter, parent]: 10 = backbone of 5 and insert of 5 is 11, 5 -> 20 and 21, 20 -> 30, 12 is parent of 10
const links = [[5, 10], [5, 11], [10, 12], [20, 5], [21, 5], [30, 20]];
const roles = { '5-10': 'backbone', '5-11': 'insert', '10-12': 'derived', '20-5': 'derived', '21-5': 'derived', '30-20': 'primers' };
const nodes = [5, 10, 11, 12, 20, 21, 30, 99].map(id => ({ id, title: 'n' + id, category: 'Plasmids', state: 'ok' }));

check('generations', () => assert.deepStrictEqual(G.levels(links, 5), { 5: 0, 10: -1, 11: -1, 12: -2, 20: 1, 21: 1, 30: 2 }));
check('an entry unrelated to the selected one has no generation', () => assert.strictEqual(G.levels(links, 5)[99], undefined));
check('a loop in the data ends', () => assert.ok(Object.keys(G.levels([[1, 2], [2, 1]], 1)).length === 2));
check('cycle: itself, a daughter, a grand-daughter', () => {
  assert.ok(G.wouldCycle(links, 5, 5));
  assert.ok(G.wouldCycle(links, 5, 20));
  assert.ok(G.wouldCycle(links, 5, 30));
});
check('no cycle: a parent, a sibling, an unrelated entry', () => {
  assert.ok(!G.wouldCycle(links, 20, 11));
  assert.ok(!G.wouldCycle(links, 20, 21));
  assert.ok(!G.wouldCycle(links, 5, 99));
});
const lay = G.layout(nodes, links, roles, 5);
const box = id => lay.boxes.find(b => b.id === id);
check('four columns, oldest left, selected one in the third', () => {
  assert.deepStrictEqual([12, 10, 5, 20].map(id => box(id).level), [-2, -1, 0, 1]);
  assert.ok(box(12).x < box(10).x && box(10).x < box(5).x && box(5).x < box(20).x && box(20).x < box(30).x);
  assert.strictEqual(lay.boxes.length, 7);
});
check('the parents carry their role as subtitle, the daughters their module', () => {
  assert.strictEqual(box(10).subtitle, 'Backbone');
  assert.strictEqual(box(11).subtitle, 'Insert');
  assert.strictEqual(box(20).subtitle, 'Plasmids');
});
check('parents are ordered by role (backbone above insert)', () => assert.ok(box(10).y < box(11).y));
check('boxes do not overlap and stay inside the picture', () => {
  lay.boxes.forEach(a => {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= lay.width && a.y + a.h <= lay.height, 'inside ' + a.id);
    lay.boxes.forEach(b => { if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, a.id + ' over ' + b.id); });
  });
});
check('one arrow per link, from the parent right side to the daughter left side', () => {
  assert.strictEqual(lay.edges.length, links.length);
  const e = lay.edges.find(x => x.from === 10 && x.to === 5);
  assert.ok(e.x1 === box(10).x + box(10).w && e.x2 === box(5).x);
});
check('a lone entry gives one box', () => assert.strictEqual(G.layout([nodes[0]], [], {}, 5).boxes.length, 1));
check('removed and hidden entries get a plain subtitle on the daughter side', () => {
  const l = G.layout([nodes[0], { id: 7, title: 'Removed item', state: 'removed' }, { id: 8, title: 'Item you cannot read', state: 'hidden' }], [[7, 5], [8, 5]], {}, 5);
  assert.deepStrictEqual([7, 8].map(id => l.boxes.find(b => b.id === id).subtitle), ['removed', 'no access']);
});
check('experiments and resources: parents show their category, not a role', () => {
  const l = G.layout(nodes, links, roles, 5, { showRoles: false });
  assert.deepStrictEqual([10, 11].map(id => l.boxes.find(b => b.id === id).subtitle), ['Plasmids', 'Plasmids']);
});
check('table text: tab separated and CSV with quotes', () => {
  const rows = [{ title: 'a "x", b', module: 'Plasmids', depth: 2, role: 'backbone', path: [{ title: 'p' }, { title: 'a' }] }];
  assert.strictEqual(G.tableText(rows, '\t').split('\n')[1], 'a "x", b\tPlasmids\t2\tBackbone\tp > a');
  assert.strictEqual(G.tableText(rows, ',').split('\n')[1], '"a ""x"", b","Plasmids","2","Backbone","p > a"');
  assert.strictEqual(G.tableText([], ',').split('\n').length, 1);
});
console.log(failed ? failed + ' FAILED' : 'ALL PASS');
process.exit(failed ? 1 : 0);
