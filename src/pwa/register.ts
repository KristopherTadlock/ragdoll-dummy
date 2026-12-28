/**
 * Service-worker registration with an update prompt: when a new deploy's
 * worker is installed and waiting, the UI offers a reload; accepting
 * posts SKIP_WAITING and reloads once the new worker takes control.
 */

export function registerServiceWorker(onUpdateReady: () => void): void {
  if (!('serviceWorker' in navigator)) return;
  // Dev server has no generated sw.js; only register in production builds.
  if (!import.meta.env.PROD) return;

  // Only reload for an update takeover, not the first install's claim.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  // Register immediately: this is called after awaiting WASM init, by
  // which time the window load event may already have fired.
  navigator.serviceWorker
    .register('./sw.js', { scope: './' })
    .then((registration) => {
        if (registration.waiting && navigator.serviceWorker.controller) {
          onUpdateReady();
        }
        registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              onUpdateReady();
            }
          });
        });
        // Check for a new deploy periodically while the page stays open.
        window.setInterval(() => void registration.update(), 60 * 60 * 1000);
      })
    .catch((error: unknown) => {
      console.warn('Service worker registration failed:', error);
    });
}

export async function applyServiceWorkerUpdate(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration('./');
  registration?.waiting?.postMessage('SKIP_WAITING');
}
