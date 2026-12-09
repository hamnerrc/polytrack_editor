'use strict';
// ══════════════════════════════════════════════════
// INIT
// ══════════════════════════════════════════════════

(function init() {
  initTheme();
  initSegmented();
  initKML();
  initBuilder();
  initPixel();
  initModel();
  initTests();
  initEdit();
  initSiteStatus();
  switchMode('kml');

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(redrawCanvases, 100);
  });

  if (!('CompressionStream' in window)) {
    log('This browser does not support CompressionStream - track codes cannot be generated.', 'err');
  }
})();
