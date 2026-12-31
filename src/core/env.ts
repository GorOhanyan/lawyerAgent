/**
 * Environment of the processes that Next.js does not start (worker, CLI scripts): Next reads .env itself,
 * plain Node does not. Variables that are already set win over the file.
 */
export function loadEnv(path = ".env"): void {
  try {
    process.loadEnvFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** Fails with all missing (or blank) variables named at once. */
export function requireEnv(names: string[], env: Record<string, string | undefined> = process.env): void {
  const missing = names.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing environment variables: ${missing.join(", ")}. Set them in the shell or in .env (see .env.example).`);
  }
}
