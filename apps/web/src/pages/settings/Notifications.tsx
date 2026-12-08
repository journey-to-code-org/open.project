import { shortDate } from "../../dates";
import { useCallback, useEffect, useId, useState } from "react";
import * as api from "../../api";
import type { PushPreferencesView, PushSettings } from "../../api/push";
import { LiveRegion } from "../../components/LiveRegion";
import { browserPushEnv, currentSubscription, pushSupport, rememberDevice, rememberedDevice, subscribe, type PushEnv } from "../../pwa/push-client";

const KINDS: { key: keyof PushPreferencesView; label: string; hint: string }[] = [
  { key: "reviewRequested", label: "Review requests", hint: "Someone asks you to review a pull request." },
  { key: "assigned", label: "Assignments", hint: "You're assigned an issue or a pull request." },
  { key: "mentioned", label: "Mentions", hint: "Someone @mentions you in a discussion comment or a review comment." },
];

const SUPPORT_TEXT: Record<Exclude<ReturnType<typeof pushSupport>, "ready">, string> = {
  unsupported: "This browser can't get push notifications. Chrome, Edge, Firefox and Safari can.",
  "needs-install": "On iPhone and iPad, add open.project to your Home Screen first (Share, then Add to Home Screen), and open it from there.",
  blocked: "Notifications are blocked for this site. Allow them in the browser's site settings, then come back.",
  "no-worker": "Notifications work in the installed or deployed app. Reload once if you just opened it.",
};

/**
 * The signed-in person's push notifications (ADR 0015): turn them on for this browser, choose which kinds, see and
 * remove devices, and send a test. A private repository's titles never appear in a notification, only its name and
 * number.
 */
export function Notifications({ env = browserPushEnv() }: { env?: PushEnv }) {
  const headingId = useId();
  const [settings, setSettings] = useState<PushSettings | null>(null);
  const [thisDevice, setThisDevice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const support = pushSupport(env);

  const load = useCallback(async () => {
    try {
      const next = await api.pushSettings();
      setSettings(next);
      const remembered = rememberedDevice();
      const subscribed = support === "ready" ? await currentSubscription(env) : null;
      setThisDevice(subscribed && remembered && next.devices.some((d) => d.id === remembered) ? remembered : null);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [env, support]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(label: string, work: () => Promise<string | void>) {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const message = await work();
      setStatus(message || label);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const turnOn = () =>
    run("Notifications are on for this browser.", async () => {
      if (!settings?.publicKey) throw new Error("Push notifications are not set up on this server.");
      const sub = await subscribe(env, settings.publicKey);
      if ("refused" in sub) throw new Error(sub.refused);
      const device = await api.addPushDevice(sub);
      rememberDevice(device.id);
    });

  const turnOff = () =>
    run("Notifications are off for this browser.", async () => {
      const sub = await currentSubscription(env);
      await sub?.unsubscribe();
      if (thisDevice) await api.removePushDevice(thisDevice);
      rememberDevice(null);
    });

  return (
    <section className="pj-panel" id="settings-notifications" aria-labelledby={headingId}>
      <h2 id={headingId}>Notifications</h2>
      <p className="muted">
        Get a notification on this device when you're asked to review, assigned, or mentioned. For a private repository it shows the repository and number,
        never the title. Nothing from GitHub is kept on the device.
      </p>
      {error && <p className="error">{error}</p>}
      <LiveRegion message={error} tone="alert" />
      <LiveRegion message={status} />
      {!settings && !error && <p className="muted">Loading…</p>}
      {settings && !settings.available && <p className="banner warn">Push notifications aren't set up on this server yet. An administrator adds the VAPID keys (docs/push-notifications.md).</p>}
      {settings?.available && (
        <>
          <div className="settings-row">
            <div>
              <h3>This browser</h3>
              <p className="muted small">{support === "ready" ? (thisDevice ? "Notifications are on here." : "Notifications are off here.") : SUPPORT_TEXT[support]}</p>
            </div>
            {support === "ready" &&
              (thisDevice ? (
                <button type="button" className="button" disabled={busy} onClick={() => void turnOff()}>
                  Turn off here
                </button>
              ) : (
                <button type="button" className="button primary" disabled={busy} onClick={() => void turnOn()}>
                  Turn on notifications
                </button>
              ))}
          </div>

          <fieldset className="pj-options">
            <legend>Notify me about</legend>
            {KINDS.map((k) => (
              <label key={k.key} className="pj-check settings-kind">
                <input
                  type="checkbox"
                  checked={settings.preferences[k.key]}
                  disabled={busy}
                  onChange={(event) => {
                    const next = { ...settings.preferences, [k.key]: event.target.checked };
                    void run(`${k.label} ${event.target.checked ? "on" : "off"}.`, () => api.setPushPreferences(next));
                  }}
                />
                <span>
                  {k.label} <span className="muted small">{k.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>

          <h3>Your devices</h3>
          {settings.devices.length === 0 ? (
            <p className="muted">No devices yet.</p>
          ) : (
            <ul className="settings-devices">
              {settings.devices.map((d) => (
                <li key={d.id}>
                  <span>
                    {d.label}
                    {d.id === thisDevice && <span className="pill">This browser</span>}
                    <span className="muted small"> · added {shortDate(d.createdAt)}</span>
                  </span>
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() =>
                      void run(`${d.label} removed.`, async () => {
                        await api.removePushDevice(d.id);
                        if (d.id === thisDevice) rememberDevice(null);
                      })
                    }
                  >
                    Remove <span className="sr-only">{d.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {settings.devices.length > 0 && (
            <p>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void run("", async () => {
                    const r = await api.sendTestPush();
                    return r.sent === 1 ? "Test sent to 1 device." : `Test sent to ${r.sent} devices.`;
                  })
                }
              >
                Send a test notification
              </button>
            </p>
          )}
        </>
      )}
    </section>
  );
}
