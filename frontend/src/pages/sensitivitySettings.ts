import type { SyntheticConfiguration } from "../types/api";
import { balanced, generatorFields } from "./generatorSettings";
import { TARGET_MAX, TARGET_MIN } from "./useExperiment";

export type Axis = "target_violation" | "seed" | "intensity" | "burst_probability";

export function sensitivityConfigurations(base: SyntheticConfiguration, axis: Axis, raw: string) {
  const parts = raw.split(",").map((part) => part.trim());
  const values = parts.map(Number);
  const field = generatorFields.find(([name]) => name === axis);
  const min = axis === "seed" ? 0 : field?.[2] ?? TARGET_MIN;
  const max = axis === "seed" ? Number.MAX_SAFE_INTEGER : field?.[3] ?? TARGET_MAX;
  if (values.length < 2 || values.length > 3 || new Set(values).size !== values.length ||
    values.some((value, index) => !parts[index] || !Number.isFinite(value) || value < min ||
      value > max || (axis === "seed" && !Number.isSafeInteger(value)))) {
    throw new Error(`Enter two or three distinct values between ${min} and ${max}${axis === "seed" ? " using whole numbers" : ""}.`);
  }
  return values.map((value): SyntheticConfiguration => {
    if (axis === "seed" || axis === "target_violation") return { ...base, [axis]: value };
    return { ...base, generator_settings: { ...balanced, ...base.generator_settings, [axis]: value } };
  });
}
