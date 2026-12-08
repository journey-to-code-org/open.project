import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { analytics, type AnalyticsResult } from "../../api/planning";
import { LiveRegion } from "../../components/LiveRegion";
import DonutChart from "../../zubra/donut-chart.zb";
import LineChart from "../../zubra/line-chart.zb";
import { barPercent, defaultWindow, formatDays, throughputSummary, todayYmd, validateWindow } from "./view-model";
import "./planning.css";

/**
 * Analytics view: throughput per week, cycle time and work in progress, computed on the server from the
 * board as GitHub returns it now. No history is stored (D6), and cycle time starts when the item joined
 * the board (D26). Mounted by ProjectPage for the "analytics" view.
 */
export function Analytics({ projectId }: { projectId: string }) {
  const [draft, setDraft] = useState(() => defaultWindow(todayYmd()));
  const [range, setRange] = useState(draft);
  const [data, setData] = useState<AnalyticsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<{ message: string; tone: "status" | "alert" } | null>(null);
  const ids = useId();

  const load = useCallback(() => {
    let alive = true;
    setBusy(true);
    setError(null);
    analytics(projectId, range).then(
      (result) => {
        if (!alive) return;
        setData(result);
        setBusy(false);
        const s = throughputSummary(result.throughput);
        setAnnounce({ message: `Analytics updated: ${s.total} finished from ${range.since} to ${range.until}.`, tone: "status" });
      },
      (err: Error) => {
        if (!alive) return;
        const message = err.message || "Analytics could not be read.";
        setError(message);
        setBusy(false);
        setAnnounce({ message, tone: "alert" });
      },
    );
    return () => {
      alive = false;
    };
  }, [projectId, range]);

  useEffect(() => load(), [load]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const invalid = validateWindow(draft.since, draft.until);
    if (invalid) {
      setError(invalid);
      setAnnounce({ message: invalid, tone: "alert" });
      return;
    }
    setRange({ ...draft });
  }

  const summary = data ? throughputSummary(data.throughput) : null;
  const wipMax = data ? data.wip.reduce((m, w) => Math.max(m, w.count), 0) : 0;

  return (
    <section className="planning" aria-labelledby={`${ids}-h`} aria-busy={busy}>
      <h2 id={`${ids}-h`}>Analytics</h2>
      <p className="planning-note">
        These numbers are worked out from the board as GitHub shows it now. open.project stores no history, so there is no burndown, and an item that was
        reopened or removed from the board no longer counts. Only items on this board are counted.
      </p>

      <form className="planning-controls" onSubmit={submit} noValidate>
        <div className="planning-field">
          <label htmlFor={`${ids}-since`}>From</label>
          <input id={`${ids}-since`} type="date" value={draft.since} onChange={(e) => setDraft((d) => ({ ...d, since: e.target.value }))} required />
        </div>
        <div className="planning-field">
          <label htmlFor={`${ids}-until`}>To (included)</label>
          <input id={`${ids}-until`} type="date" value={draft.until} onChange={(e) => setDraft((d) => ({ ...d, until: e.target.value }))} required />
        </div>
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Loading…" : "Show"}
        </button>
      </form>
      {error && <p className="error">{error}</p>}

      {!data && busy && <p className="muted">Reading the board…</p>}

      {data && summary && (
        <div className="analytics-grid">
          <section className="analytics-panel" aria-labelledby={`${ids}-tp`}>
            <h3 id={`${ids}-tp`}>Throughput per week</h3>
            <p className="small">
              {summary.total} finished in total (closed issues and merged pull requests), {summary.perWeek} a week on average.
            </p>
            {summary.total === 0 ? (
              <p className="muted">No issues were closed and no pull requests were merged on this board in this window.</p>
            ) : (
              <>
                <figure className="analytics-chart">
                  <LineChart className="analytics-line" points={data.throughput.map((w) => w.count)} label="Finished per week" digits={0} />
                  <figcaption className="analytics-axis muted small" aria-hidden="true">
                    <span>{data.throughput[0]?.weekStart}</span>
                    <span>{data.throughput[data.throughput.length - 1]?.weekStart}</span>
                  </figcaption>
                </figure>
                <details className="analytics-numbers">
                  <summary>Show the numbers</summary>
                  <div className="table-scroll">
                    <table className="analytics-table">
                      <caption className="sr-only">Closed issues and merged pull requests per week, weeks starting Monday</caption>
                      <thead>
                        <tr>
                          <th scope="col">Week of</th>
                          <th scope="col">Issues</th>
                          <th scope="col">Pull requests</th>
                          <th scope="col">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.throughput.map((w) => (
                          <tr key={w.weekStart}>
                            <th scope="row">{w.weekStart}</th>
                            <td>{w.issues ?? "–"}</td>
                            <td>{w.pulls ?? "–"}</td>
                            <td>
                              <span className="bar-cell">
                                <span className="bar" style={{ width: `${barPercent(w.count, summary.max)}%` }} aria-hidden="true" />
                                <span className="bar-value">{w.count}</span>
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </>
            )}
          </section>

          <section className="analytics-panel" aria-labelledby={`${ids}-ct`}>
            <h3 id={`${ids}-ct`}>Cycle time</h3>
            <p className="muted small">From when the item was added to this board to when it closed or merged, for items that finished in this window.</p>
            {data.cycleTime.count === 0 ? (
              <p className="muted">No finished items with a start time in this window.</p>
            ) : (
              <dl className="analytics-stats">
                <div>
                  <dt>Items</dt>
                  <dd>{data.cycleTime.count}</dd>
                </div>
                <div>
                  <dt>Median</dt>
                  <dd>{formatDays(data.cycleTime.medianDays)}</dd>
                </div>
                <div>
                  <dt>85th percentile</dt>
                  <dd>{formatDays(data.cycleTime.p85Days)}</dd>
                </div>
              </dl>
            )}
            {!!data.addedAfterEnd && (
              <p className="muted small">
                {data.addedAfterEnd} item{data.addedAfterEnd === 1 ? " was" : "s were"} added to the board after finishing and{" "}
                {data.addedAfterEnd === 1 ? "is" : "are"} left out of cycle time.
              </p>
            )}
          </section>

          <section className="analytics-panel" aria-labelledby={`${ids}-wip`}>
            <h3 id={`${ids}-wip`}>Items by status now</h3>
            <p className="muted small">Every item on the board that is not archived, whatever the window.</p>
            {data.wip.length === 0 ? (
              <p className="muted">The board has no items.</p>
            ) : (
              <>
                <DonutChart
                  className="analytics-donut"
                  label="Items on the board by status"
                  segments={data.wip.map((w, i) => ({ label: w.status, value: w.count, tone: i % 8 }))}
                />
                <details className="analytics-numbers">
                  <summary>Show the numbers</summary>
                  <div className="table-scroll">
                    <table className="analytics-table">
                      <caption className="sr-only">Items on the board by status</caption>
                      <thead>
                        <tr>
                          <th scope="col">Status</th>
                          <th scope="col">Items</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.wip.map((w) => (
                          <tr key={w.status}>
                            <th scope="row">{w.status}</th>
                            <td>
                              <span className="bar-cell">
                                <span className="bar" style={{ width: `${barPercent(w.count, wipMax)}%` }} aria-hidden="true" />
                                <span className="bar-value">{w.count}</span>
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </>
            )}
          </section>
        </div>
      )}
      <LiveRegion message={announce?.message ?? null} tone={announce?.tone ?? "status"} />
    </section>
  );
}
