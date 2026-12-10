// Installable, offline app: registers the service worker (public/sw.js) and reports when a new version is ready.
// The new version takes over only when asked (applyUpdate), so it never swaps the code in the middle of a session.

let waiting = null;

/** onUpdate(): a new version is installed and waits. Production builds over HTTPS only (dev server: no worker). */
export async function registerServiceWorker(onUpdate) {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
  try {
    // The query keeps an older service worker (which stored this file) from answering with its stale copy.
    const { version } = await (await fetch(`precache.json?t=${Date.now()}`, { cache: 'no-store' })).json();
    const reg = await navigator.serviceWorker.register(`sw.js?v=${version}`, { scope: './' });
    reg.update().catch(() => {}); // also re-check the installed worker's own script
    const check = (w) => { if (w && navigator.serviceWorker.controller) { waiting = w; onUpdate?.(); } };
    check(reg.waiting);
    reg.addEventListener('updatefound', () => { const w = reg.installing; w?.addEventListener('statechange', () => { if (w.state === 'installed') check(w); }); });
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (waiting && !reloading) { reloading = true; location.reload(); } });
    return reg;
  } catch (e) {
    console.warn('service worker not registered', e);
    return null;
  }
}

/** Switch to the waiting version (the page reloads). */
export function applyUpdate() { waiting?.postMessage('skip-waiting'); }

/** Ask the browser not to evict the stored profiles and models when space runs low (Android may otherwise). */
export async function persistStorage() {
  try { return (await navigator.storage?.persisted?.()) || (await navigator.storage?.persist?.()) || false; } catch { return false; }
}
