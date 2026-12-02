# Clone to dry-run tick on both pools: timed log and friction

**Run:** 2026-12-02, Linux, Node v24.22.1 / npm 11, fresh clone of `main` at `a447820`. A coding agent followed README.md and AGENTS.md.
`EXECUTION_MODE=dry_run` the whole time. No wallet was funded and no key was set (`SIGNER_KEY` unset). Nothing was signed or broadcast.
**Raw log:** [`dry-run-timed-2026-12-02.log`](dry-run-timed-2026-12-02.log). Times are UTC, offsets from the clone.

| t | step | result |
| --- | --- | --- |
| +0s | `git clone` | ok (`a447820`) |
| +4s | `npm install` | ok, plus an npm 11 `install-scripts` warning about esbuild's postinstall |
| +5s | `npm run tick -- --pool sbtc` (no `.env.sbtc` yet) | **exit 0**, `injected env (0)`, `POOL_ID unset; nothing to do`, `decision="no_data"` |
| +19s | `cp .env.sbtc.example .env.sbtc`, `cp .env.stx.example .env.stx` | ok (the 14s before this was the agent reading the log) |
| +19s → +23s | `npm run tick -- --pool sbtc` | dry-run tick: active bin 403, plans a 13-bin initial deploy, `dry_run: plan logged, no transactions sent` |
| +34s → +38s | `npm run tick -- --pool stx` | dry-run tick: active bin 472, plans a 27-bin initial deploy, no transactions sent |

**Clone to both dry-run ticks: 38 seconds**, well under the 30-minute target. The kit is in good shape. Below is everything that slowed the run down or could mislead an agent.

## Friction found

1. **A missing `.env.<pool>` is a silent success (fixed in this PR).** `--pool sbtc` with no `.env.sbtc` loads nothing, because dotenv skips a missing file quietly. The tick then logs one warn line and **exits 0** with `decision="no_data"`. A coding agent reads exit 0 as "it worked". The README's `npm run tick` line comes after the `cp` step, so this happens to anyone who skims or jumps straight to "Running".
2. **The dry run with no signer plans a deploy from zero balances without saying so.** With `SIGNER_ADDRESS` blank, the tick reads `wallet ...=0` and still prints a full `DECISION=rebalance ... initial deploy` plan (13 or 27 bins). The start line does say `signer="unset"`, but nothing says the plan is illustrative. *Suggested:* one info line, "signer unset: balances read as 0, plan shown for illustration".
3. **The Setup block says "Fill SIGNER_ADDRESS"** right after the `cp`, so it reads as required. A dry run works without it, and for a bounty or a first look you should not create a wallet. *Suggested:* "Optional for dry run."
4. **dotenv's advert lines in every run** (`◇ injected env (30) from .env.sbtc // tip: ...`). These are ads from dotenv 17, not kit output, and they show up in every log an agent has to parse. Silenced in this PR with `quiet: true`. The one useful part, "0 vars loaded = missing file", is now covered by the error from fix 1.
5. **npm 11 (Node 24) warns that esbuild's postinstall was not run** and suggests `npm install-scripts approve`. Everything worked anyway, because tsx uses esbuild's platform binary package. Still, an agent may stop and try to "fix" it. *Suggested:* a one-line note in Prerequisites that the warning is harmless.

## The fix in this PR

- `src/poolSetup.ts`: `poolSetupProblem(envFile, poolId)`, a pure check that returns a message when POOL_ID is unset. It names the missing file and the exact `cp` command when an example exists, and otherwise points at `--pool sbtc` / `--pool stx`.
- `src/index.ts`: calls it right after the start line. It logs an error and exits 1 instead of running a no-op tick.
- `src/config.ts`: `dotenvConfig({ path, quiet: true })`.
- `test/poolSetup.test.ts`: 4 tests.

Before: `exit 0`, `[mm] POOL_ID unset; nothing to do`.
After: `exit 1`, `[index] env file .env.sbtc not found at /…/.env.sbtc, so POOL_ID is unset. Create it with: cp .env.sbtc.example .env.sbtc (it starts in dry run).`

Checks: `npm test` 234 passed, `npm run typecheck` clean, `npm run build` clean.
