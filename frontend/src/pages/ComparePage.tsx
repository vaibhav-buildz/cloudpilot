import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { getRun, getRuns } from "../api/client";
import { csvCell, downloadText } from "../components/experimentExport";
import { SimulationResultView } from "../components/SimulationResultView";
import type { ExperimentResult, SavedRun } from "../types/api";
import { incompatibility, metricDelta, metricsFor, recommend, resourceMetrics, type Partition } from "./experimentAnalysis";
import "./analysis.css";

function useSavedRuns() {
  const [runs, setRuns] = useState<SavedRun[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    getRuns(50).then(
      (rows) => { if (active) setRuns(rows); },
      () => { if (active) setError("Could not load saved experiments."); },
    );
    return () => { active = false; };
  }, [revision]);
  return {
    runs, error,
    retry: () => { setRuns(null); setError(""); setRevision((value) => value + 1); },
  };
}

function runLabel(run: SavedRun) {
  const { n_services, n_steps, mode, generator_version } = run.params;
  return `${run.id.slice(0, 8)} · ${mode ?? "cpu-only"} · ${run.source} · ${n_services ?? "?"} × ${n_steps ?? "?"}${generator_version ? " · custom-v1" : ""}`;
}

export function SavedExperimentPicker({ values, onChange }: {
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const { runs, error, retry } = useSavedRuns();
  if (error) return <div><p role="alert">{error}</p><button className="btn btn-secondary" onClick={retry}>Retry history</button></div>;
  if (!runs) return <p role="status">Loading saved experiments…</p>;
  const completed = runs.filter((run) => run.status === "ok");
  if (!completed.length) return <p>Save an experiment to use this analysis.</p>;
  return <div className="analysis-grid">
    {values.map((id, index) => <label key={index}>
      Experiment {index + 1}{index === 2 ? " (optional)" : ""}
      <select value={id} onChange={(event) => onChange(values.map((value, i) => i === index ? event.target.value : value))}>
        <option value="">Select a saved run</option>
        {completed.map((run) => <option key={run.id} value={run.id}
          disabled={run.id !== id && values.includes(run.id)}>{runLabel(run)}</option>)}
      </select>
    </label>)}
  </div>;
}

function units(value: number | null, unit: string) {
  if (value == null) return "Unavailable";
  return `${(unit === "%" ? value * 100 : value).toLocaleString(undefined, { maximumFractionDigits: 4 })} ${unit}`;
}

function Recommendation({ result, partition }: { result: ExperimentResult; partition: Partition }) {
  const decision = recommend(result, partition);
  if (!decision.hasValidation) return <p>Validation recommendation unavailable for this historical result.</p>;
  if (!decision.method) return <p>No evaluated policy meets this partition’s validation constraints.</p>;
  const cpu = resourceMetrics(result, partition, "cpu")[decision.method].validation!;
  const memory = resourceMetrics(result, partition, "memory")[decision.method]?.validation;
  const joint = result.mode === "extended-v1" ? result[partition].policies[decision.method]?.validation_joint_violation_rate : null;
  return <p>
    <strong>{decision.method}</strong>{decision.method === "static" ? " is the feasible static fallback. " : " maximizes validation savings among eligible dynamic policies. "}
    CPU validation violation {units(cpu.violation_rate, "%")}, savings {units(cpu.savings, "%")}.
    {memory && ` Memory validation violation ${units(memory.violation_rate, "%")}, savings ${units(memory.savings, "%")}. Joint validation violation ${units(joint ?? null, "%")}.`}
  </p>;
}

export function ResultsComparison({ runs, exploratory = false }: { runs: SavedRun[]; exploratory?: boolean }) {
  const [partition, setPartition] = useState<Partition>("time_split");
  const [chosen, setChosen] = useState("static");
  const [chartMetric, setChartMetric] = useState("CPU capacity savings");
  const results = runs.flatMap((run) => run.result ? [run.result] : []);
  if (results.length !== runs.length) return <p role="alert">A selected experiment has no saved results.</p>;
  const methods = [...new Set(results.flatMap((result) => Object.keys(resourceMetrics(result, partition, "cpu"))))].sort();
  const method = methods.includes(chosen) ? chosen : methods[0] ?? "static";
  const rows = metricsFor(results, partition, method);
  const chart = rows.find((row) => row.label === chartMetric) ?? rows[0];
  const scale = Math.max(...(chart?.values.map((value) => Math.abs(value ?? 0)) ?? []), Number.EPSILON);
  const warnings = runs.map((run, index) => index ? incompatibility(runs[0], run) : null);
  const comparable = (index: number) => !warnings[index] || (
    exploratory &&
    results[0].mode === results[index].mode &&
    results[0].parameters.n_services === results[index].parameters.n_services &&
    results[0].parameters.n_steps === results[index].parameters.n_steps
  );
  const exportRows = rows.map((row) => ({
    ...row, differences: runs.map((_, index) => metricDelta(row, index, comparable(index))),
    delta_unit: row.unit === "%" ? "percentage points" : row.unit,
  }));
  function download(format: "json" | "csv") {
    const configurations = runs.map((run) => ({ id: run.id, source: run.source, params: run.params }));
    const csv = [
      ["partition", "method", "run_id", "baseline_id", "configuration", "compatibility", "metric", "unit", "value", "difference", "difference_unit"],
      ...exportRows.flatMap((row) => runs.map((run, i) => [
        partition, method, run.id, runs[0].id, JSON.stringify(configurations[i]),
        warnings[i], row.label, row.unit, row.unit === "%" && row.values[i] != null ? row.values[i]! * 100 : row.values[i],
        row.differences[i], row.delta_unit,
      ])),
    ].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
    downloadText("cloudpilot-comparison", format === "csv" ? csv :
      JSON.stringify({ partition, method, configurations, incompatibilities: warnings, metrics: exportRows, percent_values: "fractions" }, null, 2), format);
  }
  return <>
    <div className="analysis-grid">
      {runs.map((run, index) => <article className="exp-panel analysis-card" key={run.id}>
        <h2>{runLabel(run)}</h2>
        <p>Seed {results[index].parameters.seed} · Target {units(results[index].parameters.target_violation, "%")}</p>
        {results[index].parameters.generator_settings && <details>
          <summary>Custom generator settings</summary>
          <dl>{Object.entries(results[index].parameters.generator_settings!).map(([key, value]) => <div key={key}><dt>{key.replaceAll("_", " ")}</dt><dd>{value}</dd></div>)}</dl>
        </details>}
        {warnings[index] && <p className="exp-note">{warnings[index]} {comparable(index) ? "Differences are descriptive." : "Differences are unavailable."}</p>}
        {run.id.startsWith("unsaved-") ? <p>Save was not confirmed for this result.</p>
          : <Link to={`/history/${run.id}`}>Open saved result</Link>}
      </article>)}
    </div>
    <section className="exp-panel analysis-card" aria-label="Analysis controls and charts">
      <div className="analysis-grid">
        <label>Evaluation partition<select value={partition} onChange={(e) => setPartition(e.target.value as Partition)}>
          <option value="time_split">TIME</option><option value="service_split">SERVICE</option>
        </select></label>
        <label>Method or policy<select value={method} onChange={(e) => setChosen(e.target.value)}>
          {methods.map((name) => <option key={name}>{name}</option>)}
        </select></label>
        <label>Chart metric<select value={chart?.label ?? ""} onChange={(e) => setChartMetric(e.target.value)}>
          {rows.map((row) => <option key={row.label}>{row.label}</option>)}
        </select></label>
      </div>
      {chart && <figure className="analysis-chart">
        <figcaption>{chart.label}</figcaption>
        {chart.values.map((value, index) => <div key={runs[index].id}>
          <span>{runs[index].id.slice(0, 8)} · {units(value, chart.unit)}</span>
          {value != null && <meter min={-scale} max={scale} value={value} aria-label={`${chart.label} · ${runs[index].id.slice(0, 8)}`} />}
        </div>)}
      </figure>}
      <p className="exp-note">Demand / capacity reflects workload demand. Scheduler consumption measures resource use by simulated tasks. Prediction error and allocation feasibility answer separate questions.</p>
      <div className="analysis-metrics">
        {exportRows.map((row) => <div className="analysis-metric" key={row.label}>
          <h3>{row.label}</h3>
          <dl className="analysis-grid">
            {row.values.map((value, index) => <div key={runs[index].id}>
              <dt>{runs[index].id.slice(0, 8)}</dt>
              <dd>{units(value, row.unit)}</dd>
              {row.differences[index] != null && <dd className="exp-note">Δ {units(row.differences[index], row.delta_unit)}</dd>}
            </div>)}
          </dl>
        </div>)}
      </div>
      {runs.length > 1 && <div className="analysis-actions">
        <button className="btn btn-secondary" onClick={() => download("json")}>Export comparison JSON</button>
        <button className="btn btn-secondary" onClick={() => download("csv")}>Export comparison CSV</button>
      </div>}
    </section>
    <section className="exp-panel analysis-card">
      <h2>Validation-based policy selection</h2>
      <p>Uses the selected partition’s validation rows and the configured violation target. Extended policies must pass CPU, memory, and joint constraints. CPU and memory savings have equal weight.</p>
      {results.map((result, index) => <div key={runs[index].id}>
        {runs.length > 1 && <h3>{runs[index].id.slice(0, 8)}</h3>}
        <Recommendation result={result} partition={partition} />
      </div>)}
    </section>
  </>;
}

export function SavedAnalysisPage({ efficiency = false }: { efficiency?: boolean }) {
  const [search] = useSearchParams();
  const [selected, setSelected] = useState(() => {
    const ids = [...new Set(search.getAll("run").filter((id) => /^[\da-f-]{36}$/i.test(id)))];
    return Array.from({ length: efficiency ? 1 : 3 }, (_, i) => ids[i] ?? "");
  });
  const [records, setRecords] = useState<SavedRun[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const ids = selected.filter(Boolean);
    setRecords([]);
    setError("");
    setLoading(ids.length >= (efficiency ? 1 : 2));
    if (ids.length < (efficiency ? 1 : 2)) return;
    const controller = new AbortController();
    Promise.all(ids.map((id) => getRun(id, controller.signal))).then(
      (rows) => { if (!controller.signal.aborted) { setRecords(rows); setLoading(false); } },
      () => { if (!controller.signal.aborted) { setError("Could not load all selected results."); setLoading(false); } },
    );
    return () => controller.abort();
  }, [selected, efficiency, revision]);
  return <div className="exp-page analysis-page">
    <header className="exp-title"><h1>{efficiency ? "Resource efficiency" : "Compare experiments"}</h1>
      <p>{efficiency ? "Inspect allocation and task performance for a saved experiment." : "Compare two or three saved experiments from this visitor session."}</p></header>
    <section className="exp-panel analysis-card">
      <SavedExperimentPicker values={selected} onChange={setSelected} />
      {loading && <p role="status">Loading detailed results…</p>}
      {error && <><p role="alert">{error}</p><button className="btn btn-secondary" onClick={() => setRevision((n) => n + 1)}>Retry results</button></>}
    </section>
    {records.length > 0 && <ResultsComparison runs={records} />}
    {efficiency && records[0]?.result && <SimulationResultView result={records[0].result} source={records[0].source} persisted />}
  </div>;
}
