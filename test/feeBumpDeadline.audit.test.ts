import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Audit of PR #14 (fee-bump deadline fix) against a simulated Stacks chain.
//
// Only signing, broadcast and the tx-status HTTP call are replaced. Everything
// from the call builders through submitWithConfirmation, signAndBroadcast (v6)
// and broadcastLiquidity (v7) is the real code. No network, no keys.
//
// The file deliberately imports only APIs that exist both before the fix
// (ea8e689) and after it (49d5276+), and finds the deadline as the trailing
// argument instead of reading deadlineArgIndex, so the same file runs on both
// commits and fails on the old one for the right reason (stale deadlines), not
// because of a missing export.
//
// The simulated chain:
// - keeps a mempool keyed by nonce; a broadcast at an already-pending nonce
//   replaces the earlier tx (dropped_replace_by_fee), a broadcast at a mined
//   nonce is rejected (ConflictingNonceInMempool / BadNonce)
// - mines a tx at broadcastTime + inclusion latency (per scenario), and judges
//   it like the router: chain time (wall + skew) past the signed deadline ->
//   abort_by_response (err u5009), otherwise success
// - each status lookup moves the clock forward POLL_STEP_MS, like real polling

type SignRecord = {
  atMs: number;
  nonce: string;
  fee: string;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  lib: 'v6' | 'v7';
};
type ChainTx = {
  txid: string;
  sign: SignRecord;
  broadcastMs: number;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
  minedMs?: number;
};

const sim = vi.hoisted(() => {
  const state = {
    signs: [] as SignRecord[],
    txs: [] as ChainTx[],
    counter: 0,
    pollStepMs: 20_000,
    skewMs: 0, // chain time minus wall time
    // Inclusion latency per broadcast index (0 = original); null = never mined.
    latency: (_i: number, _tx: ChainTx): number | null => null,
    failLookup: (_txid: string, _nowMs: number): boolean => false,
    lookups: 0,
    // Hook that runs before a broadcast is accepted (used to mine the original
    // in the gap before a bump reaches the node).
    beforeBroadcast: (_i: number): void => undefined,
  };
  const deadlineOf = (args: unknown[]): number => {
    const some = args[args.length - 1] as { value?: { value?: unknown } };
    return Number(some?.value?.value);
  };
  const mine = (tx: ChainTx, atMs: number): void => {
    const chainSec = (atMs + state.skewMs) / 1000;
    tx.status = chainSec > deadlineOf(tx.sign.args) ? 'abort_by_response' : 'success';
    tx.minedMs = atMs;
    for (const other of state.txs) {
      if (other !== tx && other.sign.nonce === tx.sign.nonce && other.status === 'pending') {
        other.status = 'dropped_replace_by_fee';
      }
    }
  };
  // Advance the chain to now: mine whatever pending tx is due (one per nonce).
  const settle = (nowMs: number): void => {
    state.txs.forEach((tx, i) => {
      if (tx.status !== 'pending') return;
      const lat = state.latency(i, tx);
      if (lat !== null && tx.broadcastMs + lat <= nowMs) mine(tx, tx.broadcastMs + lat);
    });
  };
  const broadcast = (): { txid: string } | { error: string; reason: string } => {
    const sign = state.signs[state.signs.length - 1];
    const i = state.txs.length;
    state.beforeBroadcast(i);
    settle(Date.now());
    if (state.txs.some((t) => t.sign.nonce === sign.nonce && (t.status === 'success' || t.status === 'abort_by_response'))) {
      return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
    }
    for (const t of state.txs) if (t.sign.nonce === sign.nonce && t.status === 'pending') t.status = 'dropped_replace_by_fee';
    const txid = (++state.counter).toString(16).padStart(64, '0');
    state.txs.push({ txid, sign, broadcastMs: Date.now(), status: 'pending' });
    return { txid };
  };
  const record = (lib: 'v6' | 'v7') => async (opts: Record<string, unknown>) => {
    state.signs.push({
      atMs: Date.now(),
      nonce: String(opts.nonce),
      fee: String(opts.fee),
      args: opts.functionArgs as unknown[],
      postConditions: opts.postConditions,
      postConditionMode: opts.postConditionMode,
      lib,
    });
    return {};
  };
  return { state, broadcast, settle, mine, deadlineOf, record };
});

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return { ...actual, makeContractCall: sim.record('v7'), broadcastTransaction: async () => sim.broadcast() };
});
vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return { ...actual, makeContractCall: sim.record('v6'), broadcastTransaction: async () => sim.broadcast() };
});
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + sim.state.pollStepMs);
      sim.state.lookups++;
      const id = url.slice(url.lastIndexOf('/') + 1).replace(/^0x/, '');
      if (sim.state.failLookup(id, Date.now())) throw new Error('fetch failed: simulated status API outage');
      sim.settle(Date.now());
      const tx = sim.state.txs.find((t) => t.txid === id);
      return { tx_status: tx ? tx.status : 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const TTL = 120;
const NONCE = 42;
const BASE_FEE = BigInt(50_000);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

type Kind = 'add-liquidity' | 'swap' | 'withdraw-small' | 'withdraw-large';
const LARGE_BINS = 60;

// Builds the call the way the prepare* functions do (deadline stamped at
// prepare time) and returns the submit closure the primitives pass in.
const scenario = (kind: Kind) => {
  if (kind === 'swap') {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(250_000),
        minReceived: BigInt(240_000),
        xForY: true,
        maxSteps: 10,
        deadline: prepDeadline(),
      },
      SIGNER,
    );
    return { call, submit: (fee: bigint) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }) };
  }
  if (kind === 'add-liquidity') {
    const call = buildAddLiquidityCall(
      pool(),
      [
        { binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(2000), minDlp: BigInt(7), maxXFee: BigInt(3), maxYFee: BigInt(4) },
        { binId: 501, offset: 1, xAmount: BigInt(1500), yAmount: BigInt(0), minDlp: BigInt(5), maxXFee: BigInt(2), maxYFee: BigInt(0) },
      ],
      SIGNER,
      { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepDeadline() },
    );
    return { call, submit: (fee: bigint) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }) };
  }
  const bins = kind === 'withdraw-small' ? 1 : LARGE_BINS;
  const call = buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 480 + i,
      amount: BigInt(1_000_000 + i * 1000),
      minX: BigInt(900 + i),
      minY: BigInt(800 + i),
    })),
    SIGNER,
    { deadline: prepDeadline() },
  );
  return { call, submit: (fee: bigint) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }) };
};

const KINDS: Kind[] = ['add-liquidity', 'swap', 'withdraw-small', 'withdraw-large'];

const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? 'n' + x.toString() : x));
const withoutDeadline = (args: unknown[]) => stable(args.slice(0, -1));

// Invariants every scenario must hold, on top of its own outcome checks.
const expectSignInvariants = (call: { functionArgs: unknown[]; postConditions: unknown; postConditionMode: unknown }) => {
  const { signs } = sim.state;
  expect(signs.length).toBeGreaterThan(0);
  for (const s of signs) {
    // deadline = sign time + configured TTL, for the original and every bump
    expect(sim.deadlineOf(s.args)).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    // nonce, amounts, slippage bounds, post-conditions and mode never change
    expect(s.nonce).toBe(String(NONCE));
    expect(withoutDeadline(s.args)).toBe(withoutDeadline(call.functionArgs));
    expect(stable(s.postConditions)).toBe(stable(call.postConditions));
    expect(s.postConditionMode).toBe(call.postConditionMode);
    // fee cap is never exceeded
    expect(BigInt(s.fee) <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
  }
  // fees only ever go up
  for (let i = 1; i < signs.length; i++) expect(BigInt(signs[i].fee) > BigInt(signs[i - 1].fee)).toBe(true);
  // zero duplicate terminal outcomes: at most one tx per nonce ever mines
  const mined = sim.state.txs.filter((t) => t.status === 'success' || t.status === 'abort_by_response');
  expect(mined.length).toBeLessThanOrEqual(1);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  Object.assign(sim.state, {
    signs: [],
    txs: [],
    counter: 0,
    pollStepMs: 20_000,
    skewMs: 0,
    latency: () => null,
    failLookup: () => false,
    lookups: 0,
    beforeBroadcast: () => undefined,
  });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe.each(KINDS)('%s: original + three fee bumps on a simulated clock', (kind) => {
  it('every one of the 4 signatures carries sign time + TTL; nothing else changes', async () => {
    const { call, submit } = scenario(kind);
    const res = await submitWithConfirmation(submit, BASE_FEE, kind);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(sim.state.signs.map((s) => s.fee)).toEqual(['50000', '75000', '112500', '150000']);
    // replacements go out ~120s apart, i.e. after the prepare-time deadline
    expect(sim.state.signs[1].atMs).toBeGreaterThanOrEqual(T0 + TTL * 1000);
    expectSignInvariants(call);
  });

  it('a bump that mines in time succeeds instead of aborting with u5009', async () => {
    // The original and bump 1 sit in the mempool; bump 2 is included 30s after
    // it is broadcast (the higher fee got it in).
    sim.state.latency = (i) => (i === 2 ? 30_000 : null);
    const { call, submit } = scenario(kind);
    const res = await submitWithConfirmation(submit, BASE_FEE, kind);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, txId: '0x' + sim.state.txs[2].txid });
    expect(sim.state.signs).toHaveLength(3);
    expectSignInvariants(call);
  });
});

describe('edge cases (add-liquidity path unless noted)', () => {
  it('original confirms while bump 1 is in flight: resubmit is rejected, original reported once', async () => {
    // The original is mined just before its deadline; the node rejects bump 1
    // with a nonce conflict, and the re-check finds the original.
    sim.state.beforeBroadcast = (i) => {
      if (i === 1) sim.mine(sim.state.txs[0], T0 + 115_000);
    };
    const { call, submit } = scenario('add-liquidity');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'mid-bump');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: '0x' + sim.state.txs[0].txid });
    expect(sim.state.signs).toHaveLength(2); // bump 1 was signed (fresh deadline) but rejected
    expect(sim.state.txs).toHaveLength(1);
    expectSignInvariants(call);
  });

  it('bump 1 reaches the mempool before the original is included: original dropped, no double outcome', async () => {
    sim.state.latency = (i) => (i === 0 ? 125_000 : null);
    const { call, submit } = scenario('swap');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'race');
    // bump 1 entered the mempool first and replaced the original in this model,
    // so the original never mines; bump 1 is the only candidate left
    expect(sim.state.txs[0].status).toBe('dropped_replace_by_fee');
    expect(res.ok).toBe(false);
    expect(res.bumps).toBe(3);
    expectSignInvariants(call);
  });

  it('status lookups failing past the window: needless bump is rejected, re-check reports the original once', async () => {
    // The original mines at +30s but the status API is down until +130s, so
    // the kit cannot see it and bumps; the node rejects the bump (nonce used)
    // and the re-check, now that lookups work again, finds the original.
    sim.state.latency = (i) => (i === 0 ? 30_000 : null);
    sim.state.failLookup = (_id, now) => now < T0 + 130_000;
    const { call, submit } = scenario('withdraw-small');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'lookup-outage');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: '0x' + sim.state.txs[0].txid });
    expect(sim.state.signs).toHaveLength(2);
    expect(sim.state.txs).toHaveLength(1);
    expectSignInvariants(call);
  });

  it('GAP: a status API outage over the whole window turns a confirmed original into rbf_resubmit_failed', async () => {
    sim.state.latency = (i) => (i === 0 ? 30_000 : null);
    sim.state.failLookup = () => true;
    const { call, submit } = scenario('withdraw-small');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'lookup-dead');
    expect(sim.state.txs[0].status).toBe('success'); // it really mined
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expectSignInvariants(call);
  });

  it('clock skew: chain ahead of the host shortens every window; a 90s inclusion aborts with 60s skew', async () => {
    sim.state.skewMs = 60_000;
    sim.state.latency = (i) => (i === 1 ? 90_000 : null);
    const { call, submit } = scenario('swap');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'skew');
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expectSignInvariants(call);
  });

  it('clock skew: host ahead of the chain only lengthens the window; same inclusion succeeds', async () => {
    sim.state.skewMs = -60_000;
    sim.state.latency = (i) => (i === 1 ? 90_000 : null);
    const { call, submit } = scenario('swap');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'skew-neg');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectSignInvariants(call);
  });

  it('fee cap exhaustion stops at the cap with timeout_max_fee, never above it', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const { call, submit } = scenario('withdraw-large');
    const res = await submitWithConfirmation(submit, BigInt(60_000), 'cap');
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(sim.state.signs.map((s) => s.fee)).toEqual(['60000', '90000', '100000']);
    expectSignInvariants(call);
  });

  it('no signature happens after a terminal outcome', async () => {
    sim.state.latency = (i) => (i === 1 ? 10_000 : null);
    const { call, submit } = scenario('withdraw-large');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'terminal');
    const signed = sim.state.signs.length;
    vi.setSystemTime(Date.now() + 600_000);
    sim.settle(Date.now());
    expect(res.ok).toBe(true);
    expect(sim.state.signs.length).toBe(signed);
    expect(sim.state.txs.filter((t) => t.status === 'success')).toHaveLength(1);
    expectSignInvariants(call);
  });
});

describe('large withdrawal: does the problem recur after the fix, and why', () => {
  it('GAP: when inclusion takes longer than TTL, every broadcast expires before it mines', async () => {
    // Hypothesis for the reliability note: a 60-bin withdrawal carries ~60x
    // the post-conditions and runtime of a 1-bin one, but estimateFee() is a
    // flat per-tx number, so its fee per unit of cost is far lower and it waits
    // longer for inclusion. Model: every broadcast needs 150s to be included.
    sim.state.latency = () => 150_000;
    const { call, submit } = scenario('withdraw-large');
    // the large call carries >10x the post-conditions of the 1-bin one, at the same fee
    expect((call.postConditions as unknown[]).length).toBeGreaterThan((scenario('withdraw-small').call.postConditions as unknown[]).length * 10);
    const res = await submitWithConfirmation(submit, BASE_FEE, 'large-slow');
    // The fix re-stamps correctly, but TTL (120s) == confirmation timeout
    // (120s), so each broadcast gets exactly one window with no slack: the
    // original and bumps 1-2 are replaced before they can be included, and the
    // last bump (0.15 STX) is included after its own deadline and aborts with
    // ERR_DEADLINE_PASSED. Same symptom as before the fix, different cause.
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 3, fee: BigInt(150_000) });
    const mined = sim.state.txs.filter((t) => t.minedMs !== undefined);
    expect(mined).toHaveLength(1);
    expect(mined[0]).toBe(sim.state.txs[3]);
    expect((mined[0].minedMs as number) / 1000).toBeGreaterThan(sim.deadlineOf(mined[0].sign.args));
    expect(sim.state.txs.slice(0, 3).every((t) => t.status === 'dropped_replace_by_fee')).toBe(true);
    expectSignInvariants(call);
  });

  it('the same large withdrawal succeeds when inclusion fits inside TTL', async () => {
    sim.state.latency = (i) => (i === 3 ? 100_000 : null);
    const { call, submit } = scenario('withdraw-large');
    const res = await submitWithConfirmation(submit, BASE_FEE, 'large-fits');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    expectSignInvariants(call);
  });

});
