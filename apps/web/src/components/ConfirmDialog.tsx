import { useEffect, useId, useState, type ReactNode } from "react";
import { Dialog } from "./Dialog";
import { LiveRegion } from "./LiveRegion";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  tone?: "default" | "danger";
  /** When set, the confirm button stays disabled until the person types this text. */
  requireText?: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

/**
 * A confirmation before a destructive or public write. The parent closes the dialog on success by setting
 * open to false. Cancel takes focus when the tone is danger, so Enter does not confirm by accident.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  tone = "default",
  requireText,
  busy = false,
  error = null,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const confirmReady = requireText === undefined || typed === requireText;

  // A reopened dialog starts with an empty confirmation field.
  useEffect(() => {
    if (!open) setTyped("");
  }, [open]);

  return (
    <Dialog open={open} title={title} description={description} onClose={onCancel} busy={busy}>
      <form
        className="confirm-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!confirmReady || busy) return;
          void onConfirm();
        }}
      >
        {requireText !== undefined && (
          <label className="confirm-text" htmlFor={inputId}>
            Type <code>{requireText}</code> to confirm
            <input
              id={inputId}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <LiveRegion message={busy ? "Working…" : null} />
        <div className="dialog-actions">
          <button
            type="button"
            className="button"
            onClick={onCancel}
            disabled={busy}
            autoFocus={tone === "danger"}
          >
            Cancel
          </button>
          <button
            type="submit"
            className={`button ${tone === "danger" ? "danger" : "primary"}`}
            disabled={!confirmReady || busy}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
