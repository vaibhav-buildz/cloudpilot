import {
  Braces,
  FileSpreadsheet,
  FileUp,
  FolderOpen,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { ExperimentModeField } from "../components/ExperimentModeField";
import type { ExperimentMode } from "../types/api";
import { runSimulationCsv, validateSimulationCsv } from "../api/client";
import { NumberField, RunActions } from "../components/ExperimentControls";
import { SimulationResultView } from "../components/SimulationResultView";
import { SimulationRecovery } from "../components/SimulationRecovery";
import { downloadText } from "../components/experimentExport";
import { MAX_PREVIEW_BYTES, previewDataset, sampleDataset } from "./datasetPreview";
import {
  MIN_SERVICES,
  MIN_STEPS,
  TARGET_ERROR,
  TARGET_MAX,
  TARGET_MIN,
  useExperiment,
  useLimits,
} from "./useExperiment";
import "./experiments.css";
import "./analysis.css";

const example = `service_id,timestamp,cpu_demand
api,2026-01-01T00:00Z,0.42
api,2026-01-01T00:05Z,0.38`;

export function UploadPage() {
  const { limits, usingFallback } = useLimits();
  const experiment = useExperiment("csv");
  const [mode, setMode] = useState<ExperimentMode>("cpu-only");
  const extended = mode === "extended-v1";
  const [file, setFile] = useState<File | null>(null);
  const [target, setTarget] = useState("0.01");
  const [dragging, setDragging] = useState(false);
  const [fraction, setFraction] = useState<number | null>(null);
  const [preview, setPreview] = useState<ReturnType<typeof previewDataset> | null>(null);
  const [previewMessage, setPreviewMessage] = useState("");
  const [serverPreview, setServerPreview] = useState("");
  const [validating, setValidating] = useState(false);
  const validation = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const maxSize = (limits.max_csv_bytes / (1024 * 1024)).toFixed(1);

  useEffect(() => {
    setPreview(null);
    setPreviewMessage("");
    setServerPreview("");
    setValidating(false);
    validation.current?.abort();
    if (!file) return;
    if (file.size > Math.min(limits.max_csv_bytes, MAX_PREVIEW_BYTES)) {
      setPreviewMessage("This file exceeds the local preview size limit.");
      return;
    }
    const reader = new FileReader();
    setPreviewMessage("Reading local CSV preview…");
    reader.onload = () => {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(reader.result as ArrayBuffer);
        setPreview(previewDataset(text, mode, limits));
        setPreviewMessage("");
      } catch (err) {
        setPreviewMessage(err instanceof Error ? err.message : "Could not preview this CSV.");
      }
    };
    reader.onerror = () => setPreviewMessage("Could not read this file.");
    reader.readAsArrayBuffer(file);
    return () => {
      reader.onload = null; reader.onerror = null; reader.abort();
      validation.current?.abort();
    };
  }, [file, mode, limits]);

  async function checkCompatibility() {
    if (!file || validating || experiment.loading) return;
    const controller = new AbortController();
    validation.current = controller;
    setValidating(true);
    setServerPreview("Validating with the server…");
    try {
      const result = await validateSimulationCsv(file, mode, controller.signal);
      if (!controller.signal.aborted) {
        setServerPreview(`Server accepted ${result.n_services} services × ${result.n_steps} steps.`);
      }
    } catch (err) {
      if (!controller.signal.aborted) setServerPreview(err instanceof Error ? err.message : "Server validation failed.");
    } finally {
      if (!controller.signal.aborted) setValidating(false);
    }
  }

  function selectFile(files: FileList | null) {
    if (experiment.loading || !files?.length) return;
    const candidate = files[0];
    let error = "";
    if (files.length > 1) error = "Choose one CSV file per experiment.";
    else if (candidate.size > limits.max_csv_bytes)
      error = `File size exceeds maximum allowed limit of ${maxSize} MB.`;
    else if (!candidate.size)
      error = "This file is empty. Choose a CSV with workload rows.";
    experiment.setError(error);
    setFile(error ? null : candidate);
    if (fileInput.current) fileInput.current.value = "";
  }

  function drop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    selectFile(event.dataTransfer.files);
  }

  function upload(event: FormEvent) {
    event.preventDefault();
    if (validating) return;
    if (!file) {
      experiment.setError("Choose a CSV workload file.");
      return;
    }
    if (file.size > limits.max_csv_bytes) {
      experiment.setError(
        `File size exceeds maximum allowed limit of ${maxSize} MB.`,
      );
      return;
    }
    const rate = Number(target);
    if (!(rate >= TARGET_MIN && rate <= TARGET_MAX)) {
      experiment.setError(TARGET_ERROR);
      document.getElementById("target-violation-csv")?.focus();
      return;
    }
    setFraction(null);
    if (experiment.recovery.pending) return;
    void experiment.execute((signal, key) =>
      runSimulationCsv(file, rate, signal, setFraction, mode, key),
    ).finally(() => setFile(null));
  }

  const uploadComplete = fraction === 1;
  return (
    <div className="exp-page">
      <header className="exp-title">
        <h1>CSV upload</h1>
        <p>
          Replay a workload trace to evaluate CPU allocation on your own service
          data.
        </p>
      </header>
      <div className="exp-workspace">
        <form noValidate onSubmit={upload} className="exp-panel">
          <header className="exp-panel-heading">
            <FileUp aria-hidden="true" />
            <h2>Workload file</h2>
          </header>
          <fieldset className="exp-section" disabled={experiment.loading}>
            <legend className="sr-only">CSV workload configuration</legend>
            <ExperimentModeField
              mode={mode}
              limits={limits}
              onChange={(next) => {
                setMode(next);
                experiment.setError("");
              }}
            />
            <input
              ref={fileInput}
              type="file"
              aria-label="CSV workload file"
              accept=".csv,text/csv"
              hidden
              onChange={(e) => selectFile(e.target.files)}
            />
            <div
              className="exp-dropzone"
              data-dragging={dragging || undefined}
              onDragOver={(e) => {
                e.preventDefault();
                if (!experiment.loading) setDragging(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                  setDragging(false);
              }}
              onDrop={drop}
            >
              {file ? (
                <FileSpreadsheet
                  className="exp-drop-icon"
                  size={28}
                  aria-hidden="true"
                />
              ) : (
                <Upload
                  className="exp-drop-icon"
                  size={28}
                  aria-hidden="true"
                />
              )}
              <strong>{file ? file.name : "Drop your CSV here"}</strong>
              <small>
                {file
                  ? `${file.size.toLocaleString()} bytes selected`
                  : `UTF-8 CSV · Up to ${maxSize} MB`}
              </small>
              <div className="exp-file-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => fileInput.current?.click()}
                >
                  <FolderOpen size={15} aria-hidden="true" />
                  {file ? "Change file" : "Choose file"}
                </button>
                {file && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    aria-label="Remove selected file"
                    onClick={() => {
                      setFile(null);
                      experiment.setError("");
                    }}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
            <NumberField
              id="target-violation-csv"
              label="Target violation rate"
              hint="0.005–0.05 · 0.01 equals 1%"
              min={TARGET_MIN}
              max={TARGET_MAX}
              step="any"
              value={target}
              onChange={(value) => {
                setTarget(value);
                experiment.setError("");
              }}
              invalid={experiment.error === TARGET_ERROR}
            />
            {experiment.loading && (
              <div className="exp-transfer">
                <div>
                  <span role="status">
                    {uploadComplete
                      ? "Upload complete · awaiting evaluation"
                      : "Transferring workload"}
                  </span>
                  {fraction !== null && (
                    <span>{Math.floor(fraction * 100)}%</span>
                  )}
                </div>
                <progress
                  aria-label="File transfer progress"
                  value={fraction ?? undefined}
                  max={1}
                />
              </div>
            )}
          </fieldset>
          <RunActions
            loading={experiment.loading}
            elapsed={experiment.elapsed}
            onCancel={experiment.cancel}
            error={experiment.error}
            action="Upload and evaluate"
            busyLabel={
              uploadComplete ? "Evaluating workload" : "Uploading workload"
            }
            icon={<Upload size={15} aria-hidden="true" />}
            disabled={!file || validating || Boolean(experiment.recovery.pending)}
          />
          {!experiment.loading && <SimulationRecovery recovery={experiment.recovery} onPrepare={() => experiment.setError("")} />}
        </form>
        <aside className="exp-panel exp-aside" aria-label="CSV requirements">
          <header className="exp-panel-heading">
            <Braces aria-hidden="true" />
            <h2>Expected CSV format</h2>
          </header>
          <div className="exp-section">
            <dl className="exp-schema">
              <div>
                <dt>service_id</dt>
                <dd>Service identifier</dd>
              </div>
              <div>
                <dt>timestamp</dt>
                <dd>Sortable time or zero-padded step</dd>
              </div>
              <div>
                <dt>cpu_demand</dt>
                <dd>Finite, non-negative CPU demand</dd>
              </div>
            </dl>
            <pre className="exp-code">
              <code>
                {extended
                  ? "service_id,timestamp,cpu_demand,memory_demand_gib\napi,0,0.42,2.1\napi,1,0.38,2.3"
                  : example}
              </code>
            </pre>
            <h3>Trace requirements</h3>
            {extended && (
              <p>
                Include memory_demand_gib and use the same consecutive
                five-minute grid for every service.
              </p>
            )}
            <div className="analysis-actions">
              {(["cpu-only", "extended-v1"] as const).map((sampleMode) => {
                const allowed = sampleMode !== "extended-v1" || Boolean(limits.extended_max_services && limits.extended_max_steps);
                return allowed && <button key={sampleMode} type="button" className="btn btn-secondary" onClick={() => {
                  const contents = sampleDataset(sampleMode, limits);
                  if (contents) downloadText(`cloudpilot-sample-${sampleMode}`, contents, "csv");
                }}>Download {sampleMode === "cpu-only" ? "CPU-only" : "extended"} sample CSV</button>;
              })}
            </div>
            <ul className="exp-requirements">
              <li>
                {MIN_SERVICES}–
                {extended ? limits.extended_max_services : limits.max_services}{" "}
                services per workload
              </li>
              <li>
                {MIN_STEPS}–
                {(extended
                  ? limits.extended_max_steps
                  : limits.max_steps
                )?.toLocaleString()}{" "}
                steps in the
                {extended ? "shared grid" : "shortest trace"}
              </li>
              {!extended && (
                <li>
                  Longer traces are trimmed to the shortest service trace.
                </li>
              )}
              <li>
                {extended
                  ? "Use consecutive integer interval indices or five-minute ISO-8601 timestamps with offsets."
                  : "Use unique, evenly spaced timestamps per service. The parser sorts timestamps as text and aligns services by row position. Zero-pad numeric steps."}
              </li>
            </ul>
            {usingFallback && (
              <p className="exp-note">
                Server limits are unavailable. Default workload limits are
                shown.
              </p>
            )}
          </div>
        </aside>
      </div>
      {file && <section className="exp-panel analysis-card" aria-label="Dataset preview">
        <h2>Dataset preview</h2>
        <p>{file.name} · {file.size.toLocaleString()} bytes</p>
        <p className="exp-note">The local preview inspects the file on this device. Server validation uploads it without running models or saving a record.</p>
        <button type="button" className="btn btn-secondary" disabled={validating || experiment.loading}
          onClick={() => void checkCompatibility()}>Check server compatibility</button>
        {serverPreview && <p role="status">{serverPreview}</p>}
        {previewMessage && <p role="status">{previewMessage}</p>}
        {preview && <>
          <p>{preview.services} services · {preview.observations.toLocaleString()} observations{preview.truncated && " inspected"} · {preview.steps} steps in the shortest trace</p>
          <p>{preview.missing} missing values · {preview.invalid} invalid numeric values · {preview.duplicate} duplicates</p>
          <p>{preview.timestampStatus}</p>
          {preview.problems.length
            ? <ul>{preview.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
            : <p>Appears compatible with {mode}.</p>}
          <div className="analysis-grid">
            {([["CPU (cores)", preview.cpu], ["Memory (GiB)", preview.memory]] as const).filter(([label, stats]) =>
              label.startsWith("CPU") || stats.count > 0 || extended).map(([label, stats]) => <div key={label}>
                <h3>{label}</h3>
                {stats.count ? <p>Min {stats.min.toPrecision(4)} · Mean {stats.mean.toPrecision(4)} · Max {stats.max.toPrecision(4)}</p> : <p>No valid values</p>}
              </div>)}
          </div>
          {preview.columns.length > 0 && <div className="analysis-sample" tabIndex={0} role="region" aria-label="Sample CSV rows">
            <table><thead><tr>{preview.columns.map((column, index) => <th key={index} scope="col">{column || "(blank)"}</th>)}</tr></thead>
              <tbody>{preview.sample.map((row, i) => <tr key={i}>{preview.columns.map((_, j) => <td key={j}>{row[j] ?? ""}</td>)}</tr>)}</tbody>
            </table>
          </div>}
        </>}
      </section>}
      {experiment.result && (
        <SimulationResultView result={experiment.result} source="csv" />
      )}
    </div>
  );
}
