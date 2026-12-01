import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SavedAnalysisPage } from "../pages/ComparePage";
import { SensitivityPage } from "../pages/SensitivityPage";
import { previewDataset, sampleDataset } from "../pages/datasetPreview";
import { incompatibility, metricDelta, metricsFor, recommend } from "../pages/experimentAnalysis";
import { sensitivityConfigurations } from "../pages/sensitivitySettings";
import { balanced, syntheticConfiguration } from "../pages/generatorSettings";
import type { ExtendedResponse, LimitsResponse, MethodMetrics, SavedRun, SimulationResponse } from "../types/api";

const limits: LimitsResponse = {
  max_services: 20, max_steps: 1000, max_csv_bytes: 5242880, timeout_seconds: 42,
  history_limit: 50, extended_max_services: 3, extended_max_steps: 482,
};
const params = { seed: 42, n_services: 3, n_steps: 482, target_violation: 0.01 };
const method = (save: number, test: number, val = 0.005): MethodMetrics => ({
  margin_value: 1, margin_type: "multiplicative", is_feasible: true, violation_rate: 0.25,
  savings: test, utilization: 0.65, wastage: 0.35, rmse: 1,
  validation: { violation_rate: val, savings: save },
});
const split = {
  comparator: "static", comparator_is_feasible: true,
  methods: { static: method(0, 0), efficient: method(0.3, -0.2), misleading: method(0.1, 0.95) },
};
const hypothesis = { hypothesis: "", verdict: "SUPPORTED", estimate: 0, ci_lower: 0, ci_upper: 0, p_value: 1 };
const cpu: SimulationResponse = {
  disclaimer: "", execution_time_seconds: 2, parameters: params,
  time_split: { ...split, h1: hypothesis }, service_split: { ...split, h2: hypothesis },
  h3: { hypothesis: "", verdict: "SUPPORTED", test_violation_time: 0, test_violation_service: 0, threshold: 0.01 },
};
const extendedSplit = {
  cpu: split, memory: split, offered_tasks: 5, offered_tasks_sha256: "example",
  policies: Object.fromEntries(Object.keys(split.methods).map((name) => [
    name, {
      jointly_feasible: name !== "efficient",
      validation_joint_violation_rate: name === "efficient" ? 0.02 : 0.005,
      test_joint_violation_rate: 0.5, tasks: null,
    },
  ])),
};
const extended: ExtendedResponse = {
  mode: "extended-v1", execution_time_seconds: 3, parameters: params,
  time_split: extendedSplit, service_split: extendedSplit,
};
const run = (index: number, result: SavedRun["result"] = cpu): SavedRun => ({
  id: `0000000${index}-dcaf-4020-9beb-6afe8acfd369`, created_at: "2026-01-01T00:00:00Z", source: "simulated",
  params: { ...params, mode: result?.mode }, status: "ok", duration_ms: 2000, error: null, result,
});

afterEach(() => vi.unstubAllGlobals());

describe("Phase 3 exploratory analysis", () => {
  it("reports invalid CPU CSV structure and the maximum observations per service", () => {
    const limits = {
      max_services: 4, max_steps: 482, max_csv_bytes: 5 * 1024 * 1024,
      timeout_seconds: 42, history_limit: 50,
    };
    const valid = sampleDataset("cpu-only", limits)!;
    const extendedService = valid + "service-1,0482,1";
    expect(previewDataset(extendedService, "cpu-only", limits).problems)
      .toContainEqual(expect.stringMatching(/482 steps/));
    const duplicates = "service_id,timestamp,cpu_demand, CPU_DEMAND\nx,0,1,1";
    expect(previewDataset(duplicates, "cpu-only", limits).problems)
      .toContain("CSV requires unique column names.");
    const invalid = "service_id,timestamp,cpu_demand\nx,0,1e200\nx,1,1,extra";
    expect(previewDataset(invalid, "cpu-only", limits).problems).toEqual(expect.arrayContaining([
      expect.stringMatching(/malformed cells/), expect.stringMatching(/invalid demand/),
    ]));
    expect(() => previewDataset(Array(129).fill("column").join(","), "cpu-only", limits))
      .toThrow(/128 columns/);
  });

  it("loads full details for selected visitor records and switches the chart partition", async () => {
    const first = run(1);
    const second = run(2, extended);
    const fetch = vi.fn(async (path: string) => ({
      ok: true,
      json: async () => path.includes("?") ? [first, second].map((row) => ({ ...row, result: null })) :
        path.endsWith(first.id) ? first : second,
    }));
    vi.stubGlobal("fetch", fetch);
    render(<MemoryRouter><SavedAnalysisPage /></MemoryRouter>);
    await screen.findAllByRole("option", { name: /00000001/ });
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Experiment 1"), { target: { value: first.id } });
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Experiment 2"), { target: { value: second.id } });
    expect(await screen.findByText(/Different experiment protocols/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Export comparison JSON" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Evaluation partition"), { target: { value: "service_split" } });
    expect(screen.getByLabelText("Evaluation partition")).toHaveValue("service_split");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("withholds differences for missing metrics or incompatible workloads", () => {
    expect(incompatibility(run(1), run(2, extended))).toContain("protocol");
    expect(incompatibility(run(1), { ...run(2), source: "csv" })).toContain("uploaded");
    const rows = metricsFor([cpu, extended], "time_split", "efficient");
    const memory = rows.find((row) => row.label === "Memory capacity savings")!;
    expect(memory.values).toEqual([null, -0.2]);
    expect(metricDelta(memory, 1, true)).toBeNull();
    expect(metricDelta({ label: "", unit: "%", values: [0.09, 0.11] }, 1, true)).toBeCloseTo(2);
    expect(metricDelta({ label: "", unit: "%", values: [0.09, 0.11] }, 1, false)).toBeNull();
  });

  it("ranks using validation savings only and requires joint feasibility", () => {
    expect(recommend(cpu, "time_split").method).toBe("efficient");
    expect(recommend(extended, "time_split").method).toBe("misleading");
    const infeasible = { ...cpu, parameters: { ...params, target_violation: 0 } };
    expect(recommend(infeasible, "time_split")).toEqual({ hasValidation: true, method: null });
  });

  it("limits sweeps and preserves saved configuration for reruns", () => {
    expect(() => sensitivityConfigurations(params, "seed", "1,2,3,4")).toThrow();
    expect(() => sensitivityConfigurations(params, "seed", "1,1")).toThrow();
    expect(sensitivityConfigurations(params, "intensity", "1,2").map((job) => job.generator_settings?.intensity)).toEqual([1, 2]);
    expect(sensitivityConfigurations(params, "seed", "7,42").map((job) => job.generator_settings)).toEqual([undefined, undefined]);
    expect(syntheticConfiguration({ ...run(1), source: "csv" })).toBeNull();
    expect(syntheticConfiguration({ ...run(1), params: { ...params, generator_version: "custom-v1", generator_settings: balanced } })?.generator_settings).toEqual(balanced);
  });

  it("creates compatible samples and reports missing, invalid and duplicate observations", () => {
    for (const mode of ["cpu-only", "extended-v1"] as const) {
      const preview = previewDataset(sampleDataset(mode, limits)!, mode, limits);
      expect(preview.problems).toEqual([]);
      expect([preview.services, preview.steps]).toEqual([3, 482]);
    }
    const preview = previewDataset(
      "service_id,timestamp,cpu_demand,memory_demand_gib\r\n\"api,one\",0,0.2,2\r\n\"api,one\",0,nope,\r\n",
      "extended-v1", limits,
    );
    expect([preview.missing, preview.invalid, preview.duplicate]).toEqual([1, 1, 1]);
    expect(preview.sample[0][0]).toBe("api,one");
    expect(preview.cpu.mean).toBeCloseTo(0.2);
  });

  it("shows a retry state if one selected visitor record is inaccessible", async () => {
    const first = run(1);
    const second = run(2);
    const fetch = vi.fn(async (path: string) => path.endsWith(second.id)
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(path.includes("?") ? [{ ...first, result: null }] : first)));
    vi.stubGlobal("fetch", fetch);
    render(<MemoryRouter initialEntries={[`/compare?run=${first.id}&run=${second.id}`]}><SavedAnalysisPage /></MemoryRouter>);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load all selected results");
    fireEvent.click(screen.getByRole("button", { name: "Retry results" }));
    await waitFor(() => expect(fetch.mock.calls.filter(([path]) => path.endsWith(second.id))).toHaveLength(2));
  });

  it("waits for each simulation and retains completed results after cancellation", async () => {
    const baseline = run(1);
    let finishFirst!: (response: Response) => void;
    let calls = 0;
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (path === "/api/simulate") {
        calls++;
        if (calls === 1) return new Promise<Response>((resolve) => { finishFirst = resolve; });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      const data = path === "/api/limits" ? limits : path.includes("?") ? [{ ...baseline, result: null }] : baseline;
      return Promise.resolve(new Response(JSON.stringify(data)));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MemoryRouter><SensitivityPage /></MemoryRouter>);
    const baselineGroup = screen.getByRole("group", { name: "Baseline and factor" });
    fireEvent.change(await within(baselineGroup).findByLabelText("Experiment 1"), { target: { value: baseline.id } });
    fireEvent.click(screen.getByRole("button", { name: "Run sweep" }));
    await screen.findByText("Running 1 of 2…");
    expect(calls).toBe(1);
    finishFirst(new Response(JSON.stringify({ ...cpu, saved: true, run_id: run(2).id })));
    await screen.findByText("Running 2 of 2…");
    expect(calls).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Cancel sweep" }));
    expect(await screen.findByText(/Cancelled after 1 completed/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Open saved result" })).toHaveAttribute("href", `/history/${run(2).id}`);
  });
});
