export interface LiveRegionProps {
  message: string | null;
  tone?: "status" | "alert";
}

/** Announces a message to screen readers without showing it. Pass null to clear. */
export function LiveRegion({ message, tone = "status" }: LiveRegionProps) {
  return (
    <div className="sr-only" role={tone} aria-live={tone === "alert" ? "assertive" : "polite"} aria-atomic="true">
      {message ?? ""}
    </div>
  );
}
