'use strict';
// ══════════════════════════════════════════════════
// INIT
// ══════════════════════════════════════════════════

(function init() {
  initTheme();
  initKML();
  initBuilder();
  initPixel();
  switchMode('kml');

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { redrawKML(); redrawBuild(); }, 100);
  });

  if (!('CompressionStream' in window)) {
    log('This browser does not support CompressionStream - track codes cannot be generated.', 'err');
  }
})();
