import type { ExperimentMode, LimitsResponse } from "../types/api";
import { MIN_SERVICES, MIN_STEPS } from "./useExperiment";

export const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_OBSERVATIONS = 100_000;
const MAX_RESOURCE_VALUE = 65_536;
const MAX_COLUMNS = 128;
const MAX_CELL = 4096;

function* csvRecords(source: string) {
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') { quoted = false; closed = true; }
      else field += char;
    } else if (char === "," || char === "\n" || char === "\r") {
      row.push(field);
      if (row.length > MAX_COLUMNS) throw new Error("The preview supports up to 128 columns.");
      field = "";
      closed = false;
      if (char !== ",") {
        if (char === "\r" && source[i + 1] === "\n") i++;
        yield row;
        row = [];
      }
    } else if (char === '"' && !field && !closed) {
      quoted = true;
    } else if (closed) {
      throw new Error("Unexpected text following a quoted CSV field.");
    } else {
      field += char;
    }
    if (field.length > MAX_CELL) throw new Error("The preview supports cells up to 4,096 characters.");
  }
  if (quoted) throw new Error("A quoted CSV field is incomplete.");
  if (field || row.length || closed) {
    if (row.length >= MAX_COLUMNS) throw new Error("The preview supports up to 128 columns.");
    yield [...row, field];
  }
}

function timestamp(label: string) {
  if (/^\d+$/.test(label)) {
    const value = Number(label);
    return Number.isSafeInteger(value) ? { kind: "index", value } : null;
  }
  const value = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(label) ? Date.parse(label) : NaN;
  return Number.isFinite(value) ? { kind: "date", value } : null;
}

function summary() {
  return { count: 0, mean: 0, min: Infinity, max: -Infinity };
}

export function previewDataset(source: string, mode: ExperimentMode, limits: LimitsResponse) {
  const extended = mode === "extended-v1";
  const records = csvRecords(source.replace(/^\uFEFF/, ""));
  const columns = records.next().value || [];
  const names = extended ? columns : columns.map((name) => name.trim().toLowerCase());
  const required = ["service_id", "timestamp", "cpu_demand", ...(extended ? ["memory_demand_gib"] : [])];
  const indexes = required.map((name) => names.indexOf(name));
  const memoryIndex = names.indexOf("memory_demand_gib");
  const missingColumns = required.filter((_, i) => indexes[i] < 0);
  const problems: string[] = [];
  if (missingColumns.length) problems.push("Missing columns: " + missingColumns.join(", "));
  if (new Set(names).size !== names.length) problems.push("CSV requires unique column names.");
  const sample: string[][] = [];
  const byService = new Map<string, Set<string | number>>();
  const cpu = summary();
  const memory = summary();
  let observations = 0;
  let missing = 0;
  let invalid = 0;
  let duplicate = 0;
  let truncated = false;
  let invalidTimestamp = false;
  let timestampKind: string | undefined;
  let intervalConsistent = true;
  function add(stat: ReturnType<typeof summary>, text: string, requiredValue: boolean) {
    if (!text) {
      if (requiredValue) missing++;
      return;
    }
    const n = Number(text);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) ||
      !Number.isFinite(n * n) || n < 0 || (extended && n > MAX_RESOURCE_VALUE)) {
      invalid++;
      return;
    }
    stat.count++;
    stat.mean += (n - stat.mean) / stat.count;
    stat.min = Math.min(stat.min, n);
    stat.max = Math.max(stat.max, n);
  }
  for (const row of records) {
    if (row.length === 1 && !row[0]) continue;
    if (observations === MAX_OBSERVATIONS) { truncated = true; break; }
    observations++;
    if (sample.length < 5) sample.push(row.slice(0, columns.length).map((value) => value.slice(0, 120)));
    const id = row[indexes[0]]?.trim() ?? "";
    const label = row[indexes[1]]?.trim() ?? "";
    if (!id) missing++;
    if (!label) missing++;
    add(cpu, row[indexes[2]]?.trim() ?? "", true);
    if (memoryIndex >= 0) add(memory, row[memoryIndex]?.trim() ?? "", extended);
    if (row.length !== columns.length) missing++;
    if (!id || !label) continue;
    const parsed = timestamp(label);
    if (!parsed || (timestampKind && timestampKind !== parsed.kind)) invalidTimestamp = true;
    if (parsed) timestampKind ??= parsed.kind;
    const key = extended && parsed ? parsed.value : label;
    const entries = byService.get(id) ?? new Set<string | number>();
    if (entries.has(key)) duplicate++;
    entries.add(key);
    byService.set(id, entries);
  }
  const sizes = Array.from(byService.values(), (values) => values.size);
  const steps = sizes.length ? sizes.reduce((min, size) => Math.min(min, size)) : 0;
  let canonical: number[] | undefined;
  for (const series of byService.values()) {
    const grid = [...series].map((key) => typeof key === "number" ? key : timestamp(key)?.value ?? NaN).sort((a, b) => a - b);
    const expected = extended ? (timestampKind === "index" ? 1 : 300_000) : grid[1] - grid[0];
    if (grid.some((value, i) => i > 0 && value - grid[i - 1] !== expected) ||
      (extended && canonical && (canonical.length !== grid.length || grid.some((value, i) => value !== canonical![i])))) intervalConsistent = false;
    canonical ??= grid;
  }
  if (missing) problems.push(`${missing} missing required values or malformed cells.`);
  if (invalid) problems.push(`${invalid} invalid demand values.`);
  if (duplicate) problems.push(`${duplicate} duplicate observations.`);
  if (extended && (!intervalConsistent || invalidTimestamp)) problems.push("Extended mode requires one common consecutive grid of integer steps or five-minute timestamps with offsets.");
  const serviceCap = extended ? limits.extended_max_services : limits.max_services;
  const stepCap = extended ? limits.extended_max_steps : limits.max_steps;
  if (!serviceCap || !stepCap) problems.push("The selected mode is unavailable on this host.");
  else if (sizes.length < MIN_SERVICES || sizes.length > serviceCap || steps < MIN_STEPS || sizes.some((size) => size > stepCap)) {
    problems.push(`The selected mode requires ${MIN_SERVICES}–${serviceCap} services and ${MIN_STEPS}–${stepCap} steps.`);
  }
  if (truncated) problems.push("Preview reached its 100,000-observation limit.");
  return {
    columns: columns.map((value) => value.slice(0, 120)), sample, observations, services: sizes.length, steps, missing, invalid, duplicate,
    timestampStatus: invalidTimestamp ? "Some timestamps could not be interpreted as a common time format."
      : intervalConsistent ? "Regular observed intervals." : "Observed intervals are irregular.",
    cpu, memory, problems, truncated,
  };
}

export function sampleDataset(mode: ExperimentMode, limits: LimitsResponse) {
  const extended = mode === "extended-v1";
  const maxServices = extended ? limits.extended_max_services : limits.max_services;
  const maxSteps = extended ? limits.extended_max_steps : limits.max_steps;
  if (!maxServices || !maxSteps || maxServices < MIN_SERVICES || maxSteps < MIN_STEPS) return null;
  const rows = ["service_id,timestamp,cpu_demand" + (extended ? ",memory_demand_gib" : "")];
  for (let s = 0; s < MIN_SERVICES; s++) {
    for (let i = 0; i < MIN_STEPS; i++) {
      const cpu = 1 + s + 0.4 * Math.sin(i * 2 * Math.PI / 288) + 0.25 * Number((i + s * 3) % 83 < 3);
      rows.push(`service-${s + 1},${String(i).padStart(4, "0")},${cpu.toFixed(4)}${extended ? "," + (2 + s + cpu * 0.3).toFixed(4) : ""}`);
    }
  }
  const csv = rows.join("\r\n") + "\r\n";
  return csv.length <= limits.max_csv_bytes ? csv : null;
}
