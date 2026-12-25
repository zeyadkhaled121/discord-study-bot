import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export function loadDotEnvIfPresent(envPath = path.resolve(process.cwd(), '.env')): void {
  if (!existsSync(envPath)) {
    return;
  }
  const loader = (process as NodeJS.Process & { loadEnvFile?: (filePath?: string) => void })
    .loadEnvFile;
  if (typeof loader === 'function') {
    loader(envPath);
  }
}

function emptyToUndefined<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    schema,
  );
}

const envSchema = z.object({
  DISCORD_TOKEN: z.string().trim().min(1, 'DISCORD_TOKEN is required'),
  DISCORD_CLIENT_ID: z.string().trim().min(1, 'DISCORD_CLIENT_ID is required'),
  DISCORD_GUILD_ID: emptyToUndefined(z.string().trim().min(1).optional()),
  TURSO_DATABASE_URL: z.string().trim().min(1, 'TURSO_DATABASE_URL is required'),
  TURSO_AUTH_TOKEN: emptyToUndefined(z.string().trim().min(1).optional()),
  AXIOM_TOKEN: emptyToUndefined(z.string().trim().min(1).optional()),
  AXIOM_DATASET: emptyToUndefined(
    z.string().trim().min(1).default('study-bot-logs'),
  ),
  HEALTH_SECRET: emptyToUndefined(z.string().trim().min(1).optional()),
  HEALTHCHECK_PING_URL: emptyToUndefined(z.string().trim().url().optional()),
  PORT: emptyToUndefined(
    z.coerce.number().int().min(1).max(65535).default(10000),
  ),
  NODE_ENV: emptyToUndefined(
    z.enum(['development', 'production', 'test']).default('development'),
  ),
  LOG_LEVEL: emptyToUndefined(
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  ),
});

const deployEnvSchema = z.object({
  DISCORD_TOKEN: z.string().trim().min(1, 'DISCORD_TOKEN is required'),
  DISCORD_CLIENT_ID: z.string().trim().min(1, 'DISCORD_CLIENT_ID is required'),
  DISCORD_GUILD_ID: emptyToUndefined(z.string().trim().min(1).optional()),
});

export type EnvConfig = z.infer<typeof envSchema>;
export type DeployEnvConfig = z.infer<typeof deployEnvSchema>;

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): EnvConfig {
  const normalizedPort =
    typeof raw.PORT === 'string' && raw.PORT.trim() !== ''
      ? raw.PORT
      : raw.SERVER_PORT;
  return envSchema.parse({
    ...raw,
    PORT: normalizedPort,
  });
}

export function loadDeployEnv(
  raw: NodeJS.ProcessEnv = process.env,
): DeployEnvConfig {
  return deployEnvSchema.parse(raw);
}
