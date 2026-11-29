import type { Gate } from "./view-model";

/** The release gates from evaluateGates, each with its message. Passing and failing are said in words. */
export function GateList({ gates, label }: { gates: Gate[]; label: string }) {
  return (
    <ul className="gate-list" aria-label={label}>
      {gates.map((gate) => (
        <li key={gate.id} className={`gate ${gate.passed ? "pass" : "fail"}`}>
          <span className={`gate-badge ${gate.passed ? "pass" : "fail"}`}>{gate.passed ? "Pass" : "Fail"}</span>
          <span className="gate-message">{gate.message}</span>
          <code className="gate-id muted small">{gate.id}</code>
        </li>
      ))}
    </ul>
  );
}
