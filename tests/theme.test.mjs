// The light/dark button (src/theme.js). Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { saveChoice, savedChoice, themeOf, toggledChoice } from '../src/theme.js';

test('follows the system until the button is pressed', () => {
  assert.equal(themeOf('system', false), 'light');
  assert.equal(themeOf('system', true), 'dark');
  assert.equal(themeOf('dark', false), 'dark');
  assert.equal(themeOf('light', true), 'light');
});

test('the button flips the look; flipping back to the system look follows the system again', () => {
  // system is light
  assert.equal(toggledChoice('system', false), 'dark');
  assert.equal(toggledChoice('dark', false), 'system');
  // system is dark
  assert.equal(toggledChoice('system', true), 'light');
  assert.equal(toggledChoice('light', true), 'system');
  // an override that already matches the system (the system changed since): still flips the look
  assert.equal(themeOf(toggledChoice('dark', true), true), 'light');
});

test('the choice is remembered, and blocked storage is fine', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  assert.equal(savedChoice(storage), 'system');
  saveChoice('dark', storage);
  assert.equal(savedChoice(storage), 'dark');
  saveChoice('system', storage);
  assert.equal(store.size, 0, 'following the system leaves nothing behind');
  store.set('wnit.theme', 'purple');
  assert.equal(savedChoice(storage), 'system');
  const fail = () => {
    throw new Error('denied');
  };
  assert.equal(savedChoice({ getItem: fail }), 'system');
  assert.doesNotThrow(() => saveChoice('dark', { setItem: fail, removeItem: fail }));
});
