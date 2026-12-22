'use strict';
// ══════════════════════════════════════════════════
// "NEXT SITE UPDATE" INDICATOR (top right)
// ══════════════════════════════════════════════════
// status.json lives on its own branch (site-status), so its updates don't fill main's history or redeploy
// the site. It is re-published about every 10 minutes while work on the site is going on:
// { updated, eta, message, state: "working" | "idle" } (times in ISO 8601).
// The page re-reads it every minute (bypassing caches), so the estimate stays current for anyone
// who keeps the page open, and counts down in between.

const SITE_STATUS_URLS = [
  'https://raw.githubusercontent.com/hamnerrc/polytrack_editor/site-status/status.json',
  'status.json',   // the copy next to index.html, if GitHub can't be reached
];
let siteStatus = null;

function minutesText(min) {
  if (min < 1) return 'any minute now';
  if (min < 60) return `~${Math.round(min)} min`;
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return `~${h} h${m ? ` ${m} min` : ''}`;
}

function renderSiteStatus() {
  const box = $('upd');
  if (!siteStatus) { box.hidden = true; return; }
  const now = Date.now(), updated = Date.parse(siteStatus.updated), eta = Date.parse(siteStatus.eta);
  const idle = siteStatus.state === 'idle' || !isFinite(eta);
  const left = (eta - now) / 60000, ago = (now - updated) / 60000;
  box.hidden = false;
  box.classList.toggle('soon', !idle && left < 10);
  $('updShort').textContent = idle ? 'Up to date' : left < 1 ? 'Update soon' : `Update in ${minutesText(left).replace('~', '')}`;
  $('updEta').textContent = idle ? 'No update planned' : left < 1 ? 'Any minute now' : `In about ${minutesText(left).replace('~', '')}`;
  $('updMsg').textContent = siteStatus.message || '';
  const fmt = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  $('updFoot').textContent = isFinite(updated)
    ? `Estimate from ${fmt(updated)}${ago > 25 && !idle ? ' - may be out of date' : ''}. Refreshed every 10 minutes; reload the page after an update to get it.`
    : '';
}

async function fetchSiteStatus() {
  for (const url of SITE_STATUS_URLS) {
    try {
      const r = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) { siteStatus = await r.json(); break; }
    } catch (e) { /* offline or opened from disk: try the next one, else keep the last one */ }
  }
  renderSiteStatus();
}

function initSiteStatus() {
  const btn = $('updBtn'), pop = $('updPop');
  const show = on => { pop.hidden = !on; btn.setAttribute('aria-expanded', on); };
  btn.addEventListener('click', e => { e.stopPropagation(); show(pop.hidden); });
  document.addEventListener('click', e => { if (!pop.hidden && !pop.contains(e.target)) show(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') show(false); });
  fetchSiteStatus();
  setInterval(fetchSiteStatus, 60000);   // new estimates show up without reloading
  setInterval(renderSiteStatus, 15000);  // countdown in between
}
