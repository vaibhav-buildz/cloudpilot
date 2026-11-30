import { Link } from "react-router-dom";
import type { useSimulationRecovery } from "../pages/useSimulationRecovery";

export function SimulationRecovery({ recovery, onPrepare }: {
  recovery: ReturnType<typeof useSimulationRecovery>;
  onPrepare: () => void;
}) {
  if (!recovery.pending) return null;
  const saved = recovery.pending.runId;
  return <section className="exp-section" aria-label="Recover a simulation result">
    <p>{saved
      ? "Your result is saved in this visitor’s History."
      : "The outcome of this request is unconfirmed. Checking for a saved result only reads History."}</p>
    <div className="analysis-actions">
      {saved
        ? <Link className="btn btn-primary" to={`/history/${encodeURIComponent(saved)}`}>Open saved result</Link>
        : <button type="button" className="btn btn-primary" disabled={recovery.checking}
            onClick={() => void recovery.check()}>{recovery.checking ? "Checking…" : "Check for saved result"}</button>}
      {!saved && <Link className="btn btn-secondary" to="/history">Open History</Link>}
      <button type="button" className="btn btn-secondary" onClick={() => {
        recovery.reset();
        onPrepare();
      }}>Prepare a new run</button>
    </div>
    {recovery.notice && <p role="status">{recovery.notice}</p>}
  </section>;
}
