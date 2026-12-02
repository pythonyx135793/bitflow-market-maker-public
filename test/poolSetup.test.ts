import { describe, expect, it } from 'vitest';
import { poolSetupProblem } from '../src/poolSetup';

const files = (...present: string[]) => (p: string) => present.includes(p);

describe('poolSetupProblem', () => {
  it('passes when POOL_ID is set', () => {
    expect(poolSetupProblem('/kit/.env.sbtc', 'SM1.pool', files())).toBeNull();
  });

  it('names the missing env file and the cp command when the example exists', () => {
    const msg = poolSetupProblem('/kit/.env.sbtc', '', files('/kit/.env.sbtc.example'));
    expect(msg).toContain('.env.sbtc not found');
    expect(msg).toContain('cp .env.sbtc.example .env.sbtc');
  });

  it('points at --pool when there is no example for that name (plain .env)', () => {
    const msg = poolSetupProblem('/kit/.env', '', files());
    expect(msg).toContain('.env not found');
    expect(msg).toContain('--pool sbtc or --pool stx');
  });

  it('reports an existing env file with an empty POOL_ID', () => {
    const msg = poolSetupProblem('/kit/.env.stx', '', files('/kit/.env.stx', '/kit/.env.stx.example'));
    expect(msg).toBe('POOL_ID is not set in .env.stx. Copy it from .env.stx.example.');
  });
});
