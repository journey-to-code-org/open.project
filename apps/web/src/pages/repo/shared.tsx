// Pieces shared by the repository pages (WP-WEB-REPO).
import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { ApiError } from "../../api/client";
import type { RepoWithPolicy } from "../../api/repos";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { publicWriteDecision } from "./view-model";

export interface RepoProps {
  owner: string;
  repo: string;
  info: RepoWithPolicy;
}

/** Text for an error from the API. A visibility refusal gets a plain explanation (section 5.0). */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.body.gate === "visibility") return "This repository is public, so the change needs your confirmation. Try again and confirm.";
    if (err.status === 409 && /assignees changed/i.test(err.message)) return "The assignees changed on GitHub since this page loaded. Reload and try again.";
    return err.message || `Request failed (${err.status})`;
  }
  return err instanceof Error ? err.message : "Something went wrong";
}

/** Formats a GitHub DateTime as a short local date. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * A confirmation step for one-click writes (close, reopen) on a public repository (rule 6). On a private
 * or internal repository the write runs directly. On a public one a ConfirmDialog shows VisibilityWarning
 * and the write runs with visibilityConfirm "PUBLIC" when the person confirms.
 * Errors from a direct write are thrown to the caller; errors inside the dialog are shown in it.
 */
export function usePublicConfirm(info: Pick<RepoWithPolicy, "visibility" | "nameWithOwner">) {
  const [pending, setPending] = useState<{ action: string; run: (confirm: "PUBLIC" | undefined) => Promise<void>; done?: () => void } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decision = publicWriteDecision(info.visibility);

  async function write(action: string, run: (confirm: "PUBLIC" | undefined) => Promise<void>, done?: () => void): Promise<void> {
    if (!decision.needsConfirmStep) {
      await run(undefined);
      done?.();
      return;
    }
    setError(null);
    setPending({ action, run, ...(done ? { done } : {}) });
  }

  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      title={pending ? `${pending.action}?` : "Confirm"}
      description={<VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action={pending?.action ?? "This change"} />}
      confirmLabel={pending?.action ?? "Confirm"}
      busy={busy}
      error={error}
      onCancel={() => {
        if (!busy) setPending(null);
      }}
      onConfirm={async () => {
        if (!pending) return;
        if (!decision.canConfirm) {
          setError("Still checking whether the repository is public. Try again in a moment.");
          return;
        }
        setBusy(true);
        setError(null);
        try {
          await pending.run(decision.visibilityConfirm);
          const done = pending.done;
          setPending(null);
          done?.();
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    />
  );

  return { write, dialog };
}

/**
 * Keeps a tab that another package owns from taking the whole repository page down when it fails
 * (the PullsTab, ReleaseTab and DiscussionsTab mount points, section 3.3).
 */
export class TabBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`${this.props.name} tab failed to render`, error, info.componentStack);
  }

  override render() {
    if (this.state.failed) {
      return (
        <p className="error" role="alert">
          The {this.props.name} tab could not load. The other tabs still work.
        </p>
      );
    }
    return this.props.children;
  }
}

/** Plain text with line breaks kept. Bodies are never rendered as HTML (rule 23). */
export function PlainText({ text, className }: { text: string; className?: string }) {
  if (!text.trim()) return <p className="muted">No description.</p>;
  return <div className={`plain-text ${className ?? ""}`}>{text}</div>;
}

export function Notice({ children }: { children: ReactNode }) {
  return <p className="banner warn">{children}</p>;
}
