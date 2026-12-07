import { describe, expect, it, vi } from "vitest";
import { registerServiceWorker } from "./register";

function fakeWindow(withWorkers: boolean) {
  const listeners: Record<string, () => void> = {};
  const register = vi.fn().mockResolvedValue({});
  const win = {
    addEventListener: (type: string, fn: () => void) => (listeners[type] = fn),
    navigator: withWorkers ? { serviceWorker: { register } as unknown as ServiceWorkerContainer } : {},
  };
  return { win: win as unknown as Parameters<typeof registerServiceWorker>[0], listeners, register };
}

describe("registerServiceWorker", () => {
  it("registers /sw.js for the whole site after load, in production", () => {
    const { win, listeners, register } = fakeWindow(true);
    expect(registerServiceWorker(win, true)).toBe(true);
    expect(register).not.toHaveBeenCalled();
    listeners.load!();
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
  });

  it("does nothing in development", () => {
    const { win, listeners } = fakeWindow(true);
    expect(registerServiceWorker(win, false)).toBe(false);
    expect(listeners.load).toBeUndefined();
  });

  it("does nothing where the browser has no service workers", () => {
    const { win } = fakeWindow(false);
    expect(registerServiceWorker(win, true)).toBe(false);
  });

  it("swallows a failed registration: the app works without the worker", async () => {
    const { win, listeners, register } = fakeWindow(true);
    register.mockRejectedValue(new Error("blocked"));
    registerServiceWorker(win, true);
    expect(() => listeners.load!()).not.toThrow();
    await Promise.resolve();
  });
});
