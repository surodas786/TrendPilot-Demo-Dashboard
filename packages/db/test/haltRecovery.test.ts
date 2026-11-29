import { describe, expect, it } from 'vitest';
import { haltKindOf, haltOriginOf, haltRecoveryPolicy, haltRefOf } from '../src/live/haltRecovery';

const CID = '804d0e22a98645e0b07654ab8c56534f'; // production 20 Nov 2026

describe('halt origin and recovery policy', () => {
  it('origin follows the actor and the reason prefix each path writes', () => {
    expect(haltOriginOf(`UNCERTAIN_ORDER ${CID}`, null)).toBe('SYSTEM');
    expect(haltOriginOf('DRIFT UNKNOWN_EXPOSURE XAU_USDT', null)).toBe('SYSTEM');
    expect(haltOriginOf('OPERATOR operator', 'admin-id')).toBe('OPERATOR');
    expect(haltOriginOf('INVESTOR investor request', 'investor-id')).toBe('INVESTOR');
    expect(haltOriginOf('something else', 'admin-id')).toBe('OPERATOR');
  });

  it('only system halts that a reconciliation can settle are AUTO', () => {
    expect(haltRecoveryPolicy(`UNCERTAIN_ORDER ${CID}`, 'SYSTEM')).toBe('AUTO');
    expect(haltRecoveryPolicy(`PROTECTION_FAILURE ${CID}`, 'SYSTEM')).toBe('AUTO');
    expect(haltRecoveryPolicy('DRIFT UNKNOWN_EXPOSURE XAU_USDT', 'SYSTEM')).toBe('AUTO');
    expect(haltRecoveryPolicy('LIGHTER_DRIFT: SIZE_MISMATCH', 'SYSTEM')).toBe('AUTO');
    expect(haltRecoveryPolicy('DRIFT POSITION_MODE_CHANGED *', 'SYSTEM')).toBe('MANUAL');
    expect(haltRecoveryPolicy(`POSITION_MODE ${CID}: Bitunix reports ONE_WAY, TrendPilot requires HEDGE`, 'SYSTEM')).toBe('MANUAL');
    expect(haltRecoveryPolicy('OPERATOR operator', 'OPERATOR')).toBe('MANUAL');
    expect(haltRecoveryPolicy(`UNCERTAIN_ORDER ${CID}`, 'OPERATOR')).toBe('MANUAL');
    expect(haltRecoveryPolicy('INVESTOR investor request', 'INVESTOR')).toBe('MANUAL');
  });

  it('reference and kind are parsed from the stored reason', () => {
    expect(haltRefOf(`UNCERTAIN_ORDER ${CID}`)).toBe(CID);
    expect(haltRefOf(`POSITION_MODE ${CID}: MEXC reports HEDGE`)).toBe(CID);
    expect(haltRefOf('DRIFT UNKNOWN_EXPOSURE XAU_USDT')).toBeNull();
    expect(haltKindOf(`PROTECTION_FAILURE ${CID}`)).toBe('PROTECTION_FAILURE');
    expect(haltKindOf('LIGHTER_DRIFT: SIZE_MISMATCH')).toBe('LIGHTER_DRIFT');
    expect(haltKindOf(null)).toBe('UNKNOWN');
  });
});
