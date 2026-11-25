import { useEffect, useState, useRef } from 'react';
import NodeConnectionAlert from '../NodeConnectionAlert';
import { bitcoinConnectionErrorMessage } from '../../../lib/bitcoin/esplora';
import { ArrowRight, RefreshCw, Settings } from 'lucide-react';
import { browser } from 'wxt/browser';
import type {
  BitcoinAddressBalance,
  BitcoinAccountBalance,
  BitcoinConfirmedAddressBalance,
  BitcoinPendingActivity,
} from '../../../lib/bitcoin/contracts';
import {
  bitcoinConnectionKey,
  bitcoinBackendKey,
  createBitcoinClient,
  getBitcoinEndpoint,
  hasBitcoinHostPermission,
  getBitcoinBackend,
} from '../../../lib/bitcoin/networkConnection';
import {
  loadBitcoinWalletRecovery,
  type BitcoinWalletSummary,
} from '../../../lib/bitcoin/wallet/walletVault';
import { BitcoinCore } from '../../../lib/bitcoin/core/client';
import {
  bitcoinCoreConnectionKey,
  createConfiguredBitcoinCore,
  getBitcoinCoreSettings,
} from '../../../lib/bitcoin/core/connection';

type BalanceState = {
  status: 'loading' | 'disconnected' | 'unavailable' | 'ready';
  endpoint?: string;
  balance?: BitcoinAddressBalance | BitcoinAccountBalance | BitcoinConfirmedAddressBalance;
  error?: string;
  limited?: boolean;
  fromHeight?: number;
  discoveryLimit?: number;
  checkedAt?: number;
};

function btc(amount: bigint): string {
  const absolute = amount < 0n ? -amount : amount;
  const decimals = (absolute % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${amount < 0n ? '-' : ''}${absolute / 100_000_000n}${decimals ? `.${decimals}` : ''} BTC`;
}

function BitcoinPendingTransactions({
  wallet,
  disabled,
}: {
  wallet: BitcoinWalletSummary;
  disabled: boolean;
}) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    status: 'loading' | 'ready' | 'unavailable';
    activity?: BitcoinPendingActivity;
    checkedAt?: number;
    error?: string;
  }>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    let operation: AbortController | undefined;
    let timer: number | undefined;
    let backend: 'core' | 'esplora' | undefined;
    let attempted = false;
    setState({ status: 'loading' });
    const refresh = async () => {
      if (!live || operation || document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      attempted = true;
      const request = new AbortController();
      operation = request;
      setState({ status: 'loading' });
      try {
        backend = await getBitcoinBackend(wallet.network);
        request.signal.throwIfAborted();
        let client;
        if (backend === 'core') client = await createConfiguredBitcoinCore(wallet.network);
        else {
          const endpoint = await getBitcoinEndpoint(wallet.network);
          if (!endpoint || !(await hasBitcoinHostPermission(endpoint)))
            throw new Error('Connect a Bitcoin server to inspect pending transactions.');
          client = createBitcoinClient(wallet.network, endpoint);
        }
        request.signal.throwIfAborted();
        const activity = await client.getPendingTransactions(wallet.address, request.signal);
        if (live && !request.signal.aborted)
          setState({ status: 'ready', activity, checkedAt: Date.now() });
      } catch (error) {
        if (live && !request.signal.aborted) {
          console.error('Bitcoin pending inspection failed.', error);
          setState({ status: 'unavailable', error: bitcoinConnectionErrorMessage(error) });
        }
      } finally {
        operation = undefined;
        if (live && backend === 'esplora' && document.visibilityState === 'visible')
          timer = window.setTimeout(() => void refresh(), 60_000);
      }
    };
    const visible = () => {
      if (document.visibilityState === 'visible') {
        if (!attempted || backend === 'esplora') void refresh();
      } else {
        window.clearTimeout(timer);
        if (operation) {
          operation.abort();
          setState({
            status: 'unavailable',
            error: 'Pending inspection was interrupted. Refresh to check again.',
          });
        }
      }
    };
    const changed = (changes: Record<string, unknown>) => {
      if (
        [
          bitcoinBackendKey(wallet.network),
          bitcoinConnectionKey(wallet.network),
          bitcoinCoreConnectionKey(wallet.network),
        ].some((key) => key in changes)
      ) {
        operation?.abort();
        setRevision((current) => current + 1);
      }
    };
    const removed = () => {
      operation?.abort();
      setRevision((current) => current + 1);
    };
    browser.storage.onChanged.addListener(changed);
    browser.permissions.onRemoved.addListener(removed);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', visible);
    void refresh();
    return () => {
      live = false;
      operation?.abort();
      window.clearTimeout(timer);
      browser.storage.onChanged.removeListener(changed);
      browser.permissions.onRemoved.removeListener(removed);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('focus', visible);
    };
  }, [wallet.id, wallet.network, wallet.address, revision]);

  return (
    <section aria-label="Bitcoin pending transactions">
      <div className="balance-row">
        <h4>Pending transactions</h4>
        <button
          type="button"
          className="icon-btn"
          aria-label="Refresh Bitcoin pending transactions"
          title="Refresh Bitcoin pending transactions"
          disabled={disabled || state.status === 'loading'}
          onClick={() => setRevision((current) => current + 1)}
        >
          <RefreshCw size={18} />
        </button>
      </div>
      <p className="hint">
        Node mempool · address 1 only
        {state.checkedAt ? ` · Observed at ${new Date(state.checkedAt).toLocaleTimeString()}` : ''}
      </p>
      {state.status === 'loading' ? (
        <p role="status" className="hint">
          Checking pending transactions...
        </p>
      ) : null}
      {state.status === 'unavailable' ? (
        <p role="status" className="seed-warning">
          Pending activity unavailable. {state.error}
        </p>
      ) : null}
      {state.activity?.transactions.length === 0 ? (
        <p className="hint">No pending transactions observed.</p>
      ) : null}
      {state.activity?.transactions.length ? (
        <ul>
          {state.activity.transactions.map((transaction) => (
            <li key={transaction.txid}>
              <strong>
                {transaction.net > 0n ? '+' : ''}
                {btc(transaction.net)}
              </strong>
              <code style={{ display: 'block', overflowWrap: 'anywhere' }}>{transaction.txid}</code>
              <span className="hint">Transaction fee: {btc(transaction.fee)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export default function BitcoinBalance({
  wallet,
  disabled = false,
  lockSecret,
  onOpenSettings,
}: {
  wallet: BitcoinWalletSummary;
  disabled?: boolean;
  lockSecret: string;
  onOpenSettings: () => void;
}) {
  const [state, setState] = useState<BalanceState>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  const lastVerified = useRef<BalanceState | undefined>(undefined);
  const lastScope = useRef('');
  const lastScanRevision = useRef(-1);

  useEffect(() => {
    let live = true;
    const walletScope = JSON.stringify([wallet.id, wallet.network, wallet.address]);
    if (!lastScope.current.startsWith(`${walletScope}:`)) {
      lastVerified.current = undefined;
      lastScope.current = '';
      setState({ status: 'loading' });
    }
    const selectScope = (scope: string) => {
      if (lastScope.current === scope) return;
      lastVerified.current = undefined;
      lastScope.current = scope;
      setState({ status: 'loading' });
    };
    let operation: AbortController | undefined;
    let timer: number | undefined;
    const refresh = async () => {
      if (!live || document.visibilityState !== 'visible' || operation) return;
      window.clearTimeout(timer);
      const request = new AbortController();
      operation = request;
      setState((current) => ({ ...lastVerified.current, error: current.error, status: 'loading' }));
      let saved: string | null = null;
      let fromHeight: number | undefined;
      let discoveryLimit: number | undefined;
      let confirmedOnly = false;
      try {
        const backend = await getBitcoinBackend(wallet.network);
        request.signal.throwIfAborted();
        let scope = `${walletScope}:${backend}`;
        let client;
        if (backend === 'core') {
          const settings = await getBitcoinCoreSettings(wallet.network);
          scope += `:${JSON.stringify(settings)}`;
          selectScope(scope);
          saved = settings?.endpoint ?? 'Bitcoin Core RPC';
          const context = await loadBitcoinWalletRecovery(wallet.id, lockSecret);
          request.signal.throwIfAborted();
          confirmedOnly = !context.recovery.core;
          if (
            confirmedOnly &&
            lastScanRevision.current === revision &&
            lastVerified.current?.balance &&
            'confirmedOnly' in lastVerified.current.balance
          ) {
            setState(lastVerified.current);
            return;
          }
          client = await createConfiguredBitcoinCore(wallet.network);
          if (context.recovery.core) {
            fromHeight = context.recovery.core.fromHeight;
            if (context.recovery.core.discovery?.status === 'range-limit')
              discoveryLimit = context.recovery.core.rangeEnd;
            await client.restorePublicDescriptors(
              context.recovery.core,
              context.descriptors,
              request.signal,
            );
          }
        } else {
          saved = await getBitcoinEndpoint(wallet.network);
          scope += `:${saved}`;
          request.signal.throwIfAborted();
          selectScope(scope);
          if (!saved) {
            lastVerified.current = undefined;
            lastScope.current = '';
            setState({ status: 'disconnected' });
            return;
          }
          if (!(await hasBitcoinHostPermission(saved)))
            throw new Error('Permission to connect to the Bitcoin node is not granted.');
          client = createBitcoinClient(wallet.network, saved);
        }
        request.signal.throwIfAborted();
        const balance =
          client instanceof BitcoinCore
            ? confirmedOnly
              ? await client.scanConfirmedBalance(wallet.address, request.signal)
              : await client.getAccountBalance(request.signal)
            : await client.getBalance(wallet.address, request.signal);
        if (live && !request.signal.aborted) {
          const verified: BalanceState = {
            status: 'ready',
            endpoint: saved,
            balance,
            limited: fromHeight !== undefined && fromHeight > 0,
            fromHeight,
            discoveryLimit,
            checkedAt: Date.now(),
          };
          lastVerified.current = verified;
          if (confirmedOnly) lastScanRevision.current = revision;
          setState(verified);
        }
      } catch (failure) {
        if (!live || request.signal.aborted) return;
        console.error('Unable to refresh Bitcoin balance', failure);
        setState({
          ...lastVerified.current,
          status: 'unavailable',
          endpoint: saved ?? undefined,
          error: bitcoinConnectionErrorMessage(failure),
        });
      } finally {
        if (operation === request) {
          operation = undefined;
          if (live && !confirmedOnly && document.visibilityState === 'visible')
            timer = window.setTimeout(() => void refresh(), 60_000);
        }
      }
    };
    const pause = () => {
      window.clearTimeout(timer);
      operation?.abort();
      operation = undefined;
    };
    const focus = () => {
      void refresh();
    };
    const visibility = () => {
      if (document.visibilityState === 'visible') focus();
      else pause();
    };
    const invalidate = () => {
      lastVerified.current = undefined;
      lastScope.current = '';
      pause();
      focus();
    };
    const changed = (changes: Record<string, unknown>, area: string) => {
      if (
        (area === 'local' || area === 'session') &&
        (Object.hasOwn(changes, bitcoinConnectionKey(wallet.network)) ||
          Object.hasOwn(changes, bitcoinCoreConnectionKey(wallet.network)) ||
          Object.hasOwn(changes, bitcoinBackendKey(wallet.network)))
      )
        invalidate();
    };
    focus();
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visibility);
    browser.storage.onChanged.addListener(changed);
    browser.permissions.onRemoved.addListener(invalidate);
    return () => {
      live = false;
      pause();
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', visibility);
      browser.storage.onChanged.removeListener(changed);
      browser.permissions.onRemoved.removeListener(invalidate);
    };
  }, [wallet.id, wallet.network, wallet.address, lockSecret, revision]);

  return (
    <div className="bitcoin-balance">
      <div className="balance-row">
        <div role="status" aria-label="Bitcoin balance" className="bitcoin-balance-value">
          {state.balance && 'confirmedOnly' in state.balance ? (
            <>
              <span className="hint">Confirmed UTXOs only · pending activity not included</span>
              <span className="hint">
                Snapshot at block {state.balance.height} · address 1 only
              </span>
            </>
          ) : null}
          {state.balance && 'coverage' in state.balance ? (
            <span className="hint">
              Recovered account · receiving/change 0–{state.balance.coverage.rangeEnd}
            </span>
          ) : null}
          <span className={state.balance ? 'balance-amount' : 'balance-unavailable'}>
            {state.balance
              ? btc(state.balance.total)
              : state.status === 'loading'
                ? 'Loading...'
                : state.status === 'disconnected'
                  ? 'No server configured'
                  : 'Unavailable'}
          </span>
          {state.balance && state.status !== 'ready' ? (
            <span className="seed-warning" role="status">
              Last verified balance ·{' '}
              {state.checkedAt ? new Date(state.checkedAt).toLocaleTimeString() : 'time unknown'} ·{' '}
              {state.status === 'loading' ? 'checking for updates' : 'out of date'}
            </span>
          ) : null}
          {state.balance &&
          ((state.balance.pending !== null && state.balance.pending !== 0n) ||
            ('immature' in state.balance && state.balance.immature > 0n)) ? (
            <span className="hint">
              Confirmed: {btc(state.balance.confirmed)}
              {state.balance.pending === null ? '' : ` · Pending: ${btc(state.balance.pending)}`}
            </span>
          ) : null}
          {state.balance && 'immature' in state.balance && state.balance.immature > 0n ? (
            <span className="hint">
              Immature coinbase: {btc(state.balance.immature)} · included in total, not spendable
            </span>
          ) : null}
        </div>
        <div className="bitcoin-balance-actions">
          {state.status === 'disconnected' || state.status === 'unavailable' ? (
            <>
              <ArrowRight size={18} aria-hidden="true" />
              <button
                type="button"
                className="icon-btn"
                aria-label="Open Bitcoin network settings"
                title="Open Bitcoin network settings"
                disabled={disabled}
                onClick={onOpenSettings}
              >
                <Settings size={18} />
              </button>
            </>
          ) : null}
          {state.status !== 'disconnected' ? (
            <button
              type="button"
              className="icon-btn"
              aria-label="Refresh Bitcoin balance"
              title="Refresh Bitcoin balance"
              disabled={disabled || state.status === 'loading'}
              onClick={() => setRevision((current) => current + 1)}
            >
              <RefreshCw size={18} />
            </button>
          ) : null}
        </div>
      </div>
      {state.error ? <NodeConnectionAlert chain="Bitcoin" message={state.error} /> : null}
      {state.limited ? (
        <p className="seed-warning">
          Limited history from block {state.fromHeight} · earlier funds may be missing.
        </p>
      ) : null}
      {state.discoveryLimit !== undefined ? (
        <p className="seed-warning">
          Discovery limit reached at index {state.discoveryLimit} · addresses beyond the verified
          range may be missing.
        </p>
      ) : null}
      <BitcoinPendingTransactions
        key={`${wallet.id}:${wallet.network}:${wallet.address}`}
        wallet={wallet}
        disabled={disabled}
      />
      {state.endpoint ? (
        <details className="bitcoin-node-details">
          <summary>Connection details</summary>
          <p className="hint">Node: {state.endpoint}</p>
          <p className="hint">
            Node-reported balance ·{' '}
            {state.balance && 'coverage' in state.balance
              ? 'Recovered account range only'
              : 'Address 1 only'}
          </p>
          {state.balance && 'confirmedOnly' in state.balance ? (
            <p className="hint">
              Confirmed snapshot at block {state.balance.height}. Address 1 only; not full account
              discovery. Refresh rescans the UTXO set and may take time.
            </p>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}
