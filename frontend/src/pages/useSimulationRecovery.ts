import { useEffect, useRef, useState } from "react";
import { lookupSimulation } from "../api/client";

interface PendingRun {
  key: string;
  runId?: string;
}

const uuid4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function readPending(storageKey: string): PendingRun | null {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey) ?? "null") as PendingRun | null;
    if (data && uuid4.test(data.key) && (!data.runId || uuid4.test(data.runId))) return data;
  } catch {
    // Recovery remains available in memory when browser storage is unavailable.
  }
  return null;
}

export function useSimulationRecovery(workflow: "simulation" | "csv" | "sensitivity") {
  const storageKey = `cloudpilot:pending:${workflow}`;
  const [pending, setPending] = useState(() => readPending(storageKey));
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const lookup = useRef<AbortController | null>(null);
  const tracked = useRef(pending);
  useEffect(() => () => lookup.current?.abort(), []);

  function save(next: PendingRun | null) {
    tracked.current = next;
    setPending(next);
    try {
      if (next) sessionStorage.setItem(storageKey, JSON.stringify(next));
      else sessionStorage.removeItem(storageKey);
    } catch {
      // The active page still keeps the correlation key.
    }
  }

  function reset() {
    lookup.current?.abort();
    lookup.current = null;
    setChecking(false);
    setNotice("");
    save(null);
  }

  function begin() {
    const key = crypto.randomUUID();
    save({ key });
    return key;
  }

  function markSaved(runId: string) {
    if (tracked.current) save({ ...tracked.current, runId });
  }

  async function check() {
    const active = tracked.current;
    if (!active || lookup.current) return;
    const controller = new AbortController();
    lookup.current = controller;
    setChecking(true);
    setNotice("");
    try {
      const runId = await lookupSimulation(active.key, controller.signal);
      if (controller.signal.aborted) return;
      if (runId) markSaved(runId);
      else setNotice("No saved result is visible yet. You can check again or review History.");
    } catch {
      if (!controller.signal.aborted) {
        setNotice("The saved-result lookup could not be completed. Try checking again.");
      }
    } finally {
      if (lookup.current === controller) {
        lookup.current = null;
        setChecking(false);
      }
    }
  }

  return { pending, checking, notice, begin, reset, markSaved, check };
}
