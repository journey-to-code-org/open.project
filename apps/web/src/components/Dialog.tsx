import { useEffect, useId, useRef, type ReactNode } from "react";
import { handleDialogCancel, syncDialog } from "./dialog-sync";

export interface DialogProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  onClose: () => void;
  /** While true (a write is running), Escape and the close button do nothing, so the result stays visible. */
  busy?: boolean;
  children: ReactNode;
}

/**
 * Native dialog opened with showModal, so focus is trapped and Escape closes it. The browser returns focus
 * to the opener when the dialog closes. onClose runs for every close: Escape, the close button, and a parent
 * setting open to false. The parent must set open to false in onClose, and onClose can run after the parent
 * has already closed the dialog, so it must be safe to call twice. If the parent keeps open true after a
 * native close, the next render shows the dialog again, so the element and the prop never disagree for long.
 */
export function Dialog({ open, title, description, onClose, busy = false, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  // After every render: a native close the parent did not accept is undone on the next render.
  useEffect(() => {
    syncDialog(ref.current, open);
  });

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onClose={onClose}
      onCancel={(event) => handleDialogCancel(event, busy)}
    >
      <div className="dialog-body">
        <div className="dialog-head">
          <h2 id={titleId} className="dialog-title">
            {title}
          </h2>
          <button type="button" className="icon-button" aria-label="Close" disabled={busy} onClick={() => ref.current?.close()}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        {description && (
          <div id={descriptionId} className="dialog-description">
            {description}
          </div>
        )}
        {open && children}
      </div>
    </dialog>
  );
}
