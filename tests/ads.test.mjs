// Banner ads and their off switch (src/ads.js). Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ADS_KEY, adNetwork, adsChoice, bannerSize, createAds, saveAdsChoice, showing } from '../src/ads.js';

function memoryStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    has: (k) => m.has(k),
  };
}

const at = (search = '', hostname = 'whatneighborhoodisthis.com') => ({ search, hostname });

test('ads are on unless switched off, and the switch is remembered on the device', () => {
  const storage = memoryStorage();
  assert.equal(adsChoice(storage, at()), 'on');
  saveAdsChoice(storage, 'off');
  assert.equal(storage.getItem(ADS_KEY), 'off');
  assert.equal(adsChoice(storage, at()), 'off');
  saveAdsChoice(storage, 'on');
  assert.equal(storage.has(ADS_KEY), false, 'on is the default, so nothing is kept');
  assert.equal(adsChoice(storage, at()), 'on');
});

test('a link with ?ads=off or ?ads=on flips the switch and remembers it', () => {
  const storage = memoryStorage();
  assert.equal(adsChoice(storage, at('?ads=off')), 'off');
  assert.equal(adsChoice(storage, at()), 'off', 'remembered without the link');
  assert.equal(adsChoice(storage, at('?ads=on')), 'on');
  assert.equal(adsChoice(storage, at()), 'on');
  assert.equal(adsChoice(storage, at('?ads=maybe')), 'on', 'anything else is ignored');
});

test('blocked storage: ads stay on, nothing throws', () => {
  const blocked = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
    removeItem() {
      throw new Error('blocked');
    },
  };
  assert.equal(adsChoice(blocked, at()), 'on');
  assert.equal(adsChoice(blocked, at('?ads=off')), 'off', 'the link still works for this visit');
  assert.equal(adsChoice(null, at()), 'on');
});

function docWith(content) {
  return { querySelector: (sel) => (sel === 'meta[name="wnit-ads"]' && content !== null ? { getAttribute: () => content } : null) };
}

test('the ad network comes from <meta name="wnit-ads">, and only a well-formed one counts', () => {
  assert.equal(adNetwork(docWith(''), at()), null);
  assert.equal(adNetwork(docWith(null), at()), null);
  assert.deepEqual(adNetwork(docWith(' ca-pub-1234567890123456/9876543210 '), at()), {
    client: 'ca-pub-1234567890123456',
    slot: '9876543210',
  });
  assert.equal(adNetwork(docWith('ca-pub-1234567890123456'), at()), null, 'the ad unit is needed too');
  assert.equal(adNetwork(docWith('pub-1234567890123456/9876543210'), at()), null);
  assert.equal(adNetwork(docWith('ca-pub-123"><script>/1'), at()), null);
});

test('?adClient= overrides the meta tag on localhost only', () => {
  const q = '?adClient=ca-pub-1111111111111111/2222222222';
  assert.equal(adNetwork(docWith(''), at(q)), null, 'not on the real site');
  assert.deepEqual(adNetwork(docWith(''), at(q, 'localhost')), { client: 'ca-pub-1111111111111111', slot: '2222222222' });
  assert.deepEqual(adNetwork(docWith(''), at(q, '127.0.0.1')).client, 'ca-pub-1111111111111111');
});

test('banner size: a phone banner beside "Hide ads", a leaderboard on big screens', () => {
  assert.deepEqual(bannerSize(390, 844), { kind: 'phone', width: 320, height: 50 }, 'a full mobile banner on most phones');
  assert.deepEqual(bannerSize(375, 667), { kind: 'phone', width: 305, height: 50 });
  assert.deepEqual(bannerSize(320, 568), { kind: 'phone', width: 250, height: 50 });
  assert.equal(bannerSize(1280, 800).kind, 'leaderboard');
  assert.deepEqual(bannerSize(1280, 800), { kind: 'leaderboard', width: 728, height: 90 });
  assert.equal(bannerSize(844, 390).kind, 'phone', 'a phone on its side keeps the map tall');
  assert.equal(bannerSize(800, 1000).kind, 'phone', 'too narrow for 728 plus the button');
  assert.equal(bannerSize(820, 1180).width, 320, 'a tablet held upright gets the widest phone banner');
});

// Just enough of a DOM for createAds. `blockers` is what a page's ad blocker hides: class names.
function fakeNode(tag, blockers = new Set()) {
  const node = {
    tag,
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    listeners: {},
    isConnected: true,
    className: '',
    getClientRects: () => (blockers.has(node.className) ? [] : [{}]),
    getBoundingClientRect: () => (blockers.has(node.className) ? { width: 0, height: 0 } : { width: 320, height: 50 }),
    append(...kids) {
      node.children.push(...kids);
    },
    replaceChildren(...kids) {
      node.children = kids;
    },
    get firstChild() {
      return node.children[0] ?? null;
    },
    addEventListener(type, fn) {
      (node.listeners[type] ||= []).push(fn);
    },
    click() {
      for (const fn of node.listeners.click || []) fn();
    },
  };
  return node;
}

function page({ network = null, search = '', width = 390, height = 844, storage = memoryStorage() } = {}) {
  const blockers = new Set();
  const doc = { createElement: (tag) => fakeNode(tag, blockers), body: fakeNode('body'), head: fakeNode('head') };
  const timers = [];
  const observers = [];
  const win = {
    location: at(search),
    innerWidth: width,
    innerHeight: height,
    listeners: {},
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    ResizeObserver: class {
      constructor(fn) {
        this.fn = fn;
        this.watched = [];
        observers.push(this);
      }
      observe(el) {
        this.watched.push(el);
      }
      disconnect() {
        this.watched = [];
      }
    },
  };
  win.addEventListener = (type, fn) => (win.listeners[type] ||= []).push(fn);
  const loaded = [];
  const bar = fakeNode('aside');
  bar.hidden = true;
  const slot = fakeNode('div');
  const hide = fakeNode('button');
  const changes = [];
  const ads = createAds({ bar, slot, hide, storage, network, doc, win, load: (src, _doc, onError) => loaded.push({ src, onError }) });
  ads.onChange((on) => changes.push(on));
  // what happens when a blocker hides something: the observers hear of it
  const resized = () => observers.forEach((o) => o.watched.length && o.fn());
  return { ads, bar, slot, hide, doc, win, loaded, changes, storage, blockers, timers, observers, resized };
}

test("WNIT's own banner until an ad network is set up: no outside code loads", () => {
  const p = page();
  assert.equal(p.bar.hidden, true, 'nothing shows before start');
  p.ads.start();
  assert.equal(p.bar.hidden, false);
  assert.equal(p.doc.body.dataset.ad, 'phone', 'the stylesheet makes room for a phone banner');
  assert.equal(p.slot.firstChild.className, 'house-ad');
  assert.equal(p.loaded.length, 0);
  assert.equal(p.ads.privateUrl, false, 'nothing on the page can read the address');
  assert.deepEqual(p.changes, [true]);
});

test('"Hide ads" turns them off, remembers it, and gives the room back', () => {
  const p = page();
  p.ads.start();
  p.hide.click();
  assert.equal(p.bar.hidden, true);
  assert.equal(p.doc.body.dataset.ad, undefined);
  assert.equal(p.slot.children.length, 0);
  assert.equal(p.storage.getItem(ADS_KEY), 'off');
  assert.deepEqual(p.changes, [true, false]);
  p.ads.set('on');
  assert.equal(p.bar.hidden, false);
  assert.equal(p.storage.getItem(ADS_KEY), null);
});

test('with ads switched off, the ad network is never loaded', () => {
  const p = page({ network: { client: 'ca-pub-1234567890123456', slot: '1234567890' }, search: '?ads=off' });
  p.ads.start();
  assert.equal(p.bar.hidden, true);
  assert.equal(p.loaded.length, 0);
  assert.equal(p.ads.privateUrl, false);
});

test('an AdSense banner: the script loads once, and the address must keep the pin out', () => {
  globalThis.adsbygoogle = undefined;
  const p = page({ network: { client: 'ca-pub-1234567890123456', slot: '1234567890' }, width: 1280, height: 800 });
  assert.equal(p.ads.privateUrl, true, 'known before the script loads, so the app can clear the address first');
  p.ads.start();
  const ins = p.slot.firstChild;
  assert.equal(ins.className, 'adsbygoogle');
  assert.equal(ins.dataset.adClient, 'ca-pub-1234567890123456');
  assert.equal(ins.dataset.adSlot, '1234567890');
  assert.match(ins.style.cssText, /width:728px;height:90px/);
  assert.equal(p.doc.body.dataset.ad, 'leaderboard');
  assert.deepEqual(p.loaded.map((l) => l.src), ['https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1234567890123456']);
  p.ads.set('off');
  p.ads.set('on');
  assert.equal(p.loaded.length, 1, 'loaded once');
  p.ads.set('off');
  assert.equal(p.ads.privateUrl, true, 'its code is still on the page after hiding');
  delete globalThis.adsbygoogle;
});

test('turning the phone sideways swaps the banner only when the size changes', () => {
  const p = page({ width: 768, height: 1024 });
  p.ads.start();
  const first = p.slot.firstChild;
  p.win.innerWidth = 1024;
  p.win.innerHeight = 768;
  for (const fn of p.win.listeners.resize) fn();
  assert.equal(p.doc.body.dataset.ad, 'leaderboard');
  assert.notEqual(p.slot.firstChild, first);
  const second = p.slot.firstChild;
  p.win.innerWidth = 1100;
  for (const fn of p.win.listeners.resize) fn();
  assert.equal(p.slot.firstChild, second, 'same size: the banner stays');
});

test('showing: on screen, unless removed or hidden (by the element or a parent)', () => {
  const blockers = new Set();
  const el = fakeNode('a', blockers);
  el.className = 'house-ad';
  assert.equal(showing(el), true);
  blockers.add('house-ad');
  assert.equal(showing(el), false, 'display: none');
  assert.equal(showing({ ...fakeNode('a'), isConnected: false }), false, 'removed');
  assert.equal(showing(null), false);
  assert.equal(showing({ isConnected: true }), true, 'no layout to ask: assume it shows');
});

test('an ad blocker hiding the banner as it appears: the banner goes, the map gets the room', () => {
  const p = page();
  p.blockers.add('house-ad');
  p.ads.start();
  assert.equal(p.ads.blocked, true);
  assert.equal(p.bar.hidden, true);
  assert.equal(p.doc.body.dataset.ad, undefined, 'no room kept for it');
  assert.equal(p.slot.children.length, 0);
  assert.equal(p.ads.on, true, 'ads are still switched on: no "Show ads" links');
  assert.equal(p.changes.at(-1), true);
  assert.equal(p.storage.getItem(ADS_KEY), null, 'nothing remembered: another browser may show them');
});

test('an ad blocker hiding the banner a moment later: the banner goes then', () => {
  const p = page();
  p.ads.start();
  assert.equal(p.bar.hidden, false);
  assert.deepEqual(p.timers.map((t) => t.ms), [1000, 3000], 'looks again later');
  p.blockers.add('house-ad');
  p.resized(); // (it shrank to nothing)
  assert.equal(p.ads.blocked, true);
  assert.equal(p.bar.hidden, true);
  assert.equal(p.doc.body.dataset.ad, undefined);
  // it stays away: turning the phone, or switching ads off and on, doesn't bring an empty strip back
  p.win.innerWidth = 1280;
  p.win.innerHeight = 800;
  for (const fn of p.win.listeners.resize) fn();
  p.ads.set('off');
  p.ads.set('on');
  assert.equal(p.bar.hidden, true);
});

test('no ad blocker: the later looks find the banner and leave it', () => {
  const p = page();
  p.ads.start();
  for (const t of p.timers) t.fn();
  p.resized();
  assert.equal(p.ads.blocked, false);
  assert.equal(p.bar.hidden, false);
  assert.equal(p.doc.body.dataset.ad, 'phone');
});

test("an ad network's script that's blocked from loading: no ad will come, the banner goes", () => {
  globalThis.adsbygoogle = undefined;
  const p = page({ network: { client: 'ca-pub-1234567890123456', slot: '1234567890' } });
  p.ads.start();
  assert.equal(p.bar.hidden, false);
  p.loaded[0].onError();
  assert.equal(p.ads.blocked, true);
  assert.equal(p.bar.hidden, true);
  assert.equal(p.doc.body.dataset.ad, undefined);
  delete globalThis.adsbygoogle;
});
