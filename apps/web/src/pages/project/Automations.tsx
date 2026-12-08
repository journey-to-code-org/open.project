import { shortDateTime } from "../../dates";
import type { Project } from "@open-project/core";
import { useCallback, useEffect, useId, useState } from "react";
import * as api from "../../api";
import {
  AUTOMATION_RUN_STATUS_TEXT,
  AUTOMATION_TRIGGERS,
  type AutomationAction,
  type AutomationRuleView,
  type AutomationRunView,
  type AutomationTrigger,
} from "../../api/automation";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";

/**
 * Workflow rules for this project (D19, ADR 0011). Three templates: a pull request opened, a pull request
 * merged, or an issue closed sets Status. A rule runs on the server as the person who created it, so only
 * that person may rename, enable, disable or delete it.
 */
export function Automations({ project }: { project: Project }) {
  const [rules, setRules] = useState<AutomationRuleView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AutomationRuleView | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.listAutomations(project.id);
      setRules(result.rules);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (rule: AutomationRuleView, enabled: boolean) => {
    try {
      await api.updateAutomation(project.id, rule.id, { enabled });
      setMessage(`${rule.name} ${enabled ? "enabled" : "disabled"}`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <section className="pj-panel" aria-labelledby="pj-automations">
      <h2 id="pj-automations">Automations</h2>
      <p className="muted">
        A rule changes this board when something happens on GitHub. It runs as the person who created it, never for an item event, and never merges anything.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={message} />
      {rules === null && !error && <p className="muted">Loading rules…</p>}
      {rules !== null && rules.length === 0 && <p className="muted">No rules yet.</p>}
      {rules !== null && rules.length > 0 && (
        <ul className="pj-rules">
          {rules.map((rule) => (
            <RuleRow key={rule.id} rule={rule} project={project} onToggle={(enabled) => void toggle(rule, enabled)} onRemove={() => setRemoving(rule)} />
          ))}
        </ul>
      )}
      <NewRule
        project={project}
        onCreated={async (name) => {
          setMessage(`Rule "${name}" created`);
          await load();
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        title="Delete this rule?"
        description={removing ? <>The rule &ldquo;{removing.name}&rdquo; and its run log are deleted. Items it already changed stay as they are.</> : ""}
        confirmLabel="Delete rule"
        tone="danger"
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
            await api.deleteAutomation(project.id, removing.id);
            setMessage(`Rule "${removing.name}" deleted`);
            setRemoving(null);
            await load();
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

function describeAction(action: AutomationAction, project: Project): string {
  const field = project.fields.find((f) => f.id === action.fieldId);
  const fieldName = field?.name ?? "a field that no longer exists";
  if (action.type === "set_status") {
    const option = field?.options?.find((o) => o.id === action.optionId) ?? project.status?.options.find((o) => o.id === action.optionId);
    return `set ${fieldName} to ${option?.name ?? "an option that no longer exists"}`;
  }
  return `set ${fieldName}`;
}

function RuleRow({ rule, project, onToggle, onRemove }: { rule: AutomationRuleView; project: Project; onToggle: (enabled: boolean) => void; onRemove: () => void }) {
  const enabledId = useId();
  const [runs, setRuns] = useState<AutomationRunView[] | null>(null);
  const [runsOpen, setRunsOpen] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const trigger = AUTOMATION_TRIGGERS.find((t) => t.value === rule.trigger)?.label ?? "A trigger that is no longer valid";
  const mine = rule.createdByViewer !== false;

  const showRuns = async () => {
    const next = !runsOpen;
    setRunsOpen(next);
    if (!next) return;
    try {
      setRuns((await api.automationRuns(project.id, rule.id, 20)).runs);
      setRunsError(null);
    } catch (err) {
      setRunsError((err as Error).message);
    }
  };

  return (
    <li className="pj-rule">
      <p>
        <b>{rule.name}</b>
        {!rule.enabled && <span className="pill">Off</span>}
      </p>
      <p className="small">
        When {trigger.charAt(0).toLowerCase() + trigger.slice(1)}: {rule.actions.map((a) => describeAction(a, project)).join("; ")}.
      </p>
      {rule.disabledReason && <p className="banner warn small">Turned off by open.project: {rule.disabledReason}</p>}
      <div className="pj-rule-actions">
        <label htmlFor={enabledId} className="pj-check">
          <input id={enabledId} type="checkbox" checked={rule.enabled} disabled={!mine} onChange={(event) => onToggle(event.target.checked)} />
          Enabled
        </label>
        {mine && (
          <button type="button" className="button danger" onClick={onRemove}>
            Delete…
          </button>
        )}
        <button type="button" className="button" aria-expanded={runsOpen} onClick={() => void showRuns()}>
          {runsOpen ? "Hide runs" : "Show runs"}
        </button>
      </div>
      {!mine && <p className="muted small">Only the person who created this rule can change it.</p>}
      {runsOpen && (
        <div className="pj-runs">
          {runsError && (
            <p className="error small" role="alert">
              {runsError}
            </p>
          )}
          {runs === null && !runsError && <p className="muted small">Loading runs…</p>}
          {runs !== null && runs.length === 0 && <p className="muted small">This rule has not run yet.</p>}
          {runs !== null && runs.length > 0 && (
            <table className="pj-table pj-runs-table">
              <caption className="sr-only">Recent runs of {rule.name}</caption>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Result</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td>{shortDateTime(run.createdAt)}</td>
                    <td>{AUTOMATION_RUN_STATUS_TEXT[run.status]}</td>
                    <td>{run.error ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </li>
  );
}

function NewRule({ project, onCreated }: { project: Project; onCreated: (name: string) => Promise<void> }) {
  const triggerId = useId();
  const optionId = useId();
  const nameId = useId();
  const [trigger, setTrigger] = useState<AutomationTrigger>("pull_request.opened");
  const [option, setOption] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = project.status;

  if (!status) return <p className="muted">Automations set the Status field. This project has no Status field.</p>;

  const optionName = status.options.find((o) => o.id === option)?.name;
  const triggerLabel = AUTOMATION_TRIGGERS.find((t) => t.value === trigger)!.label;
  const suggested = optionName ? `${triggerLabel} → ${optionName}`.slice(0, 80) : "";

  return (
    <form
      className="pj-form"
      aria-label="New automation"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !option) return;
        const finalName = (name.trim() || suggested).slice(0, 80);
        setBusy(true);
        setError(null);
        try {
          await api.createAutomation(project.id, { name: finalName, trigger, actions: [{ type: "set_status", fieldId: status.id, optionId: option }] });
          setName("");
          setOption("");
          await onCreated(finalName);
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>New rule</h3>
      <label htmlFor={triggerId} className="field-label">
        When
      </label>
      <select id={triggerId} value={trigger} disabled={busy} onChange={(event) => setTrigger(event.target.value as AutomationTrigger)}>
        {AUTOMATION_TRIGGERS.map((t) => (
          <option key={t.value} value={t.value}>
            {t.label}
          </option>
        ))}
      </select>
      <label htmlFor={optionId} className="field-label">
        Set Status to
      </label>
      <select id={optionId} value={option} disabled={busy} onChange={(event) => setOption(event.target.value)}>
        <option value="">Choose a status</option>
        {status.options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
      <label htmlFor={nameId} className="field-label">
        Name (optional)
      </label>
      <input id={nameId} value={name} maxLength={80} placeholder={suggested || "A name for the rule"} disabled={busy} onChange={(event) => setName(event.target.value)} />
      <p className="muted small">The rule runs as you, through your GitHub sign-in.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div>
        <button type="submit" className="button primary" disabled={busy || !option}>
          {busy ? "Creating…" : "Create rule"}
        </button>
      </div>
    </form>
  );
}
