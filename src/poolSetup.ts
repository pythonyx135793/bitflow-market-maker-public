import { existsSync } from 'fs';
import path from 'path';

// A run with no POOL_ID cannot do anything. The usual cause is a missing
// `.env.<pool>` (dotenv skips a missing file silently), and before this check
// the only symptom was a quiet "POOL_ID unset; nothing to do" tick that exited
// 0, which looks like success to a person or a coding agent. Returns the
// message to print, or null when the run can go ahead.
export const poolSetupProblem = (
  envFile: string,
  poolId: string,
  exists: (p: string) => boolean = existsSync,
): string | null => {
  if (poolId) return null;
  const name = path.basename(envFile);
  const example = `${envFile}.example`;
  const fix = exists(example)
    ? ` Create it with: cp ${name}.example ${name} (it starts in dry run).`
    : ' Pass --pool sbtc or --pool stx, or set POOL_ID in the env file.';
  if (!exists(envFile)) return `env file ${name} not found at ${envFile}, so POOL_ID is unset.${fix}`;
  return `POOL_ID is not set in ${name}.${exists(example) ? ` Copy it from ${name}.example.` : fix}`;
};
