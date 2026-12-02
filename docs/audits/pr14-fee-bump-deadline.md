# PR #14 audit: fee-bump deadline fix on a simulated clock

**Tested:** `main` at `a447820` (contains PR #14's merge `49d5276`), and `49d5276` itself. **Baseline:** `ea8e689` (the commit before the fix).
**Test file:** `test/feeBumpDeadline.audit.test.ts` (no `src/` changes). **Output:** `docs/audits/pr14-test-output/`.

| commit | audit tests | full suite / typecheck / build |
| --- | --- | --- |
| `ea8e689` (old) | **18 failed / 18** | n/a |
| `49d5276` (fix) | **18 passed / 18** | n/a |
| `a447820` (main) | **18 passed / 18** | 248 tests pass, `tsc --noEmit` clean, `tsc` build clean |

Every one of the 18 tests fails on the old code and passes on the fix. The file only imports APIs that exist on both commits and treats the trailing argument as the deadline, so on `ea8e689` the failures are real assertion failures (stale deadline, or a bump that aborts with u5009), not a missing export.

## How the tests work

Only `makeContractCall`, `broadcastTransaction` (v6 and v7) and `fetchJson` are mocked. Everything from the call builders through `submitWithConfirmation`, `signAndBroadcast` and `broadcastLiquidity` runs as written. No network, keys or fees.

A small simulated chain sits behind the mocks:
- **Mempool by nonce.** A broadcast at a pending nonce replaces the earlier tx (`dropped_replace_by_fee`). A broadcast at a nonce that already mined is rejected (`ConflictingNonceInMempool`).
- **Mining.** A tx is included at broadcast time plus an inclusion latency set per scenario. It is judged like the router: if chain time (wall clock + skew) is past the signed deadline it becomes `abort_by_response` (err u5009), otherwise `success`.
- **Clock.** Each status lookup moves the simulated clock forward 20s, the same way real polling spends the confirmation window.

Config matches production: TTL 120s, confirmation timeout 120s, 3 bumps, x1.5, cap 0.15 STX.

## Cases covered

- **Four paths × original + 3 bumps:** add-liquidity (v7), swap (v6), a 1-bin withdrawal and a 60-bin withdrawal (v7). On every signature: deadline = `floor(signTime/1000) + TX_DEADLINE_SECONDS`; nonce fixed; every other argument byte-identical (amounts, min-out, min-dlp, max fees, active-bin tolerance, bin ids, totals); post-conditions and mode identical; fee 0.05 → 0.075 → 0.1125 → 0.15 STX, rising and never above the cap.
- **A bump that mines in time:** bump 2 is included 30s after broadcast. It succeeds on the fix and aborts with u5009 on the old code. Checked on all four paths.
- **Original confirms while bump 1 is in flight:** the node rejects bump 1, the re-check reports the original exactly once (`bumps: 1`).
- **Bump reaches the mempool first:** the original is dropped and nothing mines twice.
- **Status lookup failure:** the API is down until +130s while the original mined at +30s. The kit bumps needlessly, the bump is rejected, and the re-check reports the original once.
- **Clock skew:** chain 60s ahead of the host, and host 60s ahead of the chain.
- **Cap exhaustion:** cap 0.1 STX, fees 0.06 → 0.09 → 0.1, then `timeout_max_fee`.
- **No duplicate terminal outcomes:** every test asserts that at most one tx per nonce ever mines and that nothing is signed after the function returns.

## Findings

**1. The fix is correct for what it claims.** Every broadcast on all four paths now gets its own full window, and nothing else in the call changes between bumps.

**2. Large withdrawal: the symptom can still recur, but it is not the deadline stamping.** The 60-bin withdrawal gets fresh deadlines exactly like the 1-bin one. The problem is that `TX_DEADLINE_SECONDS` (120s) equals `TX_CONFIRMATION_TIMEOUT_MS` (120s), so each broadcast has a window of exactly one confirmation timeout and zero slack. Bump *n* goes out right as bump *n-1* expires. If a tx needs longer than the TTL to be included, every replacement still loses. The test `GAP: when inclusion takes longer than TTL` shows this: three broadcasts are replaced, and the last one (0.15 STX) is included after its own deadline and aborts with u5009. That is the same thing users saw before the fix, with a different cause. Why a large withdrawal is slower to include is a hypothesis I could not confirm against your live data: the 60-bin call carries more than 10x the post-conditions and runtime of a 1-bin call, but `estimateFee()` returns one flat per-tx number, so its fee per unit of cost is much lower.
*Suggested:* make the TTL longer than the confirmation timeout (for example 2x, or derive one from the other) and/or scale the fee with call size (bin count).

**3. Wall-clock deadline vs chain time.** The deadline is wall time + TTL, but the router compares it to `stacks-block-time`. With the chain 60s ahead of the host, the window drops to 60s and a 90s inclusion aborts. With the host ahead, the window only gets longer. *Suggested:* stamp from the latest block time, or add a skew margin and log the measured skew in `preflight`.

**4. A status-API outage can report a confirmed tx as failed.** If lookups fail for the whole window, the kit bumps, the node rejects the bump (nonce already used), the short re-check also fails, and it returns `rbf_resubmit_failed` while the original actually succeeded (test `GAP: a status API outage…`). *Suggested:* on a nonce-conflict rejection, check the account nonce (`possible_next_nonce`) or keep polling before returning a failure.

**5. Smaller gaps.**
- After the last bump, `timeout` / `timeout_max_fee` is returned while that tx may still be in the mempool. Nothing reconciles it later.
- Prepare-time min-out / min-dlp / tolerance bounds stay frozen for up to about 8 minutes. That is safe by design, but a late replacement can still abort on slippage after paying the higher fee.

## Limits of this audit

This is a simulation, not chain data. The mempool always accepts a higher-fee replacement and there is no real fee market. The large-withdrawal inclusion latency is a modelled assumption. Nothing was broadcast, signed with a real key, or funded.
