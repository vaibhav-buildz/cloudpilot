import type { ExperimentResult, MethodMetrics, SavedRun } from "../types/api";

export type Partition = "time_split" | "service_split";
export type Resource = "cpu" | "memory";

export function resourceMetrics(result: ExperimentResult, partition: Partition, resource: Resource) {
  if (result.mode === "extended-v1") return result[partition][resource]?.methods ?? {};
  return resource === "cpu" ? result[partition]?.methods ?? {} : {};
}

export function recommend(result: ExperimentResult, partition: Partition) {
  const cpu = resourceMetrics(result, partition, "cpu");
  const memory = resourceMetrics(result, partition, "memory");
  const extended = result.mode === "extended-v1";
  const target = result.parameters.target_violation;
  const hasValidation = Object.values(cpu).some((metrics) => metrics.validation);
  const eligible = (name: string) => {
    const passes = (metrics?: MethodMetrics) => metrics?.is_feasible &&
      metrics.validation && metrics.validation.violation_rate <= target;
    if (!passes(cpu[name])) return false;
    if (!extended) return true;
    const policy = result[partition].policies[name];
    return Boolean(passes(memory[name]) && policy?.jointly_feasible &&
      policy.validation_joint_violation_rate != null &&
      policy.validation_joint_violation_rate <= target);
  };
  function score(name: string) {
    const cpuSavings = cpu[name].validation!.savings;
    return extended ? (cpuSavings + memory[name].validation!.savings) / 2 : cpuSavings;
  }
  const selected = Object.keys(cpu).filter((name) => name !== "static" && eligible(name))
    .sort((left, right) => score(right) - score(left) || left.localeCompare(right))[0];
  if (!selected) return { method: eligible("static") ? "static" : null, hasValidation };
  return { method: selected, hasValidation };
}

export interface MetricRow {
  label: string;
  unit: string;
  values: (number | null)[];
}

function observed(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function metricsFor(results: ExperimentResult[], partition: Partition, method: string): MetricRow[] {
  const rows: MetricRow[] = [];
  for (const resource of ["cpu", "memory"] as const) {
    if (resource === "memory" && !results.some((result) => result.mode === "extended-v1")) continue;
    const prefix = resource === "cpu" ? "CPU" : "Memory";
    const unit = resource === "cpu" ? "cores" : "GiB";
    const append = (label: string, unitLabel: string, measure: (metrics: MethodMetrics) => number | null | undefined) => {
      rows.push({
        label: prefix + " " + label,
        unit: unitLabel,
        values: results.map((result) => {
          const metrics = resourceMetrics(result, partition, resource)[method];
          return metrics ? observed(measure(metrics)) : null;
        }),
      });
    };
    append("MAE", unit, (m) => method === "static" ? null : m.mae);
    append("MSE", unit + "²", (m) => method === "static" ? null : m.mse);
    append("RMSE", unit, (m) => method === "static" ? null : m.rmse);
    append("capacity savings", "%", (m) => m.is_feasible ? m.savings : null);
    append("demand / capacity", "%", (m) => m.is_feasible ? m.utilization : null);
    append("wastage", "%", (m) => m.is_feasible ? m.wastage : null);
    append("allocation violation", "%", (m) => m.is_feasible || method === "static" ? m.violation_rate : null);
    rows.push({
      label: prefix + " mean sampled allocation",
      unit,
      values: results.map((result) => {
        const split = result[partition];
        const view = result.mode === "extended-v1" ? result[partition][resource] : resource === "cpu" ? split : undefined;
        const traces = view && "traces" in view ? view.traces : undefined;
        const samples = traces?.flatMap((trace) => trace.methods[method]?.allocated ?? []);
        return samples?.length ? samples.reduce((sum, value) => sum + value, 0) / samples.length : null;
      }),
    });
  }
  if (results.some((result) => result.mode === "extended-v1")) {
    type Policy = import("../types/api").ExtendedSplit["policies"][string];
    const add = (label: string, unit: string, measure: (policy: Policy) => number | null | undefined) => {
      rows.push({
        label,
        unit,
        values: results.map((result) => {
          const policy = result.mode === "extended-v1" ? result[partition].policies[method] : undefined;
          return policy ? observed(measure(policy)) : null;
        }),
      });
    };
    add("Joint test violation", "%", (p) => p.test_joint_violation_rate);
    add("Task response mean", "s", (p) => p.tasks?.timing_seconds.response.mean);
    add("Task response p95", "s", (p) => p.tasks?.timing_seconds.response.p95);
    add("Task completion", "%", (p) => p.tasks?.completion_rate);
    add("Completed tasks", "tasks", (p) => p.tasks?.completed);
    add("Unfinished tasks", "tasks", (p) => p.tasks?.unfinished);
    add("Throughput", "tasks/s", (p) => p.tasks?.throughput_per_second);
    add("Peak queue backlog", "tasks", (p) => p.tasks?.peak_backlog);
    add("Final queue backlog", "tasks", (p) => p.tasks?.final_backlog);
    add("Scheduler CPU consumption", "%", (p) => p.tasks?.scheduler_utilization?.cpu_fraction);
    add("Scheduler memory consumption", "%", (p) => p.tasks?.scheduler_utilization?.memory_fraction);
    add("CPU consumed", "core-seconds", (p) => p.tasks?.scheduler_utilization?.cpu_core_seconds);
    add("Memory consumed", "GiB-seconds", (p) => p.tasks?.scheduler_utilization?.memory_gib_seconds);
  }
  return rows;
}

export function incompatibility(first: SavedRun, second: SavedRun) {
  const mode = (run: SavedRun) => run.result?.mode ?? run.params.mode ?? "cpu-only";
  const params = (run: SavedRun) => run.result?.parameters ?? run.params;
  if (mode(first) !== mode(second)) return "Different experiment protocols.";
  if (first.source !== "simulated" || second.source !== "simulated") {
    return "Identical workload data cannot be confirmed for uploaded traces.";
  }
  const left = params(first);
  const right = params(second);
  if (left.seed !== right.seed || left.n_services !== right.n_services || left.n_steps !== right.n_steps ||
      left.generator_version !== right.generator_version ||
      JSON.stringify(Object.entries(left.generator_settings ?? {}).sort()) !==
      JSON.stringify(Object.entries(right.generator_settings ?? {}).sort())) {
    return "Different synthetic workloads or generator settings.";
  }
  return null;
}

export function metricDelta(row: MetricRow, index: number, comparable: boolean) {
  const base = row.values[0];
  const value = row.values[index];
  if (!comparable || index === 0 || base == null || value == null) return null;
  return (value - base) * (row.unit === "%" ? 100 : 1);
}
