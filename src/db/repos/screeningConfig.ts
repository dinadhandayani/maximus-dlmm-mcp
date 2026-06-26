import type { Database } from "better-sqlite3";
import { DEFAULT_SCREENING_CONFIG, type ScreeningConfig } from "../../screening/types.js";

/** Screening filter config lives in the same `config` table as RuntimeConfig but
 *  under a `screening.` key prefix so the two never collide. */
const PREFIX = "screening.";

/** Keys that accept `number | null`. */
const NULLABLE_KEYS = new Set<keyof ScreeningConfig>([
  "maxTvl",
  "minTokenAgeHours",
  "maxTokenAgeHours",
]);

/** Keys that hold a string. */
const STRING_KEYS = new Set<keyof ScreeningConfig>(["timeframe", "category"]);

/** Keys that hold a string array. */
const ARRAY_KEYS = new Set<keyof ScreeningConfig>(["blockedLaunchpads"]);

/** Keys that hold a boolean. */
const BOOLEAN_KEYS = new Set<keyof ScreeningConfig>(["solQuoteOnly"]);

export type ScreeningConfigValue = ScreeningConfig[keyof ScreeningConfig];

export type ValidationResult =
  | { ok: true; value: ScreeningConfigValue }
  | { ok: false; error: string };

/** Per-key type guard mirroring update_config's anti-poison validation: a wrong
 *  type written into a key would silently break the screening filters. */
export function validateScreeningValue(key: string, value: unknown): ValidationResult {
  if (!(key in DEFAULT_SCREENING_CONFIG)) {
    return { ok: false, error: `unknown screening config key: ${key}` };
  }
  const k = key as keyof ScreeningConfig;

  if (ARRAY_KEYS.has(k)) {
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      return { ok: false, error: `${key} must be an array of strings` };
    }
    return { ok: true, value: value as ScreeningConfigValue };
  }
  if (STRING_KEYS.has(k)) {
    if (typeof value !== "string" || value.length === 0) {
      return { ok: false, error: `${key} must be a non-empty string` };
    }
    return { ok: true, value: value as ScreeningConfigValue };
  }
  if (BOOLEAN_KEYS.has(k)) {
    if (typeof value !== "boolean") {
      return { ok: false, error: `${key} must be a boolean` };
    }
    return { ok: true, value: value as ScreeningConfigValue };
  }
  if (NULLABLE_KEYS.has(k)) {
    if (value === null) return { ok: true, value: null as ScreeningConfigValue };
    if (typeof value === "string" && value.trim() !== "") value = Number(value);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { ok: false, error: `${key} must be a finite number or null` };
    }
    return { ok: true, value: value as ScreeningConfigValue };
  }
  // remaining keys are plain finite numbers
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, error: `${key} must be a finite number` };
  }
  return { ok: true, value: value as ScreeningConfigValue };
}

export function getScreeningConfig(db: Database): ScreeningConfig {
  const rows = db.prepare("SELECT key, value FROM config WHERE key LIKE ?").all(
    `${PREFIX}%`,
  ) as { key: string; value: string }[];
  const stored: Record<string, unknown> = {};
  for (const r of rows) stored[r.key.slice(PREFIX.length)] = JSON.parse(r.value);
  return { ...DEFAULT_SCREENING_CONFIG, ...stored } as ScreeningConfig;
}

export function setScreeningConfig<K extends keyof ScreeningConfig>(
  db: Database,
  key: K,
  value: ScreeningConfig[K],
): void {
  db.prepare(
    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(`${PREFIX}${key}`, JSON.stringify(value));
}
