// Commit rules for a select that writes to GitHub (the board's Move to, the item Status, single-select and
// iteration fields). On Windows and Linux a closed select fires change on every arrow key, so writing on each
// change sends one write per option passed and lets the writes race. Instead a keyboard step is staged and
// sent after a pause (or on Enter or blur), only the final choice is sent, and one write runs at a time.

export interface Timers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** How long the person may pause between arrow presses before the staged choice is written. */
export const COMMIT_DELAY_MS = 800;

export interface ChoiceCommitterOptions {
  /** The value GitHub has now. A staged value equal to it is not sent. */
  current: () => string;
  /** The write. It should settle (resolve or reject) once the page has re-read. */
  commit: (value: string) => Promise<unknown>;
  /** Called when nothing is staged or in flight any more, so the select can show `current` again. */
  onIdle?: () => void;
  delayMs?: number;
  timers?: Timers;
}

const defaultTimers: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class ChoiceCommitter {
  private staged: string | null = null;
  private timer: unknown = null;
  private inFlight = false;
  private disposed = false;
  private readonly delayMs: number;
  private readonly timers: Timers;

  constructor(private readonly options: ChoiceCommitterOptions) {
    this.delayMs = options.delayMs ?? COMMIT_DELAY_MS;
    this.timers = options.timers ?? defaultTimers;
  }

  /** A keyboard step through the options: wait until the person stops, then send the last one. */
  stage(value: string): void {
    if (this.disposed) return;
    this.staged = value;
    this.clearTimer();
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.send();
    }, this.delayMs);
  }

  /** An explicit pick (a pointer choice from the open list, Enter): send now, or right after the write in flight. */
  commit(value: string): void {
    if (this.disposed) return;
    this.staged = value;
    this.flush();
  }

  /** Sends the staged choice now (Enter, blur). */
  flush(): void {
    if (this.disposed) return;
    this.clearTimer();
    this.send();
  }

  /** Drops anything staged; a write already sent still finishes. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.staged = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private send(): void {
    // One write at a time; whatever is staged meanwhile goes when it settles.
    if (this.inFlight) return;
    const value = this.staged;
    this.staged = null;
    if (value === null || value === this.options.current()) {
      if (this.timer === null) this.options.onIdle?.();
      return;
    }
    this.inFlight = true;
    const settled = () => {
      this.inFlight = false;
      if (this.disposed) return;
      if (this.timer !== null) return; // still stepping; the timer sends
      if (this.staged !== null) this.send();
      else this.options.onIdle?.();
    };
    this.options.commit(value).then(settled, settled);
  }
}
