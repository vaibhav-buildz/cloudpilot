import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { runSimulation } from "../api/client";
import { SimulatePage } from "../pages/SimulatePage";

const key = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const receipt = { completion: "receipt", saved: true, run_id: runId };
const params = { n_services: 3, n_steps: 482, seed: 42, target_violation: 0.01 };
const limits = { max_services: 20, max_steps: 600, max_csv_bytes: 5242880, timeout_seconds: 42, history_limit: 50 };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it("reads a compact save receipt using one POST and one GET", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(reply(receipt))
    .mockResolvedValueOnce(reply({ id: runId, status: "ok", result: { parameters: params } }));
  vi.stubGlobal("fetch", fetch);
  expect(await runSimulation(params, undefined, key)).toEqual({ parameters: params, saved: true, run_id: runId });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/simulate", `/api/runs/${runId}`]);
  expect(fetch.mock.calls[0][1].headers["Idempotency-Key"]).toBe(key);
});

it("keeps the known saved ID when detail delivery fails", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(receipt)).mockRejectedValueOnce(new TypeError("offline"));
  vi.stubGlobal("fetch", fetch);
  await expect(runSimulation(params, undefined, key)).rejects.toMatchObject({ name: "RunDeliveryError", runId });
  expect(fetch.mock.calls.filter(([url]) => url === "/api/simulate")).toHaveLength(1);
});

it("recovers an ambiguous response after reload without making another simulation request", async () => {
  let submittedKey = "";
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/limits") return reply(limits);
    if (url === "/api/simulate") {
      submittedKey = (options?.headers as Record<string, string>)["Idempotency-Key"];
      throw new TypeError("Connection closed");
    }
    if (url === `/api/runs/recovery/${submittedKey}`) return reply(receipt);
    throw new Error("Unexpected URL");
  });
  vi.stubGlobal("fetch", fetch);
  const page = render(<MemoryRouter><SimulatePage /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "Run simulation" }));
  expect(await screen.findByRole("button", { name: "Check for saved result" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Run simulation" })).toBeDisabled();
  expect(submittedKey).toMatch(/^[-a-f0-9]{36}$/);
  page.unmount();

  render(<MemoryRouter><SimulatePage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: "Check for saved result" }));
  expect(await screen.findByRole("link", { name: "Open saved result" })).toHaveAttribute("href", `/history/${runId}`);
  expect(fetch.mock.calls.filter(([url]) => url === "/api/simulate")).toHaveLength(1);
});

it("leaves a missing recovery lookup unconfirmed", async () => {
  sessionStorage.setItem("cloudpilot:pending:simulation", JSON.stringify({ key }));
  const fetch = vi.fn(async (url: string) => url.includes("/recovery/") ? reply({}, 404) : reply(limits));
  vi.stubGlobal("fetch", fetch);
  render(<MemoryRouter><SimulatePage /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "Check for saved result" }));
  expect(await screen.findByRole("status")).toHaveTextContent("No saved result is visible yet");
  expect(screen.getByRole("button", { name: "Run simulation" })).toBeDisabled();
  expect(fetch.mock.calls.some(([url]) => url === "/api/simulate")).toBe(false);
});
