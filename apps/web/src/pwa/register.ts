/**
 * Registers the service worker (public/sw.js) once the page has loaded, in production builds only: in development
 * Vite serves changing modules, and a worker would get in the way. A browser without service workers, or a failed
 * registration, leaves the app working as a plain web page; the app never depends on the worker.
 */
export function registerServiceWorker(
  win: Pick<Window, "addEventListener"> & { navigator: Partial<Pick<Navigator, "serviceWorker">> } = window,
  production: boolean = import.meta.env.PROD,
): boolean {
  const workers = win.navigator.serviceWorker;
  if (!production || !workers) return false;
  win.addEventListener("load", () => {
    workers.register("/sw.js", { scope: "/" }).catch(() => undefined);
  });
  return true;
}
