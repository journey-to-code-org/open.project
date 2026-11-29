// Worker task registry (DESIGN.md 4.2, 2.9 and 10.5). Packages export register functions that call
// registerTask or registerMappingChecker; apps/server/src/worker.ts runs what is registered.

export interface WorkerTask {
  name: string;
  everyMs: number | "continuous";
  /**
   * One run. A continuous task may resolve true to say more work is waiting: the scheduler then runs it
   * again at once instead of sleeping idleMs.
   */
  run(now: number): Promise<void | boolean>;
  /**
   * Interval tasks only: how long after boot the first run happens. Without it the first run comes one
   * full everyMs after boot, which a process restarted more often than that never reaches.
   */
  firstRunDelayMs?(now: number): number | Promise<number>;
}

/** Reconcile calls each registered mapping checker every 6 hours (DESIGN.md 2.4). */
export interface MappingChecker {
  kind: "discord" | "chat";
  check(now: number): Promise<void>;
}

const tasks = new Map<string, WorkerTask>();
const checkers: MappingChecker[] = [];

/** Registers a task once per name. A duplicate name throws, so a double registration fails at boot. */
export function registerTask(t: WorkerTask): void {
  if (!t.name) throw new Error("worker task needs a name");
  if (t.everyMs !== "continuous" && !(Number.isFinite(t.everyMs) && t.everyMs > 0)) {
    throw new Error(`worker task ${t.name}: everyMs must be "continuous" or a positive number`);
  }
  if (tasks.has(t.name)) throw new Error(`worker task already registered: ${t.name}`);
  tasks.set(t.name, t);
}

/** The registered tasks, in registration order. */
export function registeredTasks(): WorkerTask[] {
  return [...tasks.values()];
}

/** Registers a mapping checker that the reconcile task calls. One per kind and instance. */
export function registerMappingChecker(c: MappingChecker): void {
  if (checkers.includes(c)) throw new Error(`mapping checker already registered: ${c.kind}`);
  checkers.push(c);
}

/** The registered mapping checkers, in registration order. */
export function registeredMappingCheckers(): MappingChecker[] {
  return [...checkers];
}

/** Test helper: clears every registration. Not called by the server. */
export function resetWorkerRegistry(): void {
  tasks.clear();
  checkers.length = 0;
}
