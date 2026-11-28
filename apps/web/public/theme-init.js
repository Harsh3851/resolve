// Applies the persisted theme before Angular boots so the first paint uses the right colours.
// Loaded as a same-origin file because the production CSP forbids inline scripts.
// Keep in sync with ThemeService (key `rs.theme`, values light | dark | system).
/* global document, matchMedia */
(function () {
  var pref = null;
  try {
    pref = localStorage.getItem('rs.theme');
  } catch {
    // Storage blocked (private mode, policy): fall back to the OS preference.
  }
  var systemDark =
    typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  var theme = pref === 'dark' || (pref !== 'light' && systemDark) ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();
