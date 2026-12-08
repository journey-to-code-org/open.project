import { shortDate } from "../../dates";
import type { Project } from "@open-project/core";
import { useCallback, useEffect, useId, useState } from "react";
import * as api from "../../api";
import type { ChatChannelView } from "../../api/chat";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";

const PLATFORM_NAME: Record<ChatChannelView["platform"], string> = { slack: "Slack", teams: "Microsoft Teams" };

/**
 * Slack and Teams incoming webhooks for this project: notices out to a channel. Commands in from a channel are set up
 * under Chat commands (D18). The server validates the URL, seals
 * it, and never returns it. Channel messages carry titles only for items in PUBLIC repositories, read as the
 * person who linked the channel (D31); private repositories produce nothing.
 */
export function ChatChannels({ project }: { project: Project }) {
  const platformId = useId();
  const urlId = useId();
  const [channels, setChannels] = useState<ChatChannelView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [platform, setPlatform] = useState<ChatChannelView["platform"]>("slack");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ChatChannelView | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setChannels((await api.listChatChannels(project.id)).channels);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="pj-panel" aria-labelledby="pj-chat">
      <h2 id="pj-chat">Chat channels</h2>
      <p className="muted">
        Post board changes to a Slack or Teams channel through an incoming webhook. Messages name items only from public repositories, so people in the channel never
        see private work.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={message} />
      {channels === null && !error && <p className="muted">Loading channels…</p>}
      {channels !== null && channels.length === 0 && <p className="muted">No channels yet.</p>}
      {channels !== null && channels.length > 0 && (
        <ul className="pj-channels">
          {channels.map((channel) => (
            <li key={channel.id}>
              <span>
                {PLATFORM_NAME[channel.platform]} channel, added {shortDate(channel.createdAt)}
              </span>
              <button type="button" className="button danger" onClick={() => setRemoving(channel)}>
                Remove…
              </button>
            </li>
          ))}
        </ul>
      )}

      <form
        className="pj-form"
        aria-label="Add a chat channel"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !url.trim()) return;
          setBusy(true);
          setFormError(null);
          try {
            await api.createChatChannel(project.id, { platform, webhookUrl: url.trim() });
            setUrl("");
            setMessage(`${PLATFORM_NAME[platform]} channel added`);
            await load();
          } catch (err) {
            setFormError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <h3>Add a channel</h3>
        <label htmlFor={platformId} className="field-label">
          Platform
        </label>
        <select id={platformId} value={platform} disabled={busy} onChange={(event) => setPlatform(event.target.value as ChatChannelView["platform"])}>
          <option value="slack">Slack</option>
          <option value="teams">Microsoft Teams</option>
        </select>
        <label htmlFor={urlId} className="field-label">
          Incoming webhook URL
        </label>
        <input
          id={urlId}
          type="url"
          inputMode="url"
          value={url}
          maxLength={2048}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          aria-describedby={formError ? `${urlId}-error` : undefined}
          onChange={(event) => setUrl(event.target.value)}
        />
        <p className="muted small">The URL is a secret. It is stored encrypted and never shown again. No test message is sent.</p>
        {formError && (
          <p id={`${urlId}-error`} className="error" role="alert">
            {formError}
          </p>
        )}
        <div>
          <button type="submit" className="button primary" disabled={busy || !url.trim()}>
            {busy ? "Adding…" : "Add channel"}
          </button>
        </div>
      </form>

      <ConfirmDialog
        open={removing !== null}
        title="Remove this channel?"
        description={removing ? `open.project stops posting to this ${PLATFORM_NAME[removing.platform]} channel and deletes its webhook URL.` : ""}
        confirmLabel="Remove channel"
        tone="danger"
        busy={removeBusy}
        error={removeError}
        onCancel={() => {
          setRemoving(null);
          setRemoveError(null);
        }}
        onConfirm={async () => {
          if (!removing) return;
          setRemoveBusy(true);
          setRemoveError(null);
          try {
            await api.deleteChatChannel(project.id, removing.id);
            setMessage("Channel removed");
            setRemoving(null);
            await load();
          } catch (err) {
            setRemoveError((err as Error).message);
          } finally {
            setRemoveBusy(false);
          }
        }}
      />
    </section>
  );
}
