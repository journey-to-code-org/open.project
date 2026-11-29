export interface VisibilityWarningProps {
  visibility: "PUBLIC" | "PRIVATE" | "INTERNAL" | null;
  repository: string;
  action: string;
}

/**
 * A public write is visible to anyone, so the caller must show this before a confirm button.
 * Renders the public-content warning only for PUBLIC repositories. Null visibility is unknown and gets a
 * note, and the caller must keep confirm disabled until canConfirmVisibility is true.
 */
export function VisibilityWarning({ visibility, repository, action }: VisibilityWarningProps) {
  if (visibility === "PUBLIC") {
    return (
      <div className="visibility-warning" role="note">
        <b>{repository} is public.</b> {action} will be visible to anyone on the internet.
      </div>
    );
  }
  if (visibility === null) {
    return (
      <div className="visibility-warning unknown" role="note">
        Checking whether <b>{repository}</b> is public. Wait for this to finish before you confirm.
      </div>
    );
  }
  return null;
}

/** True once visibility is known, so a confirm can be offered. Null means it has not loaded yet. */
export function canConfirmVisibility(visibility: VisibilityWarningProps["visibility"]): boolean {
  return visibility !== null;
}

/** The visibilityConfirm value a public write must send (section 5.0). Undefined for other visibilities. */
export function visibilityConfirmFor(visibility: VisibilityWarningProps["visibility"]): "PUBLIC" | undefined {
  return visibility === "PUBLIC" ? "PUBLIC" : undefined;
}
