/**
 * GitHub text (descriptions, review comments) as plain text with its line breaks. It is never rendered as
 * HTML, so a hostile body cannot run script or inject markup (rule 23).
 */
export function PlainText({ text, empty = "No description." }: { text: string; empty?: string }) {
  if (!text.trim()) return <p className="muted">{empty}</p>;
  return <div className="plain-text">{text}</div>;
}
