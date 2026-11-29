import { useEffect, useRef, useState } from "react";
import { getRun, RunDeliveryError, runSimulation } from "../api/client";
import { SimulationRecovery } from "../components/SimulationRecovery";
import type { SavedRun } from "../types/api";
import { ResultsComparison, SavedExperimentPicker } from "./ComparePage";
import { syntheticConfiguration, validateGenerator } from "./generatorSettings";
import { sensitivityConfigurations, type Axis } from "./sensitivitySettings";
import { MIN_SERVICES, MIN_STEPS, useLimits } from "./useExperiment";
import { useSimulationRecovery } from "./useSimulationRecovery";

const axes: Record<Axis, string> = {
  target_violation: "Target violation rate",
  seed: "Random seed",
  intensity: "Workload intensity",
  burst_probability: "Burst probability",
};
const defaults: Record<Axis, string> = {
  target_violation: "0.005, 0.02", seed: "7, 42", intensity: "0.75, 1.25", burst_probability: "0.005, 0.03",
};

export function SensitivityPage() {
  const { limits } = useLimits();
  const recovery = useSimulationRecovery("sensitivity");
  const [ids, setIds] = useState(["", "", ""]);
  const [baseline, setBaseline] = useState([""]);
  const [axis, setAxis] = useState<Axis>("target_violation");
  const [values, setValues] = useState(defaults.target_violation);
  const [saved, setSaved] = useState<SavedRun[]>([]);
  const [results, setResults] = useState<SavedRun[]>([]);
  const [progress, setProgress] = useState("");
  const [savedFeedback, setSavedFeedback] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; running.current?.abort(); };
  }, []);
  useEffect(() => {
    setSaved([]);
    setSavedFeedback("");
    const selected = ids.filter(Boolean);
    if (selected.length < 2) return;
    const controller = new AbortController();
    setSavedFeedback("Loading saved results…");
    Promise.all(selected.map((id) => getRun(id, controller.signal))).then(
      (runs) => { if (!controller.signal.aborted) { setSaved(runs); setSavedFeedback(""); } },
      () => { if (!controller.signal.aborted) setSavedFeedback("Could not load the selected runs. Change a selection to retry."); },
    );
    return () => controller.abort();
  }, [ids]);

  async function run() {
    if (running.current || !baseline[0] || recovery.pending) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    setResults([]);
    setFeedback("");
    setProgress("Loading the baseline configuration…");
    let completed = 0;
    try {
      const record = await getRun(baseline[0], controller.signal);
      controller.signal.throwIfAborted();
      const config = syntheticConfiguration(record);
      if (!config) throw new Error("Choose a saved synthetic run with a supported generator configuration.");
      const extended = config.mode === "extended-v1";
      const maxServices = extended ? limits.extended_max_services : limits.max_services;
      const maxSteps = extended ? limits.extended_max_steps : limits.max_steps;
      if (!maxServices || !maxSteps || config.n_services < MIN_SERVICES ||
        config.n_services > maxServices || config.n_steps < MIN_STEPS || config.n_steps > maxSteps) {
        throw new Error("The saved configuration is outside the current hosted limits.");
      }
      const jobs = sensitivityConfigurations(config, axis, values);
      for (const job of jobs) {
        controller.signal.throwIfAborted();
        if (job.generator_settings && validateGenerator(job.generator_settings)) throw new Error("Invalid generator configuration.");
        setProgress(`Running ${completed + 1} of ${jobs.length}…`);
        const result = await runSimulation(job, controller.signal, recovery.begin());
        if (!mounted.current) return;
        const run: SavedRun = {
          id: result.saved && result.run_id ? result.run_id : `unsaved-${completed + 1}`,
          created_at: new Date().toISOString(), source: "simulated", status: "ok",
          params: { ...result.parameters, mode: result.mode }, result, duration_ms: null, error: null,
        };
        setResults((current) => [...current, run]);
        completed++;
        if (result.saved === false) {
          setFeedback(`Stopped after ${completed} completed. Saving the last result could not be confirmed.`);
          return;
        }
        recovery.reset();
      }
      setFeedback(`Completed ${completed} of ${jobs.length} configurations.`);
    } catch (err) {
      if (mounted.current) {
        if (err instanceof RunDeliveryError) {
          if (err.runId) recovery.markSaved(err.runId);
        } else {
          recovery.reset();
        }
        setFeedback(controller.signal.aborted
          ? `Cancelled after ${completed} completed. Check History if the active run finished before cancellation.`
          : `Stopped after ${completed} completed. ${err instanceof Error ? err.message : "The request failed."}`);
      }
    } finally {
      running.current = null;
      if (mounted.current) { setBusy(false); setProgress(""); }
    }
  }

  return <div className="exp-page analysis-page">
    <header className="exp-title"><h1>Sensitivity analysis</h1><p>Exploratory analysis separate from the pre-registered study. Choose one factor for a controlled sweep.</p></header>
    <section className="exp-panel analysis-card">
      <h2>Analyze saved experiments</h2>
      <SavedExperimentPicker values={ids} onChange={setIds} />
      {savedFeedback && <p role="status">{savedFeedback}</p>}
    </section>
    {saved.length > 0 && <ResultsComparison runs={saved} exploratory />}
    <section className="exp-panel analysis-card">
      <h2>Run a hosted sweep</h2>
      <p>Choose a saved synthetic baseline and two or three values. Runs execute sequentially and stop on the first failed request.</p>
      <fieldset disabled={busy}>
        <legend>Baseline and factor</legend>
        <SavedExperimentPicker values={baseline} onChange={setBaseline} />
        <div className="analysis-grid">
          <label>Vary<select value={axis} onChange={(event) => {
            const next = event.target.value as Axis; setAxis(next); setValues(defaults[next]);
          }}>{Object.entries(axes).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>
          <label>Values separated by commas<input value={values} onChange={(event) => setValues(event.target.value)} /></label>
        </div>
      </fieldset>
      <div className="analysis-actions">
        <button className="btn btn-primary" disabled={busy || !baseline[0] || Boolean(recovery.pending)} onClick={() => void run()}>Run sweep</button>
        {busy && <button className="btn btn-secondary" onClick={() => running.current?.abort()}>Cancel sweep</button>}
      </div>
      <p role="status">{progress || feedback}</p>
      {!busy && <SimulationRecovery recovery={recovery} onPrepare={() => setFeedback("")} />}
      <a href="https://github.com/vaibhav-buildz/cloudpilot/blob/main/docs/phase3.md">Offline sensitivity workflow</a>
    </section>
    {results.length > 0 && <ResultsComparison runs={results} exploratory />}
  </div>;
}
