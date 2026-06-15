import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const boolFromString = (def: boolean) =>
  z.string().optional().transform((v) => (v === undefined ? def : v === "true"));

const EnvSchema = z.object({
  WALLET_PRIVATE_KEY: z.string().min(1),
  RPC_URL: z.string().min(1),
  HELIUS_API_KEY: z.string().optional(),
  JUPITER_API_KEY: z.string().optional(),
  MCP_PORT: z.coerce.number().int().positive().default(8080),
  MCP_AUTH_TOKEN: z.string().min(1),
  DB_PATH: z.string().default("./maximus.db"),
  DRY_RUN: boolFromString(true),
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
