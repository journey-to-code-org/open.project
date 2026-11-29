import { useEffect, useRef, useState } from "react";
import { dismissOwnerNotices, ownerNotices, type OwnerNoticeView } from "../api/me";

/**
 * The text of one owner notice (DESIGN.md 2.4, 3.9). Pure, so it is tested without a DOM. The project is named by
 * its owner and number when the person can read it, and otherwise described as a project they linked.
 */
export function ownerNoticeText(kind: OwnerNoticeView["kind"], project: OwnerNoticeView["project"]): string {
  const name = project ? `${project.owner}'s project #${project.number}` : "a project you linked";
  switch (kind) {
    case "discord-unmapped":
      return `A Discord channel you linked to ${name} was removed from it after Discord refused messages three times in a row. Link the channel again with /project use if you still want updates.`;
    case "discord-titles-off":
      return `A Discord channel you linked to ${name} no longer shows titles, because you can no longer read that project. Titles return when you can.`;
    case "chat-titles-off":
      return `A Slack or Teams channel you linked to ${name} no longer shows titles, because you can no longer read that project. Titles return when you can.`;
    default:
      // A kind this build does not know yet: say something true without naming it.
      return "A channel you linked needs your attention.";
  }
}

/** The line that replaces the notices once they are dismissed. */
export function dismissedNoticesText(): string {
  return "Notices dismissed.";
}

/** The ids of the notices shown: the ones the dismiss request names. */
export function noticeIds(notices: OwnerNoticeView[]): number[] {
  return notices.map((notice) => notice.id);
}

/** The status line that replaces the notices. It takes focus when it appears, so the result is heard. */
export function DismissedNotices() {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <p ref={ref} tabIndex={-1} role="status">
      {dismissedNoticesText()}
    </p>
  );
}

/**
 * Owner notices for the signed-in person, one warning banner each. The layout mounts this once, and only signed-in
 * people see the layout, so the list loads once per visit. A failed load shows nothing: an expired sign-in is
 * already reported by the app's reauth banner.
 */
export function OwnerNotices() {
  const [notices, setNotices] = useState<OwnerNoticeView[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    ownerNotices().then(
      (result) => {
        if (live) setNotices(result.notices);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  // Once dismissed, the status line stays for the rest of the visit. Until then, nothing shows when there are no notices.
  if (dismissed) return <DismissedNotices />;
  if (notices.length === 0) return null;

  // One button dismisses the notices shown, by their ids. A failure keeps the list and shows the error.
  const dismiss = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await dismissOwnerNotices(noticeIds(notices));
      setDismissed(true);
    } catch {
      setError("Those notices could not be dismissed. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return <OwnerNoticeList notices={notices} busy={busy} error={error} onDismiss={() => void dismiss()} />;
}

/** The notices, one warning banner each, and the button that dismisses all of them. */
export function OwnerNoticeList({
  notices,
  busy,
  error,
  onDismiss,
}: {
  notices: OwnerNoticeView[];
  busy: boolean;
  error: string | null;
  onDismiss(): void;
}) {
  return (
    <div>
      {notices.map((notice) => (
        <div key={notice.id} className="banner warn" role="status">
          {ownerNoticeText(notice.kind, notice.project)}
        </div>
      ))}
      <p>
        <button type="button" className="button" disabled={busy} onClick={onDismiss}>
          Dismiss all
        </button>
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
