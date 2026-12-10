// Applies the saved theme before first paint (loaded in <head>), and wires up
// the header toggle. Dark purple is the default; "light" is the only override.
(function () {
  "use strict";
  var KEY = 'tempyst-theme';
  var root = document.documentElement;

  function saved() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }

  function apply(theme) {
    if (theme === 'light') root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
  }

  apply(saved());

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    function sync() {
      var light = root.getAttribute('data-theme') === 'light';
      var label = light ? 'Switch to dark theme' : 'Switch to light theme';
      btn.setAttribute('aria-pressed', light ? 'true' : 'false');
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    sync();
    btn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      apply(next);
      try { localStorage.setItem(KEY, next); } catch (e) { /* not saved; still applies for this session */ }
      sync();
      document.dispatchEvent(new CustomEvent('tempyst-themechange'));
    });
  });
})();
