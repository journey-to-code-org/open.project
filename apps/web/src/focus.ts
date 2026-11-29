// Route-change focus (WP-WEB-SHELL). The shell focuses the page heading after a route change, but most pages
// first render a loading heading and then replace it, so the focused element is removed and focus falls to
// <body>. keepHeadingFocus focuses the heading and, while the page settles, moves focus to the new heading
// whenever the focused one is removed. It stops as soon as the person moves focus themselves.

/** The parts of an element this module uses, so it can be tested without a DOM. */
export interface Focusable {
  focus(options?: { preventScroll?: boolean }): void;
  tabIndex: number;
  readonly isConnected: boolean;
}

export interface HeadingRoot extends Focusable {
  querySelector(selector: "h1"): Focusable | null;
}

export interface FocusEnv {
  document: { readonly activeElement: unknown; readonly body: unknown };
  observe(root: HeadingRoot, onChange: () => void): { disconnect(): void };
  /** Calls `run` when the person presses a pointer anywhere; returns the unsubscribe. */
  onPointer(run: () => void): () => void;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** How long a page may take to replace its loading heading before the shell stops watching. */
export const SETTLE_MS = 15000;

function browserEnv(): FocusEnv {
  return {
    document,
    observe(root, onChange) {
      const observer = new MutationObserver(onChange);
      observer.observe(root as unknown as Node, { childList: true, subtree: true });
      return observer;
    },
    onPointer(run) {
      document.addEventListener("pointerdown", run, true);
      return () => document.removeEventListener("pointerdown", run, true);
    },
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function focusTarget(root: HeadingRoot): Focusable {
  const heading = root.querySelector("h1");
  if (!heading) return root;
  heading.tabIndex = -1;
  return heading;
}

/**
 * Focuses the first h1 in `root` (or `root` itself), then keeps focus on the page heading while the page
 * swaps its loading heading for the loaded one. Returns a function that stops watching.
 */
export function keepHeadingFocus(root: HeadingRoot, env: FocusEnv = browserEnv()): () => void {
  let placed = focusTarget(root);
  placed.focus();
  let stopped = false;

  const onChange = () => {
    if (stopped) return;
    const active = env.document.activeElement;
    const waitingForHeading = placed === root && root.querySelector("h1") !== null;
    if (active === placed && placed.isConnected && !waitingForHeading) return;
    // Focus is somewhere the shell did not put it, and not lost: the person moved it, so leave it there.
    if (active !== null && active !== env.document.body && active !== placed) {
      stop();
      return;
    }
    placed = focusTarget(root);
    placed.focus({ preventScroll: true });
  };

  const observer = env.observe(root, onChange);
  const timer = env.setTimeout(() => stop(), SETTLE_MS);
  const unlisten = env.onPointer(() => stop());

  function stop() {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    env.clearTimeout(timer);
    unlisten();
  }
  return stop;
}
