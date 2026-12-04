import { useCallback, useEffect, useId, useState } from "react";
import * as api from "../../api";
import type { ChatIdentityView, TeamsEndpointView } from "../../api/chat";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";

const PLATFORM: Record<"slack" | "teams", string> = { slack: "Slack", teams: "Teams" };

/**
 * Chat commands (D18, ADR 0013): link a Slack or Teams account to your GitHub account with a one-time code, so commands
 * there act as you; and the Teams outgoing webhooks you set up. These belong to you, not to this project.
 */
export function ChatCommands() {
  const [identities, setIdentities] = useState<ChatIdentityView[] | null>(null);
  const [endpoints, setEndpoints] = useState<TeamsEndpointView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [code, setCode] = useState<{ code: string; expiresInMinutes: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [unlinking, setUnlinking] = useState<ChatIdentityView | null>(null);
  const [removing, setRemoving] = useState<TeamsEndpointView | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [i, e] = await Promise.all([api.chatIdentities(), api.teamsEndpoints()]);
      setIdentities(i.identities);
      setEndpoints(e.endpoints);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (done: string, write: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await write();
      setMessage(done);
      await load();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pj-panel" aria-labelledby="pj-chat-commands">
      <h2 id="pj-chat-commands">Chat commands</h2>
      <p className="muted">
        Use open.project from Slack (<code>/openproject</code>) or Teams (<code>@open.project</code>). Commands act as your GitHub account, so link your chat account
        first: make a code here and send <code>link CODE</code> from that account. A code works once and for 10 minutes.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={message} />

      <div className="button-row">
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              setCode(await api.createChatLinkCode());
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Make a link code
        </button>
      </div>
      {code && (
        <p className="pj-link-code" role="status">
          Send <code>link {code.code}</code> from your Slack or Teams account within {code.expiresInMinutes} minutes.
        </p>
      )}

      <h3>Linked chat accounts</h3>
      {identities === null && !error && <p className="muted">Loading…</p>}
      {identities?.length === 0 && <p className="muted">No chat accounts are linked.</p>}
      {identities && identities.length > 0 && (
        <ul className="pj-channels">
          {identities.map((i) => (
            <li key={`${i.platform}|${i.externalUserId}`}>
              <span>
                {PLATFORM[i.platform]} <span className="muted small">{i.externalUserId}</span>
              </span>
              <button type="button" className="button" disabled={busy} aria-label={`Unlink ${PLATFORM[i.platform]} account ${i.externalUserId}`} onClick={() => setUnlinking(i)}>
                Unlink…
              </button>
            </li>
          ))}
        </ul>
      )}

      <TeamsEndpoints endpoints={endpoints} busy={busy} act={act} onRemove={setRemoving} />

      <ConfirmDialog
        open={unlinking !== null}
        title="Unlink this chat account?"
        description="Commands from it stop acting as your GitHub account, and the channels you pointed at projects from it are cleared."
        confirmLabel="Unlink"
        tone="danger"
        busy={busy}
        error={dialogError}
        onCancel={() => {
          setUnlinking(null);
          setDialogError(null);
        }}
        onConfirm={async () => {
          if (!unlinking) return;
          const ok = await act("Chat account unlinked", () => api.unlinkChatIdentity(unlinking.platform, unlinking.externalUserId));
          if (ok) setUnlinking(null);
          else setDialogError("The account could not be unlinked.");
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        title="Delete this Teams endpoint?"
        description={removing ? `Teams messages to "${removing.label}" stop working. Remove the outgoing webhook in Teams too.` : ""}
        confirmLabel="Delete endpoint"
        tone="danger"
        busy={busy}
        error={dialogError}
        onCancel={() => {
          setRemoving(null);
          setDialogError(null);
        }}
        onConfirm={async () => {
          if (!removing) return;
          const ok = await act("Teams endpoint deleted", () => api.deleteTeamsEndpoint(removing.id));
          if (ok) setRemoving(null);
          else setDialogError("The endpoint could not be deleted.");
        }}
      />
    </section>
  );
}

function TeamsEndpoints({
  endpoints,
  busy,
  act,
  onRemove,
}: {
  endpoints: TeamsEndpointView[] | null;
  busy: boolean;
  act: (done: string, write: () => Promise<unknown>) => Promise<boolean>;
  onRemove: (e: TeamsEndpointView) => void;
}) {
  const labelId = useId();
  const [label, setLabel] = useState("");
  return (
    <>
      <h3>Teams endpoints</h3>
      <p className="muted small">
        In Teams, open a team's Manage team, Apps, then Create an outgoing webhook. Name it open.project, paste the endpoint URL below as its callback URL, and paste the
        security token Teams then shows into the endpoint here.
      </p>
      {endpoints && endpoints.length > 0 && (
        <ul className="pj-channels">
          {endpoints.map((e) => (
            <TeamsEndpointRow key={e.id} endpoint={e} busy={busy} act={act} onRemove={() => onRemove(e)} />
          ))}
        </ul>
      )}
      <form
        className="inline-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!label.trim() || busy) return;
          if (await act("Teams endpoint created. Paste its URL into Teams.", () => api.createTeamsEndpoint(label.trim()))) setLabel("");
        }}
      >
        <label htmlFor={labelId} className="sr-only">
          Name for a new Teams endpoint
        </label>
        <input id={labelId} value={label} maxLength={80} placeholder="Team name, for your reference" disabled={busy} onChange={(e) => setLabel(e.target.value)} />
        <button type="submit" className="button" disabled={busy || !label.trim()}>
          Add Teams endpoint
        </button>
      </form>
    </>
  );
}

function TeamsEndpointRow({ endpoint, busy, act, onRemove }: { endpoint: TeamsEndpointView; busy: boolean; act: (done: string, write: () => Promise<unknown>) => Promise<boolean>; onRemove: () => void }) {
  const tokenId = useId();
  const [token, setToken] = useState("");
  return (
    <li className="pj-endpoint">
      <span>
        <b>{endpoint.label}</b> <span className="muted small">{endpoint.hasToken ? "ready" : "waiting for the token"}</span>
        <br />
        <code className="small">{endpoint.url}</code>
      </span>
      <span className="pj-field-row-actions">
        <form
          className="inline-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!token.trim() || busy) return;
            if (await act(`Token saved for ${endpoint.label}`, () => api.setTeamsEndpointToken(endpoint.id, token.trim()))) setToken("");
          }}
        >
          <label htmlFor={tokenId} className="sr-only">
            Security token for {endpoint.label}
          </label>
          <input id={tokenId} type="password" autoComplete="off" value={token} placeholder={endpoint.hasToken ? "Replace the token" : "Security token"} disabled={busy} onChange={(e) => setToken(e.target.value)} />
          <button type="submit" className="button" disabled={busy || !token.trim()}>
            Save token
          </button>
        </form>
        <button type="button" className="button danger" disabled={busy} aria-label={`Delete Teams endpoint ${endpoint.label}`} onClick={onRemove}>
          Delete…
        </button>
      </span>
    </li>
  );
}
