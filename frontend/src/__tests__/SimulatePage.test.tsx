import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SimulatePage } from "../pages/SimulatePage";

describe("SimulatePage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("loads limits and applies presets correctly", async () => {
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/limits") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              max_services: 40,
              max_steps: 800,
              max_csv_bytes: 5242880,
              timeout_seconds: 60,
              history_limit: 100,
            }),
        });
      }
      return Promise.reject(new Error("Unknown route"));
    });

    render(
      <BrowserRouter>
        <SimulatePage />
      </BrowserRouter>
    );

    expect(screen.getByRole("heading", { name: "Simulation" })).toBeInTheDocument();

    // Wait for limits to load
    await waitFor(() => {
      expect(
        screen.getByText(/3–40 independent services/i)
      ).toBeInTheDocument();
    });

    // Click Small Preset
    const smallBtn = screen.getByRole("button", {
      name: /Small.*5 services.*600 steps/i,
    });
    fireEvent.click(smallBtn);

    const servicesInput = screen.getByLabelText(/Number of Services/i) as HTMLInputElement;
    const stepsInput = screen.getByLabelText(/Time Steps/i) as HTMLInputElement;

    expect(servicesInput.value).toBe("5");
    expect(stepsInput.value).toBe("600");

    // Click Medium Preset
    const mediumBtn = screen.getByRole("button", {
      name: /Medium.*20 services.*800 steps/i,
    });
    fireEvent.click(mediumBtn);
    expect(servicesInput.value).toBe("20");
    // Capped by limits.max_steps (800)
    expect(stepsInput.value).toBe("800");
  });

  it("validates input fields against caps before submitting", async () => {
    render(
      <BrowserRouter>
        <SimulatePage />
      </BrowserRouter>
    );

    const servicesInput = screen.getByLabelText(/Number of Services/i);
    fireEvent.change(servicesInput, { target: { value: "9999" } });

    const submitBtn = screen.getByRole("button", { name: /^Run Simulation$/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(
        screen.getByText(/Services count must be between 3 and/i)
      ).toBeInTheDocument();
    });

    fireEvent.change(servicesInput, { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText(/Time Steps/i), { target: { value: "481" } });
    fireEvent.click(submitBtn);
    expect(screen.getByText(/Steps count must be between 482 and/i)).toBeInTheDocument();
  });

  it("uses advertised extended limits for the defaults, preset, and request", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url === "/api/limits") {
        return {
          ok: true,
          json: async () => ({
            max_services: 20,
            max_steps: 1000,
            max_csv_bytes: 5242880,
            timeout_seconds: 42,
            history_limit: 50,
            extended_max_services: 3,
            extended_max_steps: 482,
          }),
        };
      }
      throw new Error("Stop after recording the submitted request");
    });
    global.fetch = fetchMock;

    render(<BrowserRouter><SimulatePage /></BrowserRouter>);
    await screen.findByRole("option", { name: /extended CPU/i });
    expect(screen.getByText(/Hosted extended-v1 limit: 3 services × 482 steps/i)).toBeVisible();
    expect(screen.getByRole("link", { name: /run extended workloads offline/i }))
      .toHaveAttribute("href", expect.stringContaining("extended_protocol.md"));

    fireEvent.change(screen.getByRole("combobox", { name: /experiment mode/i }), {
      target: { value: "extended-v1" },
    });
    const services = screen.getByLabelText(/number of services/i);
    const steps = screen.getByLabelText(/time steps/i);
    expect(services).toHaveValue(3);
    expect(steps).toHaveValue(482);

    const submit = screen.getByRole("button", { name: /^run simulation$/i });
    fireEvent.change(steps, { target: { value: "600" } });
    fireEvent.click(submit);
    expect(screen.getByText(/Steps count must be between 482 and 482/i)).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Hosted.*3 services.*482 steps/i }));
    expect(steps).toHaveValue(482);
    fireEvent.click(submit);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/simulate",
      expect.objectContaining({
        body: JSON.stringify({
          n_services: 3, n_steps: 482, seed: 42, target_violation: 0.01, mode: "extended-v1",
        }),
      }),
    ));
    await screen.findByRole("alert");
  });
});
