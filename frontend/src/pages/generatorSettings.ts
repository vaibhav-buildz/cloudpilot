import type { GeneratorSettings, SavedRun, SyntheticConfiguration } from "../types/api";

type Field = [keyof GeneratorSettings, string, number, number, number, number];
export const generatorFields: Field[] = [
  ["intensity", "Workload intensity (×)", 0.25, 2, 0.05, 1],
  ["daily_seasonality", "Daily seasonality (×)", 0, 2, 0.05, 1],
  ["weekly_seasonality", "Weekly seasonality (×)", 0, 2, 0.05, 1],
  ["burst_probability", "Burst probability per interval", 0, 0.1, 0.001, 0.01],
  ["burst_magnitude", "Burst magnitude (× base demand)", 0, 5, 0.1, 2.5],
  ["burst_duration", "Burst duration (intervals)", 1, 12, 1, 4],
  ["variability", "Demand variability (×)", 0, 2, 0.05, 1],
  ["trend", "End-to-end demand trend (fraction)", -0.5, 1, 0.05, 0],
  ["hard_service_fraction", "Hard-service fraction", 0, 1, 0.05, 0.3],
  ["memory_pressure", "Memory pressure (×)", 0.25, 2, 0.05, 1],
];

export const balanced = Object.fromEntries(
  generatorFields.map(([key, , , , , value]) => [key, value]),
) as unknown as GeneratorSettings;

export const generatorPresets: Record<string, Partial<GeneratorSettings>> = {
  Balanced: {},
  "Steady demand": { variability: 0.3, burst_probability: 0.001, daily_seasonality: 0.4 },
  "Bursty traffic": { burst_probability: 0.04, burst_magnitude: 4, burst_duration: 6 },
  "High variability": { variability: 1.8, daily_seasonality: 1.5 },
  "Gradual growth": { trend: 0.5 },
  "Memory-intensive workload": { memory_pressure: 1.7 },
};

export function validateGenerator(settings: GeneratorSettings): string | undefined {
  return generatorFields.find(([key, , min, max, step]) => {
    const n = settings[key];
    return !Number.isFinite(n) || n < min || n > max || (step === 1 && !Number.isInteger(n));
  })?.[1];
}

export function syntheticConfiguration(run: SavedRun): SyntheticConfiguration | null {
  if (run.source !== "simulated") return null;
  const { n_services, n_steps, seed, target_violation, mode, generator_settings, generator_version } =
    run.params;
  if (
    n_services == null || n_steps == null || seed == null || target_violation == null ||
    !Number.isSafeInteger(seed) || seed < 0 ||
    (generator_settings && (generator_version !== "custom-v1" || validateGenerator(generator_settings)))
  ) return null;
  return { n_services, n_steps, seed, target_violation, mode, generator_settings };
}
