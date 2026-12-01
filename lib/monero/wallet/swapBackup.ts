import type { SwapBackupAdapter } from '../../chains/contracts.ts';

export const moneroSwapBackupAdapter: SwapBackupAdapter = {
  prefixes: [
    'leakswapShare:',
    'leakswapHandshake:',
    'moneroCombinedContext:',
    'leakswapRecord:',
    'leakswapSettlementEvidence:',
    'signedAlgoTransaction:',
    'leakswapAgreementUse:',
    'leakswapDeployment:',
    'leakSwapDepositAttempt:',
    'moneroOutgoingActivity:',
    'leakswapSingleUseKey:',
  ],
  sharePrefixes: ['leakswapShare:'],
  plaintextPrefixes: ['leakswapSingleUseKey:'],
  validateRecord(key, value) {
    if (key.startsWith('leakswapSingleUseKey:')) {
      if (
        !/^leakswapSingleUseKey:[0-9a-f]{64}$/.test(key) ||
        typeof value !== 'string' ||
        !/^[0-9a-f]{64}$/.test(value)
      )
        throw new Error('Invalid swap key reservation.');
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid swap backup record.');
    const record = value as Record<string, unknown>;
    if (key.startsWith('moneroOutgoingActivity:') || key.startsWith('leakSwapDepositAttempt:')) {
      if (
        typeof record.hash !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(record.hash) ||
        typeof record.amountAtomic !== 'string' ||
        !/^\d+$/.test(record.amountAtomic) ||
        typeof record.feeAtomic !== 'string' ||
        !/^\d+$/.test(record.feeAtomic) ||
        !['relaying', 'submitted', 'unknown'].includes(record.state as string)
      )
        throw new Error('Invalid backed-up payment journal.');
    } else if (key.startsWith('leakswapSettlementEvidence:')) {
      if (
        typeof record.txId !== 'string' ||
        !/^[A-Z2-7]{52}$/.test(record.txId) ||
        typeof record.confirmedRound !== 'string' ||
        !/^[1-9][0-9]*$/.test(record.confirmedRound) ||
        typeof record.transaction !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(record.transaction)
      )
        throw new Error('Invalid backed-up settlement evidence.');
    } else if (record.version !== 1) throw new Error('Invalid swap backup record version.');
  },
};
