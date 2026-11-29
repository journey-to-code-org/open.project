import { normaliseHex, readableTextOn } from "./color";

export interface LabelChipProps {
  name: string;
  color: string;
  onRemove?: () => void;
}

/** A GitHub label. The text colour is chosen for contrast with the label colour (WCAG 4.5:1). */
export function LabelChip({ name, color, onRemove }: LabelChipProps) {
  const background = normaliseHex(color) ?? "#cfd3d7";
  return (
    <span className="label-chip" style={{ backgroundColor: background, color: readableTextOn(background) }}>
      <span>{name}</span>
      {onRemove && (
        <button type="button" className="label-chip-remove" onClick={onRemove} aria-label={`Remove label ${name}`}>
          <span aria-hidden="true">×</span>
        </button>
      )}
    </span>
  );
}
