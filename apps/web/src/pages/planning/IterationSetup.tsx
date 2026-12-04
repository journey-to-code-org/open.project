import type { ProjectField } from "@open-project/core";
import { useId, useState, type FormEvent } from "react";
import { createIterationField } from "../../api/planning";
import { LiveRegion } from "../../components/LiveRegion";
import { ITERATION_LIMITS, previewIterations, todayYmd, validateIterationSetup, type IterationSetupErrors, type IterationSetupForm } from "./view-model";

/**
 * Creates an ITERATION field on the project as the signed-in person. GitHub's iterations are generated
 * on the server from the start date, the length and the count (DESIGN.md 3.8). The iterations of an existing
 * field are edited in the project's settings, under Fields (D47).
 */
export function IterationSetup({ projectId, onCreated, onCancel }: { projectId: string; onCreated: (field: ProjectField) => void; onCancel?: () => void }) {
  const [form, setForm] = useState<IterationSetupForm>({ name: "Sprint", startDate: todayYmd(), durationDays: "14", count: "6" });
  const [errors, setErrors] = useState<IterationSetupErrors>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const id = useId();

  const check = validateIterationSetup(form);
  const preview = check.ok ? previewIterations(check.value.startDate, check.value.durationDays, check.value.count) : [];
  const set = (key: keyof IterationSetupForm) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFailure(null);
    if (!check.ok) {
      setErrors(check.errors);
      setAnnounce(`Check the form: ${Object.values(check.errors).join(" ")}`);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const field = await createIterationField(projectId, check.value);
      setAnnounce(`Created the iteration field ${field.name}.`);
      onCreated(field);
    } catch (err) {
      const message = (err as Error).message || "The field could not be created.";
      setFailure(message);
      setAnnounce(message);
    } finally {
      setBusy(false);
    }
  }

  const describe = (key: keyof IterationSetupForm, hint?: string) => {
    const ids = [hint ? `${id}-${key}-hint` : null, errors[key] ? `${id}-${key}-error` : null].filter(Boolean).join(" ");
    return ids || undefined;
  };

  return (
    <form className="iteration-setup" onSubmit={submit} noValidate aria-busy={busy}>
      <div className="planning-form-grid">
        <div className="planning-field">
          <label htmlFor={`${id}-name`}>Field name</label>
          <input
            id={`${id}-name`}
            value={form.name}
            maxLength={ITERATION_LIMITS.maxName}
            onChange={set("name")}
            aria-invalid={!!errors.name}
            aria-describedby={describe("name")}
            required
          />
          {errors.name && (
            <p id={`${id}-name-error`} className="error small">
              {errors.name}
            </p>
          )}
        </div>
        <div className="planning-field">
          <label htmlFor={`${id}-startDate`}>First iteration starts</label>
          <input
            id={`${id}-startDate`}
            type="date"
            value={form.startDate}
            onChange={set("startDate")}
            aria-invalid={!!errors.startDate}
            aria-describedby={describe("startDate")}
            required
          />
          {errors.startDate && (
            <p id={`${id}-startDate-error`} className="error small">
              {errors.startDate}
            </p>
          )}
        </div>
        <div className="planning-field">
          <label htmlFor={`${id}-durationDays`}>Days per iteration</label>
          <input
            id={`${id}-durationDays`}
            type="number"
            inputMode="numeric"
            min={ITERATION_LIMITS.minDays}
            max={ITERATION_LIMITS.maxDays}
            step={1}
            value={form.durationDays}
            onChange={set("durationDays")}
            aria-invalid={!!errors.durationDays}
            aria-describedby={describe("durationDays", "hint")}
            required
          />
          <p id={`${id}-durationDays-hint`} className="muted small">
            {ITERATION_LIMITS.minDays} to {ITERATION_LIMITS.maxDays} days.
          </p>
          {errors.durationDays && (
            <p id={`${id}-durationDays-error`} className="error small">
              {errors.durationDays}
            </p>
          )}
        </div>
        <div className="planning-field">
          <label htmlFor={`${id}-count`}>Number of iterations</label>
          <input
            id={`${id}-count`}
            type="number"
            inputMode="numeric"
            min={ITERATION_LIMITS.minCount}
            max={ITERATION_LIMITS.maxCount}
            step={1}
            value={form.count}
            onChange={set("count")}
            aria-invalid={!!errors.count}
            aria-describedby={describe("count", "hint")}
            required
          />
          <p id={`${id}-count-hint`} className="muted small">
            {ITERATION_LIMITS.minCount} to {ITERATION_LIMITS.maxCount}.
          </p>
          {errors.count && (
            <p id={`${id}-count-error`} className="error small">
              {errors.count}
            </p>
          )}
        </div>
      </div>

      {preview.length > 0 && (
        <details className="iteration-preview">
          <summary>
            Preview: {preview.length} iteration{preview.length === 1 ? "" : "s"}, {preview[0]!.startDate} to {preview[preview.length - 1]!.lastDay}
          </summary>
          <ol>
            {preview.map((p) => (
              <li key={p.title}>
                {p.title}: {p.startDate} to {p.lastDay}
              </li>
            ))}
          </ol>
        </details>
      )}
      <p className="muted small">The field is created on GitHub as you. Iterations of an existing field are changed in GitHub for now.</p>

      {failure && (
        <p className="error">{failure}</p>
      )}
      <div className="planning-actions">
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Creating…" : "Create iteration field"}
        </button>
        {onCancel && (
          <button type="button" className="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
      <LiveRegion message={announce} tone={failure ? "alert" : "status"} />
    </form>
  );
}
