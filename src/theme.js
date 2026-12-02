// Light or dark. The page follows your system setting until you press the
// button in the top bar. Pressing it again when that matches your system goes
// back to following the system, so an old choice never gets stuck.
//
// The choice lives in localStorage ("wnit.theme") and in <html data-theme>,
// which style.css reads (index.html sets it before the page draws, so there's
// no flash of the wrong theme on reload).

const KEY = 'wnit.theme';

/** What the page actually shows: "light" or "dark". */
export function themeOf(choice, systemDark) {
  if (choice === 'light' || choice === 'dark') return choice;
  return systemDark ? 'dark' : 'light';
}

/** The choice after one press of the button. */
export function toggledChoice(choice, systemDark) {
  const next = themeOf(choice, systemDark) === 'dark' ? 'light' : 'dark';
  return next === themeOf('system', systemDark) ? 'system' : next;
}

export function savedChoice(storage) {
  try {
    const value = storage?.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system'; // storage blocked
  }
}

export function saveChoice(choice, storage) {
  try {
    if (choice === 'system') storage?.removeItem(KEY);
    else storage?.setItem(KEY, choice);
  } catch {
    /* storage blocked: it just won't be remembered */
  }
}
