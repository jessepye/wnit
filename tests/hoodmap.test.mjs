// WNIT's own neighborhood map: the data file scripts/hoodmap/
// builds, and the code that reads it. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { answerFor, explain, levelsOf } from '../src/answer.js';
import { AUTO_ZOOM, atLevel, createHoodData, createHoodMapSource, initialMode, levelForZoom, rememberMode } from '../src/hoodmap.js';

const data = JSON.parse(readFileSync(new URL('../data/hoods/austin.json', import.meta.url)));
const hoods = () => createHoodData({ fetchImpl: async () => ({ ok: true, json: async () => data }) });
const shapes = data.features.filter((f) => f.geometry.type !== 'Point');
const points = data.features.filter((f) => f.geometry.type === 'Point');

const SPOTS = {
  hydePark: [30.306, -97.729],
  clarksville: [30.2805, -97.76],
  mueller: [30.299, -97.706],
  travisHeights: [30.244, -97.742],
  westLakeHills: [30.296, -97.802], // its own city, surrounded by Austin
  houston: [29.76, -95.37],
};

test('on by default ("auto"); a choice is remembered on the device', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(initialMode(storage), 'auto');
  assert.equal(initialMode(null), 'auto');
  for (const m of ['areas', 'neighborhoods', 'labels', 'off', 'auto']) {
    rememberMode(m, storage);
    assert.equal(initialMode(storage), m);
  }
  store.set('wnit.hoods', 'sideways');
  assert.equal(initialMode(storage), 'auto', 'unknown values mean auto');
  const fail = () => {
    throw new Error('denied');
  };
  const blocked = { getItem: fail, setItem: fail };
  assert.equal(initialMode(blocked), 'auto');
  assert.doesNotThrow(() => rememberMode('off', blocked));
});

test('only downloads anything when the view is over Austin', () => {
  const h = hoods();
  assert.equal(h.overlaps(-97.8, 30.2, -97.7, 30.3), true, 'central Austin');
  assert.equal(h.overlaps(-98.5, 29.3, -98.4, 29.5), false, 'San Antonio');
  assert.equal(h.overlaps(-180, -85, 180, 85), true, 'the whole world (the layer also needs zoom >= 8)');
});

test('auto mode: bigger areas zoomed out, smaller ones zoomed in', () => {
  assert.equal(levelForZoom(9), 1);
  assert.equal(levelForZoom(AUTO_ZOOM[2][0]), 2);
  assert.equal(levelForZoom(12.5), 2);
  assert.equal(levelForZoom(AUTO_ZOOM[3][0]), 3);
  assert.equal(levelForZoom(18), 3);
});

test('the Austin file: three levels, each shape nested in one of the level above', () => {
  const byId = new Map(shapes.map((f) => [f.properties.id, f.properties]));
  for (const level of [1, 2, 3]) {
    const n = shapes.filter((f) => f.properties.level === level).length;
    assert.equal(n, data.properties.counts[level], `level ${level} count`);
    assert.ok(n > 50, `level ${level} has a real number of shapes (${n})`);
  }
  for (const { properties: p } of shapes) {
    assert.ok(p.name && typeof p.name === 'string', p.id);
    assert.equal(typeof p.color, 'number', p.id);
    if (p.level === 1) assert.equal(p.parent, null, p.id);
    else assert.equal(byId.get(p.parent)?.level, p.level - 1, `${p.id} (${p.name}) sits inside a level-${p.level - 1} shape`);
  }
  // one label point per shape
  assert.equal(points.length, shapes.length);
  const ids = new Set(points.map((f) => f.properties.id));
  assert.ok(shapes.every((f) => ids.has(f.properties.id)));
  // finer levels have more shapes
  assert.ok(data.properties.counts[1] < data.properties.counts[2] && data.properties.counts[2] < data.properties.counts[3]);
});

test('finds the shapes around a spot, at every level', async () => {
  const h = hoods();
  await h.load();
  const names = (spot) => {
    const hit = h.find(...SPOTS[spot]);
    return hit && [1, 2, 3].map((l) => hit[l]?.properties.name);
  };
  assert.deepEqual(names('hydePark'), ['Hyde Park', 'Hyde Park', 'Hyde Park']);
  assert.deepEqual(names('clarksville'), ['Old West Austin', 'Clarksville', 'Clarksville']);
  assert.deepEqual(names('travisHeights').slice(0, 2), ['South River City', 'Travis Heights']);
  // the City calls it "RMMA" (the old airport); people say Mueller
  const mueller = h.find(...SPOTS.mueller)[1].properties;
  assert.equal(mueller.name, 'Mueller');
  assert.match(mueller.why, /RMMA/);
  assert.equal(h.find(...SPOTS.westLakeHills), null, 'not part of Austin');
  assert.equal(h.covers(...SPOTS.houston), false);
});

test('as a data source: the finest name, the bigger ones it sits in, an outline', async () => {
  const source = createHoodMapSource(hoods());
  const report = await source.lookup(...SPOTS.clarksville);
  const answer = answerFor(report);
  assert.equal(answer.title, 'Clarksville');
  assert.deepEqual(answer.broader, ['Old West Austin']);
  assert.equal(answer.where, 'Austin, Texas, United States');
  assert.equal(report.outline.from, 'hoodmap');
  const why = explain(answer, report).join(' ');
  assert.match(why, /WNIT's own neighborhood map/);
  assert.match(why, /inside “Old West Austin”/);
  const rows = levelsOf(report).map((r) => `${r.label}: ${r.name}`);
  assert.deepEqual(rows.slice(0, 3), ['smallest: Clarksville', 'area: Old West Austin', 'city: Austin']);

  const far = await source.lookup(...SPOTS.houston);
  assert.equal(answerFor(far).kind, 'none');
  assert.match(far.note, /only covers Austin/);
});

test('the card names the shape you can see at this zoom', async () => {
  const source = createHoodMapSource(hoods());
  const report = await source.lookup(30.2786, -97.7182); // the "Chestnut" spot from a screenshot
  const names = report.hoodmap.names;
  assert.equal(names[1], 'Chestnut');
  assert.notEqual(names[3], 'Chestnut', 'a smaller label shape inside it');

  const zoomedOut = atLevel(report, 2);
  assert.equal(answerFor(zoomedOut).title, names[2]);
  assert.equal(zoomedOut.outline.name, names[2]);
  assert.ok(zoomedOut.hoodmap.smaller.includes(names[3]));
  assert.match(explain(answerFor(zoomedOut), zoomedOut).join(' '), new RegExp(`Zoom in .*${names[3]}`));

  const close = atLevel(report, 3);
  assert.equal(answerFor(close).title, names[3]);
  assert.deepEqual(answerFor(close).broader, [names[2], names[1]].filter((n, i, all) => n !== names[3] && all.indexOf(n) === i));

  const far = atLevel(report, 1);
  assert.equal(answerFor(far).title, 'Chestnut');
  assert.deepEqual(answerFor(far).broader, []);
  assert.equal(atLevel(report, null), report, 'map off: unchanged (finest first)');
});
