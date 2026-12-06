import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Read a clipsfarm setting, accepting the former CLIPSWARM_ spelling as a
 * compatibility alias. New names win when both are set.
 */
export function configEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const current = env[name];
  if (current !== undefined) return current;
  const legacy = name.startsWith("CLIPSFARM_") ? name.replace(/^CLIPSFARM_/, "CLIPSWARM_") : undefined;
  return legacy ? env[legacy] : undefined;
}

/** The env key whose value is forwarded to a scheduled child process. */
export function configuredEnvName(name: string): string | undefined {
  if (process.env[name] !== undefined) return name;
  const legacy = name.startsWith("CLIPSFARM_") ? name.replace(/^CLIPSFARM_/, "CLIPSWARM_") : undefined;
  return legacy && process.env[legacy] !== undefined ? legacy : undefined;
}

const defaultHome = path.join(os.homedir(), ".clipsfarm");
const legacyHome = path.join(os.homedir(), ".clipswarm");
/** clipsfarm's data dir: state, logs and the managed tools in `bin/`. */
export const HOME = configEnv("CLIPSFARM_HOME") ??
  (existsSync(path.join(defaultHome, "state.json")) || !existsSync(path.join(legacyHome, "state.json")) ? defaultHome : legacyHome);
