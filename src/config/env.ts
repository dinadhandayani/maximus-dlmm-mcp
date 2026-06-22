import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const EnvSchema = z.object({
  WALLET_PRIVATE_KEY: z.string().min(1),
  RPC_URL: z.string().min(1),
  HELIUS_API_KEY: z.string().optional(),
  JUPITER_API_KEY: z.string().optional(),
  // Absolute path to the gmgn-cli entry point (e.g. ".../gmgn-cli/dist/index.js").
  // Optional: when unset, token enrichment (smart-money/kol/rug-risk) is disabled
  // and pools get empty GMGN data — discovery still works, just less enriched.
  GMGN_CLI_PATH: z.string().optional(),
  MCP_PORT: z.coerce.number().int().positive().default(8080),
  MCP_AUTH_TOKEN: z
    .string()
    .min(1)
    .refine((v) => !["change-me", "changeme", "secret", "password", "token", "placeholder"].includes(v.toLowerCase()), {
      message: "MCP_AUTH_TOKEN is a placeholder — set a strong token before running",
    }),
  DB_PATH: z.string().default("./maximus.db"),
  DRY_RUN: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v !== "false"),
  // Paper-trading mode: never signs (implies dry-run) but DOES record positions,
  // snapshots and decisions to the DB and simulates position value, so the full
  // guardian lifecycle (SL/TP/OOR/LOW_YIELD exits) runs and produces data.
  PAPER: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Env = z.infer<typeof EnvSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  return EnvSchema.parse(source);
}

export function loadEnv(): Env {
  loadDotenv();
  return parseEnv(process.env);
}
