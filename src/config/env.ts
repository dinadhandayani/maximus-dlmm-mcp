import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const EnvSchema = z.object({
  WALLET_PRIVATE_KEY: z.string().min(1),
  RPC_URL: z.string().min(1),
  HELIUS_API_KEY: z.string().optional(),
  JUPITER_API_KEY: z.string().optional(),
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
