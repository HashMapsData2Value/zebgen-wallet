import './BitcoinWalletPanel.css';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Eye,
  EyeOff,
  Plus,
  Download,
  KeyRound,
  RefreshCw,
  Square,
} from 'lucide-react';
import bitcoinLogo from '../../../assets/bitcoin_logo.svg';
import {
  generateBitcoinMnemonic,
  normalizeBitcoinMnemonic,
  validateBitcoinWalletOptions,
  type BitcoinNetworkId,
} from '../../../lib/bitcoin/wallet/keyMaterial';
import {
  importBitcoinWallet,
  listBitcoinWallets,
  loadBitcoinWallet,
  revealBitcoinWallet,
  selectBitcoinWallet,
  loadBitcoinWalletRecovery,
  updateBitcoinWalletRecovery,
  type BitcoinWalletSummary,
} from '../../../lib/bitcoin/wallet/walletVault';
import CopyValue from '../CopyValue';
import { MnemonicWords, MnemonicConfirmation, mnemonicBackupMatches } from '../MnemonicBackup';
import NetworkBadge from '../NetworkBadge';
import { networkColor } from '../../../lib/network/networks';
import BitcoinBalance from './BitcoinBalance';
import type { BitcoinRecoveryBackup, BitcoinRecoveryMetadata } from '../../../lib/bitcoin/recovery';
import {
  createBitcoinClient,
  getBitcoinEndpoint,
  hasBitcoinHostPermission,
  getBitcoinBackend,
} from '../../../lib/bitcoin/networkConnection';
import { createConfiguredBitcoinCore } from '../../../lib/bitcoin/core/connection';

type View = 'wallet' | 'source' | 'generate' | 'import' | 'confirm' | 'reveal';
const NETWORKS: Record<BitcoinNetworkId, string> = {
  mainnet: 'Mainnet',
  signet: 'Signet',
  testnet4: 'Testnet4',
  regtest: 'Regtest',
};

export default function BitcoinWalletPanel({
  lockSecret,
  onNetworkChange,
  onOpenSettings,
  onSend,
}: {
  lockSecret: string;
  onNetworkChange?: (network: BitcoinNetworkId) => void;
  onOpenSettings: () => void;
  onSend: (wallet: BitcoinWalletSummary) => void;
}) {
  const [view, setView] = useState<View>('wallet');
  const [wallets, setWallets] = useState<BitcoinWalletSummary[]>([]);
  const [wallet, setWallet] = useState<BitcoinWalletSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mnemonic, setMnemonic] = useState('');
  const [network, setNetwork] = useState<BitcoinNetworkId>('signet');
  const [account, setAccount] = useState('0');
  const [passphrase, setPassphrase] = useState('');
  const [passphraseConfirm, setPassphraseConfirm] = useState('');
  const [confirmation, setConfirmation] = useState(['', '', '']);
  const [revealSecret, setRevealSecret] = useState('');
  const [revealed, setRevealed] = useState<{
    mnemonic: string;
    passphrase: string;
    recovery: BitcoinRecoveryMetadata;
  } | null>(null);
  const [recovery, setRecovery] = useState<BitcoinRecoveryMetadata | null>(null);
  const [backend, setBackend] = useState<'esplora' | 'core'>('esplora');
  const [recoveryStart, setRecoveryStart] = useState<'full' | 'birth' | 'custom'>('full');
  const [startHeight, setStartHeight] = useState('0');
  const [rangeEnd, setRangeEnd] = useState('999');
  const [discoverGap, setDiscoverGap] = useState(false);
  const [gapLimit, setGapLimit] = useState('20');
  const [maxRangeEnd, setMaxRangeEnd] = useState('9999');
  const [balanceRevision, setBalanceRevision] = useState(0);
  const [metadataBackup, setMetadataBackup] = useState<BitcoinRecoveryBackup | null>(null);
  const recoveryOperation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const inventoryRequest = useRef(0);
  const revealRequest = useRef(0);
  const walletScope = useRef('');

  useEffect(() => {
    if (wallet) onNetworkChange?.(wallet.network);
  }, [wallet?.network, onNetworkChange]);

  function updateWallet(next: BitcoinWalletSummary | null) {
    const scope = JSON.stringify(next);
    if (scope !== walletScope.current) {
      revealRequest.current++;
      setRevealed(null);
      setRevealSecret('');
      setRecoveryStart('full');
      setStartHeight('0');
      setRangeEnd('999');
      setDiscoverGap(false);
      setGapLimit('20');
      setMaxRangeEnd('9999');
      setView((current) => (current === 'reveal' ? 'wallet' : current));
    }
    walletScope.current = scope;
    setWallet(next);
  }

  async function refresh() {
    const request = ++inventoryRequest.current;
    const inventory = await listBitcoinWallets();
    const verified =
      inventory.activeWalletId === null
        ? null
        : await loadBitcoinWallet(inventory.activeWalletId, lockSecret);
    const context = verified ? await loadBitcoinWalletRecovery(verified.id, lockSecret) : null;
    const selectedBackend = verified ? await getBitcoinBackend(verified.network) : 'esplora';
    if (!mounted.current || request !== inventoryRequest.current) return;
    setWallets(inventory.wallets);
    const changedWallet = JSON.stringify(verified) !== walletScope.current;
    updateWallet(verified);
    setRecovery(context?.recovery ?? null);
    if (changedWallet && context?.recovery.core)
      setRangeEnd(String(context.recovery.core.rangeEnd));
    setBackend(selectedBackend);
  }

  useEffect(() => {
    mounted.current = true;
    const refreshInventory = () => {
      void refresh()
        .catch((failure) => {
          console.error('Unable to refresh Bitcoin wallet inventory', failure);
          if (mounted.current) {
            setWallet(null);
            setError('Unable to load Bitcoin wallets.');
          }
        })
        .finally(() => {
          if (mounted.current) setLoading(false);
        });
    };
    const visibility = () => {
      if (document.visibilityState === 'visible') refreshInventory();
      else {
        revealRequest.current++;
        setRevealed(null);
        setRevealSecret('');
        setView((current) => (current === 'reveal' ? 'wallet' : current));
      }
    };
    refreshInventory();
    window.addEventListener('focus', refreshInventory);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      mounted.current = false;
      inventoryRequest.current++;
      revealRequest.current++;
      recoveryOperation.current?.abort();
      window.removeEventListener('focus', refreshInventory);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [lockSecret]);

  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => {
      setRevealed(null);
      setView('wallet');
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  function reset() {
    revealRequest.current++;
    setMnemonic('');
    setPassphrase('');
    setPassphraseConfirm('');
    setConfirmation(['', '', '']);
    setRevealSecret('');
    setRevealed(null);
    setMetadataBackup(null);
    setError(null);
    setView('wallet');
  }

  function choose(next: 'generate' | 'import') {
    reset();
    setNetwork('signet');
    setAccount('0');
    if (next === 'generate') setMnemonic(generateBitcoinMnemonic());
    setView(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    try {
      const options = validateBitcoinWalletOptions({
        network,
        account: Number(account),
        passphrase,
      });
      if (view === 'generate') {
        if (passphrase !== passphraseConfirm) throw new Error('BIP39 passphrases do not match.');
        setView('confirm');
        return;
      }
      if (view === 'confirm' && !mnemonicBackupMatches(mnemonic, confirmation))
        throw new Error('Backup words do not match.');
      setBusy(true);
      const metadata: BitcoinRecoveryMetadata = {
        version: 1,
        origin: view === 'confirm' ? 'generated' : 'imported',
        birth: null,
        core: null,
      };
      let recoveryMetadata = metadata;
      if (metadata.origin === 'generated') {
        try {
          const selected = await getBitcoinBackend(network);
          let client;
          if (selected === 'core') {
            client = await createConfiguredBitcoinCore(network);
          } else if (selected === 'esplora') {
            const endpoint = await getBitcoinEndpoint(network);
            if (endpoint && (await hasBitcoinHostPermission(endpoint)))
              client = createBitcoinClient(network, endpoint);
          }
          if (client)
            recoveryMetadata = { ...metadata, birth: await client.getCheckpoint(undefined, 6) };
        } catch (failure) {
          console.error(
            'Unable to verify new Bitcoin wallet birth height; keeping it unknown',
            failure,
          );
        }
      }
      if (!mounted.current) return;
      const saved = await importBitcoinWallet(
        mnemonic,
        lockSecret,
        options,
        view === 'import' && metadataBackup ? metadataBackup : recoveryMetadata,
      );
      if (!mounted.current) return;
      inventoryRequest.current++;
      setWallets((current) => [...current.filter((item) => item.id !== saved.id), saved]);
      reset();
      await refresh();
    } catch (failure) {
      console.error('Unable to save Bitcoin wallet', failure);
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Unable to save Bitcoin wallet.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function select(id: number) {
    recoveryOperation.current?.abort();
    setBusy(true);
    setError(null);
    inventoryRequest.current++;
    try {
      await selectBitcoinWallet(id, lockSecret);
      if (mounted.current) {
        await refresh();
      }
    } catch (failure) {
      console.error('Unable to select Bitcoin wallet', failure);
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Unable to open Bitcoin wallet.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function recoverCore() {
    if (!wallet) return;
    const selected = wallet;
    const request = new AbortController();
    recoveryOperation.current?.abort();
    recoveryOperation.current = request;
    setBusy(true);
    setError(null);
    try {
      const context = await loadBitcoinWalletRecovery(selected.id, lockSecret);
      const chosenHeight =
        recoveryStart === 'full'
          ? 0
          : recoveryStart === 'birth'
            ? context.recovery.birth?.height
            : Number(startHeight);
      const chosenRange = Number(rangeEnd);
      if (
        (recoveryStart === 'custom' && startHeight.trim() === '') ||
        chosenHeight === undefined ||
        !Number.isSafeInteger(chosenHeight) ||
        chosenHeight < 0 ||
        !Number.isSafeInteger(chosenRange) ||
        chosenRange < 19 ||
        chosenRange > 9999
      )
        throw new Error('Invalid recovery starting height or address range.');
      const chosenGap = Number(gapLimit);
      const chosenMaximum = Number(maxRangeEnd);
      if (
        discoverGap &&
        (!Number.isSafeInteger(chosenGap) ||
          chosenGap < 1 ||
          chosenGap > 1000 ||
          !Number.isSafeInteger(chosenMaximum) ||
          chosenMaximum < chosenRange ||
          chosenMaximum > 9999)
      )
        throw new Error('Invalid discovery gap or maximum index.');
      const core = await createConfiguredBitcoinCore(selected.network);
      try {
        await core.createWatchWallet(request.signal);
      } catch (failure) {
        console.error(
          'Core wallet creation did not complete; verifying the existing watch-only wallet',
          failure,
        );
        request.signal.throwIfAborted();
        await core.verifyWatchWallet(request.signal);
      }
      request.signal.throwIfAborted();
      const recoveryOptions = {
        startHeight: chosenHeight,
        rangeEnd: chosenRange,
        ...(recoveryStart === 'birth' && context.recovery.birth
          ? { startCheckpoint: context.recovery.birth }
          : {}),
      };
      const receipt = discoverGap
        ? await core.discoverPublicDescriptors(context.descriptors, request.signal, {
            ...recoveryOptions,
            gapLimit: chosenGap,
            maxRangeEnd: chosenMaximum,
          })
        : await core.importPublicDescriptors(context.descriptors, request.signal, recoveryOptions);
      request.signal.throwIfAborted();
      const metadata = { ...context.recovery, core: receipt };
      await updateBitcoinWalletRecovery(selected.id, lockSecret, metadata);
      request.signal.throwIfAborted();
      if (mounted.current) {
        setRecovery(metadata);
        setRangeEnd(String(receipt.rangeEnd));
        setBalanceRevision((current) => current + 1);
      }
    } catch (failure) {
      console.error('Bitcoin Core recovery failed', failure);
      if (mounted.current && !request.signal.aborted)
        setError(failure instanceof Error ? failure.message : 'Bitcoin Core recovery failed.');
    } finally {
      if (recoveryOperation.current === request) recoveryOperation.current = null;
      if (mounted.current) setBusy(false);
    }
  }

  async function reveal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!wallet) return;
    setBusy(true);
    setError(null);
    const walletId = wallet.id;
    const request = ++revealRequest.current;
    try {
      const backup = await revealBitcoinWallet(walletId, revealSecret);
      if (
        mounted.current &&
        request === revealRequest.current &&
        document.visibilityState === 'visible'
      )
        setRevealed(backup);
    } catch (failure) {
      console.error('Unable to reveal Bitcoin recovery phrase', failure);
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Unable to reveal recovery phrase.');
    } finally {
      if (mounted.current) {
        setBusy(false);
        setRevealSecret('');
      }
    }
  }

  let mnemonicValid = false;
  try {
    normalizeBitcoinMnemonic(mnemonic);
    mnemonicValid = true;
  } catch {}

  return (
    <div className="bitcoin-wallet" aria-busy={busy}>
      {view === 'wallet' && wallets.length ? (
        <div className="account-selector">
          <label htmlFor="bitcoin-wallet-selector">Wallet</label>
          <select
            id="bitcoin-wallet-selector"
            value={wallet?.id ?? ''}
            disabled={busy || loading}
            onChange={(event) => void select(Number(event.target.value))}
          >
            <option value="" disabled>
              Select wallet
            </option>
            {wallets.map((item, index) => (
              <option key={item.id} value={item.id}>
                Wallet {index + 1} · {NETWORKS[item.network]} · Account {item.account} ·{' '}
                {item.address.slice(0, 6)}...{item.address.slice(-6)}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <section className="card" aria-labelledby="bitcoin-wallet-heading">
        <div className="bitcoin-heading">
          {view !== 'wallet' ? (
            <button
              type="button"
              className="icon-btn"
              title="Back"
              aria-label="Back"
              disabled={busy}
              onClick={() => {
                if (view === 'confirm') {
                  setConfirmation(['', '', '']);
                  setError(null);
                  setView('generate');
                } else reset();
              }}
            >
              <ArrowLeft size={18} />
            </button>
          ) : null}
          <h2 className="chain-title" id="bitcoin-wallet-heading">
            <img className="chain-logo" src={bitcoinLogo} alt="" />
            {view === 'wallet'
              ? !loading && wallets.length === 0
                ? 'Add Bitcoin address?'
                : 'Bitcoin Address'
              : view === 'confirm'
                ? 'Confirm backup'
                : view === 'reveal'
                  ? 'Recovery phrase'
                  : 'Add Bitcoin wallet'}
          </h2>
        </div>

        {view === 'wallet' ? (
          <>
            {loading ? <p className="hint">Loading Bitcoin wallets...</p> : null}
            {!loading && wallets.length === 0 ? (
              <p className="hint">
                Generate a new 24-word Bitcoin mnemonic or import an existing mnemonic.
              </p>
            ) : null}
            {wallet ? (
              <>
                <div
                  className="address-frame"
                  style={{
                    borderColor: networkColor(wallet.network),
                    boxShadow: `0 0 0 1px ${networkColor(wallet.network)}, 0 0 18px ${networkColor(wallet.network)}44`,
                  }}
                >
                  <div className="address-frame-header">
                    <div className="address-nav" aria-label="Bitcoin address navigation">
                      <span className="index-label">Address 1</span>
                    </div>
                    <div className="address-frame-actions">
                      <NetworkBadge network={wallet.network} />
                    </div>
                  </div>
                  <div className="address-row">
                    <p className="address" title={wallet.address}>
                      {wallet.address}
                    </p>
                    <CopyValue value={wallet.address} label="Bitcoin address" />
                  </div>
                  <BitcoinBalance
                    key={`balance-${wallet.id}-${balanceRevision}`}
                    wallet={wallet}
                    lockSecret={lockSecret}
                    disabled={busy}
                    onOpenSettings={onOpenSettings}
                  />
                  <details className="address-details" key={wallet.id}>
                    <summary>Address details</summary>
                    <p className="hint">Network: {NETWORKS[wallet.network]}</p>
                    <p className="hint">Account: {wallet.account}</p>
                    <p className="hint">Derivation path: {wallet.derivationPath}</p>
                    <p className="hint">Birth height: {recovery?.birth?.height ?? 'Unknown'}</p>
                    {recovery?.core ? (
                      <p className="hint">
                        Saved Core coverage:{' '}
                        {recovery.core.fromHeight === 0 ? 'Full history' : 'Limited history'} ·
                        blocks {recovery.core.fromHeight}–{recovery.core.through.height} ·
                        receiving/change indices 0–{recovery.core.rangeEnd}
                      </p>
                    ) : null}
                    {recovery?.core?.discovery ? (
                      <p className="hint">
                        Unused-address gap: {recovery.core.discovery.gapLimit} · maximum index{' '}
                        {recovery.core.discovery.maxRangeEnd} ·
                        {recovery.core.discovery.status === 'gap-found'
                          ? 'Gap found on both branches'
                          : 'Discovery limit reached'}
                      </p>
                    ) : null}
                  </details>
                </div>
                <div className="wallet-action-grid primary-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => onSend(wallet)}
                  >
                    <ArrowUpRight size={18} />
                    Send BTC
                  </button>
                </div>
                {backend === 'core' ? (
                  <fieldset className="import-form" disabled={busy}>
                    <label htmlFor="bitcoin-recovery-start">Recovery history</label>
                    <select
                      id="bitcoin-recovery-start"
                      value={recoveryStart}
                      onChange={(event) =>
                        setRecoveryStart(event.target.value as 'full' | 'birth' | 'custom')
                      }
                    >
                      <option value="full">Full history</option>
                      <option value="birth" disabled={!recovery?.birth}>
                        Saved birth height
                        {recovery?.birth ? ` · ${recovery.birth.height}` : ' · unknown'}
                      </option>
                      <option value="custom">Custom starting height</option>
                    </select>
                    {recoveryStart === 'custom' ? (
                      <>
                        <label htmlFor="bitcoin-recovery-height">Starting block height</label>
                        <input
                          id="bitcoin-recovery-height"
                          type="number"
                          min="0"
                          step="1"
                          value={startHeight}
                          onChange={(event) => setStartHeight(event.target.value)}
                        />
                      </>
                    ) : null}
                    <label htmlFor="bitcoin-recovery-range">
                      {discoverGap
                        ? 'Initial receiving/change index'
                        : 'Last receiving/change index'}
                    </label>
                    <input
                      id="bitcoin-recovery-range"
                      type="number"
                      min="19"
                      max="9999"
                      step="1"
                      value={rangeEnd}
                      onChange={(event) => setRangeEnd(event.target.value)}
                    />
                    <label className="checkbox-label" htmlFor="bitcoin-recovery-discover">
                      <input
                        id="bitcoin-recovery-discover"
                        type="checkbox"
                        checked={discoverGap}
                        onChange={(event) => setDiscoverGap(event.target.checked)}
                      />
                      Discover unused gap
                    </label>
                    {discoverGap ? (
                      <>
                        <label htmlFor="bitcoin-discovery-gap">Unused-address gap</label>
                        <input
                          id="bitcoin-discovery-gap"
                          type="number"
                          min="1"
                          max="1000"
                          step="1"
                          value={gapLimit}
                          onChange={(event) => setGapLimit(event.target.value)}
                        />
                        <label htmlFor="bitcoin-discovery-maximum">
                          Maximum receiving/change index
                        </label>
                        <input
                          id="bitcoin-discovery-maximum"
                          type="number"
                          min={rangeEnd}
                          max="9999"
                          step="1"
                          value={maxRangeEnd}
                          onChange={(event) => setMaxRangeEnd(event.target.value)}
                        />
                      </>
                    ) : null}
                    {recoveryStart !== 'full' ? (
                      <p className="seed-warning" role="status">
                        Limited history: funds received before the starting height may be missing.
                      </p>
                    ) : null}
                  </fieldset>
                ) : null}
                <div className="wallet-action-grid">
                  {backend === 'core' ? (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => void recoverCore()}
                    >
                      <RefreshCw size={18} />
                      {recoveryOperation.current ? 'Recovering...' : 'Recover with Core'}
                    </button>
                  ) : null}
                  {recoveryOperation.current ? (
                    <button
                      type="button"
                      className="icon-btn"
                      title="Cancel recovery request"
                      aria-label="Cancel recovery request"
                      onClick={() => {
                        recoveryOperation.current?.abort();
                        setError('Recovery request cancelled. Core may still be scanning.');
                      }}
                    >
                      <Square size={18} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => setView('source')}
                  >
                    <Plus size={18} />
                    Add wallet
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setView('reveal');
                    }}
                  >
                    <Eye size={18} />
                    Recovery phrase
                  </button>
                </div>
              </>
            ) : !loading ? (
              <div className="seed-choice-group" role="group" aria-label="Bitcoin mnemonic source">
                <button
                  type="button"
                  className="choice-button"
                  disabled={busy}
                  onClick={() => choose('generate')}
                >
                  <Plus size={18} />
                  Generate mnemonic
                </button>
                <button
                  type="button"
                  className="choice-button"
                  disabled={busy}
                  onClick={() => choose('import')}
                >
                  <Download size={18} />
                  Import mnemonic
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {view === 'source' ? (
          <div className="seed-choice-group" role="group" aria-label="Bitcoin mnemonic source">
            <button type="button" className="choice-button" onClick={() => choose('generate')}>
              <Plus size={18} />
              Generate mnemonic
            </button>
            <button type="button" className="choice-button" onClick={() => choose('import')}>
              <Download size={18} />
              Import mnemonic
            </button>
          </div>
        ) : null}

        {view === 'generate' || view === 'import' || view === 'confirm' ? (
          <form className="import-form" onSubmit={save}>
            <fieldset disabled={busy}>
              {view !== 'confirm' ? (
                <>
                  <label htmlFor="bitcoin-network">Network</label>
                  <select
                    id="bitcoin-network"
                    value={network}
                    onChange={(event) => setNetwork(event.target.value as BitcoinNetworkId)}
                  >
                    {Object.entries(NETWORKS).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <label htmlFor="bitcoin-account">Account</label>
                  <input
                    id="bitcoin-account"
                    type="number"
                    min="0"
                    max="2147483647"
                    step="1"
                    required
                    value={account}
                    onChange={(event) => setAccount(event.target.value)}
                  />
                  {view === 'import' ? (
                    <>
                      <label htmlFor="bitcoin-recovery-backup">Recovery metadata (optional)</label>
                      <input
                        id="bitcoin-recovery-backup"
                        type="file"
                        accept="application/json,.json"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          setMetadataBackup(null);
                          if (!file) return;
                          if (file.size > 50_000) {
                            setError('Bitcoin recovery metadata file is too large.');
                            return;
                          }
                          void file
                            .text()
                            .then((text) => {
                              const value = JSON.parse(text);
                              if (!value || value.kind !== 'zebgen-bitcoin-recovery')
                                throw new Error('Invalid Bitcoin recovery metadata file.');
                              if (mounted.current) {
                                setMetadataBackup(value);
                                setError(null);
                              }
                            })
                            .catch((failure) => {
                              console.error('Unable to read Bitcoin recovery metadata', failure);
                              if (mounted.current)
                                setError('Invalid Bitcoin recovery metadata file.');
                            });
                        }}
                      />
                      <label htmlFor="bitcoin-mnemonic">Mnemonic</label>
                      <textarea
                        id="bitcoin-mnemonic"
                        className={`mnemonic-input mnemonic-${mnemonicValid ? 'valid' : 'invalid'}`}
                        rows={4}
                        value={mnemonic}
                        onChange={(event) => setMnemonic(event.target.value)}
                        required
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        aria-invalid={mnemonic.trim().length > 0 && !mnemonicValid}
                      />
                      {mnemonic.trim() && !mnemonicValid ? (
                        <p className="error">Invalid English BIP39 mnemonic.</p>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <p className="hint">Recovery mnemonic</p>
                      <p className="seed-warning">
                        Keep this phrase private and offline. Anyone with it can spend your Bitcoin.
                      </p>
                      <MnemonicWords mnemonic={mnemonic} label="Generated Bitcoin mnemonic" />
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setMnemonic(generateBitcoinMnemonic());
                          setConfirmation(['', '', '']);
                          setError(null);
                        }}
                      >
                        <RefreshCw size={18} />
                        Regenerate mnemonic
                      </button>
                    </>
                  )}
                  <label htmlFor="bitcoin-passphrase">BIP39 passphrase (optional)</label>
                  <input
                    id="bitcoin-passphrase"
                    type="password"
                    autoComplete="off"
                    value={passphrase}
                    onChange={(event) => setPassphrase(event.target.value)}
                  />
                  {passphrase ? (
                    <p className="seed-warning">
                      Back up this passphrase separately. Losing it means losing access to this
                      wallet.
                    </p>
                  ) : null}
                  {view === 'generate' && passphrase ? (
                    <>
                      <label htmlFor="bitcoin-passphrase-confirm">Confirm BIP39 passphrase</label>
                      <input
                        id="bitcoin-passphrase-confirm"
                        type="password"
                        autoComplete="off"
                        value={passphraseConfirm}
                        onChange={(event) => setPassphraseConfirm(event.target.value)}
                        required
                      />
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="hint">
                    {NETWORKS[network]} · Account {account}
                  </p>
                  <MnemonicConfirmation
                    mnemonic={mnemonic}
                    prefix="bitcoin"
                    answers={confirmation}
                    onChange={setConfirmation}
                  />
                </>
              )}
              <button type="submit" disabled={busy || !mnemonicValid}>
                {busy
                  ? 'Saving...'
                  : view === 'generate'
                    ? 'Continue'
                    : view === 'confirm'
                      ? 'Create wallet'
                      : 'Import wallet'}
              </button>
            </fieldset>
          </form>
        ) : null}

        {view === 'reveal' ? (
          <>
            <p className="seed-warning">
              Keep this phrase private. Anyone who sees it can steal your funds.
            </p>
            {!revealed ? (
              <form className="import-form" onSubmit={reveal}>
                <label htmlFor="bitcoin-reveal-secret">Password or PIN</label>
                <input
                  id="bitcoin-reveal-secret"
                  type="password"
                  value={revealSecret}
                  onChange={(event) => setRevealSecret(event.target.value)}
                  required
                  autoComplete="off"
                  disabled={busy}
                />
                <button type="submit" disabled={busy || !revealSecret}>
                  <KeyRound size={18} />
                  {busy ? 'Revealing...' : 'Reveal'}
                </button>
              </form>
            ) : (
              <>
                <div className="seed-reveal-words" aria-label="Bitcoin recovery phrase">
                  {revealed.mnemonic.split(' ').map((word, index) => (
                    <span key={index} className="seed-word">
                      <span className="seed-word-index">{index + 1}</span>
                      {word}
                    </span>
                  ))}
                </div>
                {revealed.passphrase ? (
                  <div className="bitcoin-passphrase">
                    <strong>BIP39 passphrase</strong>
                    <span>{revealed.passphrase}</span>
                  </div>
                ) : null}
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    if (!wallet) return;
                    const backup: BitcoinRecoveryBackup = {
                      version: 1,
                      kind: 'zebgen-bitcoin-recovery',
                      network: wallet.network,
                      account: wallet.account,
                      address: wallet.address,
                      recovery: revealed.recovery,
                    };
                    const url = URL.createObjectURL(
                      new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }),
                    );
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `zebgen-bitcoin-${wallet.network}-${wallet.account}-recovery.json`;
                    link.click();
                    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                  }}
                >
                  <Download size={18} />
                  Recovery metadata
                </button>
                <button type="button" className="secondary" onClick={reset}>
                  <EyeOff size={18} />
                  Hide
                </button>
              </>
            )}
          </>
        ) : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </section>
    </div>
  );
}
