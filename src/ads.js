// Banner ads, with a free off switch that needs no account.
//
// The banner runs along the bottom of the screen, and the map shrinks to make room, so an
// ad never covers it. Until an ad network is set up, the banner is WNIT's own (support
// OpenStreetMap). To show Google AdSense ads, put the publisher id and the ad unit id in
// index.html (README.md, "Ads"):
//   <meta name="wnit-ads" content="ca-pub-1234567890123456/1234567890">
//
// Off: "Hide ads" next to the banner, the switch in the "?" panel, or a link with
// ?ads=off (?ads=on turns them back on). The choice stays on the device (localStorage).
// When ads are off, no ad network code is loaded at all.
//
// An ad blocker hides the banner's contents (its filter lists hide anything named like an ad,
// WNIT's own banner included) or stops the ad network's code from loading. Then the banner
// steps aside for the rest of the visit, and the map gets the whole screen, rather than an
// empty strip with just "Hide ads" in it.
//
// An ad network's code runs on the page and can read its address, which is where WNIT
// keeps the pin (#30.30600,-97.72900). So while one is loaded, the app leaves the
// location out of the address bar (privateUrl) and builds share links itself.

export const ADS_KEY = 'wnit.ads';
const ADSENSE = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js';
const HOUSE_AD = { href: 'https://supporting.openstreetmap.org/', lead: 'These maps are made by volunteers.', cta: 'Support OpenStreetMap' };

/** 'on' or 'off': a ?ads= in the link wins (and is remembered), then the saved choice. On by default. */
export function adsChoice(storage, loc = globalThis.location) {
  const asked = new URLSearchParams(loc?.search || '').get('ads');
  if (asked === 'on' || asked === 'off') {
    saveAdsChoice(storage, asked);
    return asked;
  }
  try {
    return storage?.getItem(ADS_KEY) === 'off' ? 'off' : 'on';
  } catch {
    return 'on';
  }
}

export function saveAdsChoice(storage, choice) {
  try {
    if (choice === 'off') storage?.setItem(ADS_KEY, 'off');
    else storage?.removeItem(ADS_KEY);
  } catch {
    /* storage blocked: the choice lasts until the page closes */
  }
}

/**
 * The ad network from <meta name="wnit-ads">: {client, slot} (AdSense publisher and ad
 * unit), or null for WNIT's own banner. On localhost, ?adClient= overrides it (tests).
 */
export function adNetwork(doc = globalThis.document, loc = globalThis.location) {
  const local = /^(localhost|127\.0\.0\.1)$/.test(loc?.hostname || '');
  const override = local ? new URLSearchParams(loc.search).get('adClient') : null;
  const raw = (override || doc?.querySelector('meta[name="wnit-ads"]')?.getAttribute('content') || '').trim();
  const m = raw.match(/^(ca-pub-\d{10,20})\/(\d{5,20})$/);
  return m ? { client: m[1], slot: m[2] } : null;
}

/**
 * The banner for a window: a 728×90 leaderboard on a big screen, else a phone banner (50 px
 * tall) with room for "Hide ads" beside it. A phone on its side (wide but short) keeps the
 * small one, so the map keeps its height.
 */
export function bannerSize(width, height = Infinity) {
  if (width >= 840 && height >= 600) return { kind: 'leaderboard', width: 728, height: 90 };
  // 70 px for the button and the gaps (style.css): a full 320×50 from 390 px wide (most phones);
  // narrower ones get a narrower slot, which AdSense fills with ads that fit.
  return { kind: 'phone', width: Math.max(234, Math.min(320, width - 70)), height: 50 };
}

function loadScript(src, doc, onError) {
  const s = doc.createElement('script');
  s.async = true;
  s.src = src;
  s.crossOrigin = 'anonymous';
  s.onerror = onError;
  doc.head.append(s);
}

/** Is an element on screen? Not when it was removed, or it (or a parent) is hidden: what ad blockers do. */
export function showing(el) {
  if (!el?.isConnected) return false;
  if (typeof el.getClientRects !== 'function') return true; // (no layout to ask)
  const box = el.getBoundingClientRect();
  return el.getClientRects().length > 0 && box.width > 0 && box.height > 0;
}

/** When to look again whether the banner still shows: blockers hide new elements a moment after they appear. */
const RECHECK_MS = [1000, 3000];

/**
 * The banner. `bar` holds `slot` (the ad) and `hide` (the button); `ads.start()` shows it
 * if ads are on. While it shows, <body data-ad="phone|leaderboard"> tells the stylesheet
 * how much room to make. `onChange(on)` hears every switch (the page resizes the map then),
 * and when an ad blocker turns out to be hiding it (`ads.blocked`).
 */
export function createAds({
  bar,
  slot,
  hide,
  storage,
  network = null,
  doc = globalThis.document,
  win = globalThis,
  load = loadScript,
}) {
  let choice = adsChoice(storage, win.location);
  let started = false;
  let networkLoaded = false;
  let shown = null; // the banner size on screen
  let blocked = false; // an ad blocker hid the banner: it stays away for this visit
  let watcher = null;
  const listeners = new Set();

  /** The slot's contents should be on screen now: if a blocker hid them, put the banner away. */
  function check() {
    if (blocked || !shown || bar.hidden) return;
    if (showing(slot.firstChild)) return;
    blocked = true;
    watcher?.disconnect();
    render();
  }

  /** Look now, whenever the contents change size (hidden: none), and a little later. */
  function watch(el) {
    watcher?.disconnect();
    watcher = win.ResizeObserver ? new win.ResizeObserver(check) : null;
    watcher?.observe(el);
    for (const ms of RECHECK_MS) win.setTimeout?.(check, ms);
    check();
  }

  function houseAd() {
    const a = doc.createElement('a');
    a.className = 'house-ad';
    a.href = HOUSE_AD.href;
    a.target = '_blank';
    a.rel = 'noopener';
    const lead = doc.createElement('span');
    lead.textContent = HOUSE_AD.lead;
    const cta = doc.createElement('strong');
    cta.textContent = `${HOUSE_AD.cta} →`;
    a.append(lead, ' ', cta);
    return a;
  }

  function fill(size) {
    shown = size.kind;
    bar.dataset.size = size.kind;
    if (!network) {
      slot.replaceChildren(houseAd());
      return;
    }
    const ins = doc.createElement('ins');
    ins.className = 'adsbygoogle';
    ins.style.cssText = `display:inline-block;width:${size.width}px;height:${size.height}px`;
    ins.dataset.adClient = network.client;
    ins.dataset.adSlot = network.slot;
    slot.replaceChildren(ins);
    if (!networkLoaded) {
      networkLoaded = true;
      // (blocked from loading: there will be no ad)
      load(`${ADSENSE}?client=${network.client}`, doc, () => {
        blocked = true;
        render();
      });
    }
    (win.adsbygoogle = win.adsbygoogle || []).push({});
  }

  function render() {
    const on = started && choice === 'on';
    const showBar = on && !blocked;
    const size = bannerSize(win.innerWidth, win.innerHeight);
    bar.hidden = !showBar;
    const fresh = showBar && shown !== size.kind;
    if (fresh) fill(size);
    if (!showBar) {
      watcher?.disconnect();
      slot.replaceChildren();
      shown = null;
    }
    if (showBar) doc.body.dataset.ad = shown;
    else delete doc.body.dataset.ad;
    for (const fn of listeners) fn(on);
    if (fresh) watch(slot.firstChild);
  }

  hide.addEventListener('click', () => api.set('off'));
  // Turned sideways or resized past the leaderboard's size: swap the banner (and only then).
  win.addEventListener?.('resize', () => {
    if (started && choice === 'on' && !blocked && bannerSize(win.innerWidth, win.innerHeight).kind !== shown) render();
  });

  const api = {
    get on() {
      return choice === 'on';
    },
    /** An ad blocker is hiding the banner (so it's put away, though ads are switched on). */
    get blocked() {
      return blocked;
    },
    /** An ad network's code is (or is about to be) on the page: keep the location out of its address. */
    get privateUrl() {
      return networkLoaded || (!!network && choice === 'on');
    },
    start() {
      started = true;
      render();
    },
    set(next) {
      choice = next === 'off' ? 'off' : 'on';
      saveAdsChoice(storage, choice);
      render();
    },
    onChange(fn) {
      listeners.add(fn);
    },
  };
  return api;
}
