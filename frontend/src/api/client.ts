import {
  LimitsResponse,
  SavedRun,
  ExperimentMode,
  ExperimentResult,
  SyntheticConfiguration,
} from "../types/api";

export class ApiError extends Error {
  public status: number;
  public retryAfter?: number;

  constructor(message: string, status: number, retryAfter?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

interface RunReceipt {
  completion: "receipt";
  saved: true;
  run_id: string;
}

type SimulationReply = ExperimentResult | RunReceipt;
const UUID4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class RunDeliveryError extends Error {
  constructor(message: string, public readonly runId?: string) {
    super(message);
    this.name = "RunDeliveryError";
  }
}

function withDeadline<T>(
  milliseconds: number,
  work: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) abort();
  parent?.addEventListener("abort", abort, { once: true });
  const timer = globalThis.setTimeout(abort, milliseconds);
  return Promise.resolve().then(() => work(controller.signal)).finally(() => {
    globalThis.clearTimeout(timer);
    parent?.removeEventListener("abort", abort);
  });
}

async function receiveSimulation(
  submit: (signal: AbortSignal) => Promise<SimulationReply>,
  signal?: AbortSignal,
): Promise<ExperimentResult> {
  let response: SimulationReply;
  try {
    response = await withDeadline(60_000, submit, signal);
    if (!response || typeof response !== "object") throw new Error("Invalid response");
  } catch (err) {
    if (err instanceof ApiError && err.status >= 400 && err.status < 499 && err.status !== 408) throw err;
    throw new RunDeliveryError(signal?.aborted
      ? "Request cancelled. A result may have been saved before cancellation."
      : "The simulation response could not be confirmed. Check for a saved result before starting another run.");
  }
  if (!("completion" in response)) return response;
  if (response.completion !== "receipt" || response.saved !== true || !UUID4.test(response.run_id)) {
    throw new RunDeliveryError("The save receipt could not be confirmed. Check for a saved result.");
  }

  try {
    const run = await withDeadline(10_000, (readSignal) => getRun(response.run_id, readSignal), signal);
    if (run.id !== response.run_id || run.status !== "ok" || !run.result) {
      throw new Error("Missing saved evaluation");
    }
    return { ...run.result, saved: true, run_id: run.id };
  } catch {
    throw new RunDeliveryError("The run was saved. Open it in History to load the results.", response.run_id);
  }
}

export async function lookupSimulation(key: string, signal: AbortSignal): Promise<string | null> {
  return withDeadline(10_000, async (readSignal) => {
    const response = await fetch(`/api/runs/recovery/${encodeURIComponent(key)}`, { signal: readSignal });
    if (response.status === 404) return null;
    const receipt = await handleResponse<RunReceipt>(response);
    if (receipt.completion !== "receipt" || receipt.saved !== true || !UUID4.test(receipt.run_id)) {
      throw new Error("Invalid recovery response");
    }
    return receipt.run_id;
  }, signal);
}

async function handleResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json();
      if (Array.isArray(body.detail)) {
        detail = body.detail
          .map((issue: { msg?: string }) => issue.msg)
          .filter(Boolean)
          .join(". ");
      } else {
        detail = body.detail || body.message || "";
      }
    } catch {
      // response was not JSON
    }

    if (res.status === 401) {
      throw new ApiError(
        detail || "Proxy key missing or authentication failed.",
        401,
      );
    }
    if (res.status === 422) {
      throw new ApiError(
        detail || "Invalid input parameters. Please check your inputs.",
        422,
      );
    }
    if (res.status === 429) {
      const retryAfterHeader = res.headers.get("Retry-After");
      const retryAfter = retryAfterHeader
        ? parseInt(retryAfterHeader, 10)
        : undefined;
      const msg = retryAfter
        ? `Rate limit exceeded. Try again in ${retryAfter}s.`
        : "Rate limit exceeded. Please wait a moment.";
      throw new ApiError(detail || msg, 429, retryAfter);
    }
    if (res.status === 504) {
      throw new ApiError(
        detail || "The request timed out. Try a smaller workload once the backend is ready.",
        504,
      );
    }
    if (res.status === 502 || res.status === 503) {
      const retryAfter = Number(res.headers.get("Retry-After")) || undefined;
      throw new ApiError(
        retryAfter && detail
          ? detail
          : "The backend may be starting. Wait a moment and try again.",
        res.status,
        retryAfter,
      );
    }

    throw new ApiError(
      detail || `Request failed with status ${res.status}`,
      res.status,
    );
  }

  return (await res.json()) as T;
}

export async function getLimits(): Promise<LimitsResponse> {
  try {
    const res = await fetch("/api/limits", {
      headers: { Accept: "application/json" },
    });
    return await handleResponse<LimitsResponse>(res);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("Backend unavailable", 0);
  }
}

export async function runSimulation(
  payload: SyntheticConfiguration,
  signal?: AbortSignal,
  operationKey?: string,
): Promise<ExperimentResult> {
  return receiveSimulation(async (requestSignal) => {
    const res = await fetch("/api/simulate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(operationKey ? { "Idempotency-Key": operationKey, "X-CloudPilot-Response": "receipt" } : {}),
      },
      body: JSON.stringify(payload),
      signal: requestSignal,
    });
    return handleResponse<SimulationReply>(res);
  }, signal);
}

export function runSimulationCsv(
  file: File,
  targetViolation: number,
  signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
  mode: ExperimentMode = "cpu-only",
  operationKey?: string,
): Promise<ExperimentResult> {
  // Fetch does not expose upload byte counts. XHR uses the same same-origin proxy
  // and browser-managed cookie as the other experiment calls.
  return receiveSimulation((requestSignal) => new Promise<SimulationReply>((resolve, reject) => {
    const cancelled = () =>
      reject(
        new ApiError(
          "Request cancelled. Check History if the run finished before cancellation.",
          499,
        ),
      );
    if (requestSignal.aborted) {
      cancelled();
      return;
    }
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    requestSignal.addEventListener("abort", abort, { once: true });
    request.onloadend = () => requestSignal.removeEventListener("abort", abort);
    request.onabort = cancelled;
    request.onerror = () => reject(new ApiError("Backend unavailable", 0));
    request.ontimeout = () =>
      reject(new ApiError("Upload request timed out.", 504));
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0)
        onProgress?.(event.loaded / event.total);
    };
    request.upload.onload = () => onProgress?.(1);
    request.onload = () => {
      const retryAfter = request.getResponseHeader("Retry-After");
      const response = new Response(request.responseText, {
        status: request.status,
        headers: retryAfter ? { "Retry-After": retryAfter } : {},
      });
      handleResponse<SimulationReply>(response).then(resolve, reject);
    };

    request.open("POST", "/api/simulate/csv");
    request.setRequestHeader("Accept", "application/json");
    if (operationKey) {
      request.setRequestHeader("Idempotency-Key", operationKey);
      request.setRequestHeader("X-CloudPilot-Response", "receipt");
    }
    const formData = new FormData();
    formData.append("file", file);
    formData.append("target_violation", targetViolation.toString());
    if (mode === "extended-v1") formData.append("mode", mode);
    request.send(formData);
  }), signal);
}

export async function validateSimulationCsv(file: File, mode: ExperimentMode, signal: AbortSignal) {
  const body = new FormData();
  body.append("file", file);
  body.append("mode", mode);
  body.append("preview", "true");
  const response = await fetch("/api/simulate/csv", { method: "POST", body, signal });
  return handleResponse<{ compatible: true; n_services: number; n_steps: number }>(response);
}

export async function getRuns(
  limit: number = 10,
  offset: number = 0,
): Promise<SavedRun[]> {
  try {
    const res = await fetch(`/api/runs?limit=${limit}&offset=${offset}`, {
      headers: { Accept: "application/json" },
    });
    return await handleResponse<SavedRun[]>(res);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("Backend unavailable", 0);
  }
}

export async function getRun(id: string, signal?: AbortSignal): Promise<SavedRun> {
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(id)}`, {
      headers: { Accept: "application/json" },
      signal,
    });
    return await handleResponse<SavedRun>(res);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("Backend unavailable", 0);
  }
}

export async function deleteRun(id: string): Promise<{ deleted: boolean }> {
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { Accept: "application/json" },
    });
    return await handleResponse<{ deleted: boolean }>(res);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("Backend unavailable", 0);
  }
}
