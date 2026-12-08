import { shortDate } from "../../dates";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../../api";
import type { TrackerAccountView, TrackerGithubKind, TrackerLinkView, TrackerProviderName } from "../../api/tracker";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";
import "./tracker.css";

const TRACKER_PROVIDERS: readonly TrackerProviderName[] = ["jira", "linear", "bridge"];
const PROVIDER_LABEL: Record<TrackerProviderName, string> = { jira: "Jira", linear: "Linear", bridge: "Other tool" };
const KIND_LABEL: Record<TrackerGithubKind, string> = { draft: "Draft", issue: "Issue", discussion: "Discussion" };

/** The tracker's name as people know it. */
export function providerLabel(provider: TrackerProviderName): string {
  return PROVIDER_LABEL[provider];
}

/** The GitHub item kind as the table shows it. */
export function kindLabel(kind: TrackerGithubKind): string {
  return KIND_LABEL[kind];
}

/** Status syncs from GitHub always, and from the tracker too when the route asked for it (route.syncStatus). */
export function syncNote(link: Pick<TrackerLinkView, "syncStatus">): string {
  return link.syncStatus ? "Status follows GitHub and the tracker" : "Status follows GitHub";
}

/** Draft items belong to the project, so they have no repository. */
export function repositoryLabel(link: Pick<TrackerLinkView, "repository">): string {
  return link.repository ?? "Project draft";
}

/**
 * The ticket's address, when it is a web address. Anything else is shown as plain text, so a stored value
 * can never become a script link.
 */
export function safeExternalUrl(url: string): string | null {
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

export interface TrackerAccountRow {
  provider: TrackerProviderName;
  configured: boolean;
  /** Epoch milliseconds, or null when this person has not linked the tracker. */
  linkedAt: number | null;
}

/** One row per tracker the server is set up for or this person has linked. A tracker that is neither is left out. */
export function trackerAccountRows(configured: readonly TrackerProviderName[], accounts: readonly TrackerAccountView[]): TrackerAccountRow[] {
  return TRACKER_PROVIDERS.flatMap((provider) => {
    const isConfigured = configured.includes(provider);
    const account = accounts.find((a) => a.provider === provider);
    if (!isConfigured && !account) return [];
    return [{ provider, configured: isConfigured, linkedAt: account?.linkedAt ?? null }];
  });
}

/** The plain status text for one tracker row. */
export function accountStatus(row: TrackerAccountRow): string {
  if (!row.configured) return "Not set up on this server.";
  if (row.linkedAt === null) return `Not linked yet. Create a ticket in ${PROVIDER_LABEL[row.provider]} and follow the link in its comment.`;
  return `Linked ${shortDate(row.linkedAt)}.`;
}

/** Linked tickets for this project (ADR 0012). Anyone who can read the project sees them; only the creator can remove one. */
export function TrackerLinks({ owner, number }: { owner: string; number: number }) {
  const [links, setLinks] = useState<TrackerLinkView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [removing, setRemoving] = useState<TrackerLinkView | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setLinks((await api.projectTrackerLinks(owner, number)).links);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [owner, number]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="pj-panel" aria-labelledby="pj-tracker-links">
      <h2 id="pj-tracker-links" ref={headingRef} tabIndex={-1}>
        Linked tickets
      </h2>
      <p className="muted">
        Status and a short note on close or reopen are synced. Other fields, titles after creation and deletions are not.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={message} />
      {links === null && !error && (
        <p className="muted" role="status">
          Loading linked tickets…
        </p>
      )}
      {links !== null && links.length === 0 && (
        <p className="muted">No tracker tickets are linked to this project yet. Tickets created from Jira or Linear show up here.</p>
      )}
      {links !== null && links.length > 0 && (
        <div className="tl-wrap">
          <table className="tl-table">
            <caption className="sr-only">Tickets linked to this project</caption>
            <thead>
              <tr>
                <th scope="col">Ticket</th>
                <th scope="col">Tracker</th>
                <th scope="col">GitHub</th>
                <th scope="col">Repository</th>
                <th scope="col">Sync</th>
                <th scope="col">Linked on</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {links.map((link) => {
                const href = safeExternalUrl(link.externalUrl);
                return (
                  <tr key={link.id}>
                    <th scope="row">
                      {href ? (
                        <a href={href} target="_blank" rel="noopener noreferrer">
                          {link.externalKey}
                          <span className="sr-only"> (opens in a new tab)</span>
                        </a>
                      ) : (
                        link.externalKey
                      )}
                    </th>
                    <td>{providerLabel(link.provider)}</td>
                    <td>{kindLabel(link.githubKind)}</td>
                    <td>{repositoryLabel(link)}</td>
                    <td>{syncNote(link)}</td>
                    <td>{shortDate(link.createdAt)}</td>
                    <td>
                      {link.canRemove && (
                        <button type="button" className="button" aria-label={`Remove link to ${link.externalKey}`} onClick={() => setRemoving(link)}>
                          Remove link
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={removing !== null}
        title="Remove this link?"
        description={
          removing ? `Remove the link to ${removing.externalKey}? The ticket and the GitHub item are not deleted, and status stops syncing.` : ""
        }
        confirmLabel="Remove link"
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
            await api.deleteTrackerLink(removing.id);
            setMessage(`Link to ${removing.externalKey} removed`);
            setRemoving(null);
            await load();
            // The removed row's button is gone once the list reloads, so focus moves to the heading rather than the body.
            headingRef.current?.focus();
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

interface AccountsView {
  configured: TrackerProviderName[];
  accounts: TrackerAccountView[];
}

/**
 * The signed-in person's tracker accounts. A tracker is linked from a ticket's comment (see ConfirmTrackerLink);
 * unlinking here stops tickets they create from reaching GitHub until they link again.
 */
export function TrackerAccounts() {
  const [view, setView] = useState<AccountsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState<TrackerProviderName | null>(null);
  const [busy, setBusy] = useState(false);
  const [unlinkError, setUnlinkError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api.trackerAccounts());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = view ? trackerAccountRows(view.configured, view.accounts) : null;
  // Neither set up nor linked: there is nothing to say, so the section stays out of the page.
  if (rows !== null && rows.length === 0 && !error) return null;

  const unlinkName = unlinking ? PROVIDER_LABEL[unlinking] : "";

  return (
    <section className="pj-panel" aria-labelledby="pj-tracker-accounts">
      <h2 id="pj-tracker-accounts">Tracker accounts</h2>
      <p className="muted">Tickets you create in Jira or Linear are created on GitHub as you, once that tracker account is linked.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={message} />
      {rows === null && !error && (
        <p className="muted" role="status">
          Loading tracker accounts…
        </p>
      )}
      {rows !== null && rows.length > 0 && (
        <ul className="tl-accounts">
          {rows.map((row) => {
            const name = PROVIDER_LABEL[row.provider];
            return (
              <li key={row.provider} className="tl-account">
                <span>
                  <b>{name}</b>: {accountStatus(row)}
                </span>
                {row.linkedAt !== null && (
                  <button type="button" className="button" onClick={() => setUnlinking(row.provider)}>
                    Unlink {name}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={unlinking !== null}
        title={unlinking ? `Unlink ${unlinkName}?` : "Unlink account?"}
        description={
          unlinking
            ? `open.project forgets your ${unlinkName} account. Tickets you create in ${unlinkName} are not created on GitHub, ` +
              `and your ${unlinkName} status changes stop syncing, until you link again.`
            : ""
        }
        confirmLabel={`Unlink ${unlinkName}`}
        busy={busy}
        error={unlinkError}
        onCancel={() => {
          setUnlinking(null);
          setUnlinkError(null);
        }}
        onConfirm={async () => {
          if (!unlinking) return;
          const provider = unlinking;
          setBusy(true);
          setUnlinkError(null);
          try {
            await api.unlinkTracker(provider);
            setMessage(`${PROVIDER_LABEL[provider]} account unlinked`);
            setUnlinking(null);
            await load();
          } catch (err) {
            setUnlinkError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
    </section>
  );
}
