import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Plus, RefreshCw } from 'lucide-react';
import { CURATED_ASSETS, formatAssetAmount } from 'leakswap-utils/dist/algorandAssets.js';
import {
  getAlgoAssets,
  loadAssetMetadata,
  verifiedAssetClient,
  type AssetHolding,
  type AssetMetadata,
} from '../../lib/algorand/assets';
import {
  networkLabel,
  type AlgodEndpoint,
  type AlgorandNetworkId,
} from '../../lib/network/networks';
import TransactionBuilder from './TransactionBuilder';
import AssetLogo from './AssetLogo';

interface Props {
  address: string;
  addressIndex: number;
  lockSecret: string;
  network: AlgorandNetworkId;
  endpoint: AlgodEndpoint;
}

export default function AlgorandAssets(props: Props) {
  const [holdings, setHoldings] = useState<AssetHolding[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [assetId, setAssetId] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<{ asset: AssetMetadata; optIn: boolean } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const scope = JSON.stringify([props.address, props.network, props.endpoint]);
  // USDC is always listed for the selected Algorand network, opted in or not.
  const pinned = CURATED_ASSETS.filter(
    (asset) => asset.network === props.network && asset.symbol === 'USDC',
  );
  const suggested = CURATED_ASSETS.filter(
    (asset) => asset.network === props.network && !pinned.includes(asset),
  );
  const notOptedIn = holdings
    ? pinned.filter((asset) => !holdings.some((holding) => holding.id === asset.id))
    : [];
  const activeScope = useRef(scope);
  activeScope.current = scope;
  useEffect(() => {
    activeScope.current = scope;
    let active = true;
    let pending = false;
    setHoldings(null);
    setError('');
    setSelected(null);
    setAdding(false);
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const next = await getAlgoAssets(props.endpoint, props.address, props.network);
        if (active) {
          setHoldings(next);
          setError('');
        }
      } catch (failure) {
        console.error('Unable to load Algorand assets', failure);
        if (active) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        pending = false;
      }
    }
    void load();
    const timer = window.setInterval(load, 5000);
    return () => {
      active = false;
      activeScope.current = '';
      window.clearInterval(timer);
    };
  }, [scope, refresh]);

  async function lookup(id = assetId) {
    const requestedScope = scope;
    setBusy(true);
    setError('');
    try {
      const { client } = await verifiedAssetClient(props.endpoint, props.network);
      const asset = await loadAssetMetadata(client, props.network, id);
      if (requestedScope !== activeScope.current) return;
      setSelected({ asset, optIn: true });
    } catch (failure) {
      console.error('Unable to look up ASA', failure);
      if (requestedScope === activeScope.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (requestedScope === activeScope.current) setBusy(false);
    }
  }

  return (
    <section className="algorand-assets" aria-label="Algorand assets">
      <div className="asset-heading">
        <h3>Assets on Algorand {networkLabel(props.network)}</h3>
        <div className="asset-heading-actions">
          <button
            type="button"
            className="icon-btn"
            title="Refresh asset balances"
            aria-label="Refresh asset balances"
            onClick={() => setRefresh((value) => value + 1)}
          >
            <RefreshCw size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Opt in to an asset"
            aria-label="Opt in to an asset"
            onClick={() => {
              setAdding(!adding);
              setSelected(null);
            }}
          >
            <Plus size={16} />
          </button>
        </div>
      </div>
      {selected ? (
        <>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setSelected(null);
              setRefresh((value) => value + 1);
            }}
          >
            <ArrowLeft size={16} />
            Assets
          </button>
          <TransactionBuilder
            key={`${scope}:${selected.asset.id}:${selected.optIn}`}
            chain="algorand"
            sender={props.address}
            addressIndex={props.addressIndex}
            lockSecret={props.lockSecret}
            endpoint={props.endpoint}
            network={props.network}
            asset={selected.asset}
            optIn={selected.optIn}
          />
        </>
      ) : (
        <>
          {holdings === null && !error ? <p role="status">Loading assets...</p> : null}
          {notOptedIn.map((asset) => (
            <div className="asset-row" key={asset.id}>
              <div>
                <strong>
                  <AssetLogo assetId={asset.id} network={props.network} />
                  {asset.symbol}
                </strong>
                <p className="hint">ID {asset.id} · Curated</p>
                <span>Not opted in</span>
              </div>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                aria-label={`Opt in to ${asset.symbol}`}
                onClick={() => void lookup(asset.id)}
              >
                Opt in
              </button>
            </div>
          ))}
          {holdings?.length === 0 && notOptedIn.length === 0 ? (
            <p className="hint">No opted-in assets</p>
          ) : null}
          {holdings?.map((holding) => (
            <div className="asset-row" key={holding.id}>
              <div>
                <strong>
                  {holding.metadata?.curated ? (
                    <AssetLogo assetId={holding.id} network={props.network} />
                  ) : null}
                  {holding.metadata?.symbol ?? `ASA ${holding.id}`}
                </strong>
                <p className="hint">
                  ID {holding.id}
                  {holding.metadata?.curated ? ' · Curated' : ' · Unverified asset'}
                  {holding.frozen ? ' · Frozen' : ''}
                </p>
                <span>
                  {holding.metadata
                    ? formatAssetAmount(BigInt(holding.amountAtomic), holding.metadata.decimals)
                    : `${holding.amountAtomic} atomic units`}
                </span>
                {holding.error ? <p className="error">{holding.error}</p> : null}
              </div>
              <button
                type="button"
                className="icon-btn"
                disabled={
                  !holding.metadata || holding.frozen || BigInt(holding.amountAtomic) === 0n
                }
                title={`Send ${holding.metadata?.symbol ?? holding.id}`}
                aria-label={`Send ${holding.metadata?.symbol ?? holding.id}`}
                onClick={() =>
                  holding.metadata && setSelected({ asset: holding.metadata, optIn: false })
                }
              >
                <ArrowUpRight size={16} />
              </button>
            </div>
          ))}
          {adding ? (
            <form
              className="import-form"
              onSubmit={(event) => {
                event.preventDefault();
                void lookup();
              }}
            >
              {suggested.length ? (
                <>
                  <label htmlFor="preferred-asset">
                    <AssetLogo assetId={assetId} network={props.network} />
                    Preferred asset
                  </label>
                  <select
                    id="preferred-asset"
                    value={
                      CURATED_ASSETS.some(
                        (asset) => asset.network === props.network && asset.id === assetId,
                      )
                        ? assetId
                        : ''
                    }
                    onChange={(event) => setAssetId(event.target.value)}
                  >
                    <option value="">Custom asset ID</option>
                    {suggested.map((asset) => (
                      <option key={asset.id} value={asset.id}>
                        {asset.symbol} · {asset.id}
                      </option>
                    ))}
                  </select>
                </>
              ) : null}
              <label htmlFor="asset-id">Asset ID</label>
              <input
                id="asset-id"
                inputMode="numeric"
                value={assetId}
                onChange={(event) => setAssetId(event.target.value)}
                required
              />
              <p className="privacy-notice">
                Opt-in reserves an additional 0.1 ALGO and requires an ALGO transaction fee. Asset
                names are not proof of identity.
              </p>
              <button type="submit" disabled={busy}>
                {busy ? 'Loading...' : 'Review asset'}
              </button>
            </form>
          ) : null}
        </>
      )}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
