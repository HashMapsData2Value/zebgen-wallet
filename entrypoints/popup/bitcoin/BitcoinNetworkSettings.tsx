import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Save } from 'lucide-react';
import NodeConnectionAlert from '../NodeConnectionAlert';
import { nodeConnectionErrorMessage } from '../../../lib/network/nodeConnectionErrors';
import { BitcoinCore } from '../../../lib/bitcoin/core/client';
import { createHttpCoreRpc } from '../../../lib/bitcoin/core/httpTransport';
import {
  getBitcoinCoreFormDefaults,
  getBitcoinCoreSettings,
  saveBitcoinCoreConnection,
} from '../../../lib/bitcoin/core/connection';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import {
  createBitcoinClient,
  DEFAULT_BITCOIN_ENDPOINTS,
  getBitcoinEndpoint,
  saveBitcoinEndpoint,
  getBitcoinBackend,
  saveBitcoinBackend,
  type BitcoinBackend,
} from '../../../lib/bitcoin/networkConnection';
import type { BitcoinNetworkId } from '../../../lib/bitcoin/wallet/keyMaterial';
import { ensureHostPermissions } from '../../../lib/network/hostPermissions';
import { networkColor, networkLabel } from '../../../lib/network/networks';

type ProbeState = { status: 'idle' | 'testing' | 'ok' | 'error'; message?: string };

export default function BitcoinNetworkSettings({
  initialNetwork,
  lockSecret,
}: {
  initialNetwork: BitcoinNetworkId;
  lockSecret: string;
}) {
  const [network, setNetwork] = useState(initialNetwork);
  const [endpoint, setEndpoint] = useState(DEFAULT_BITCOIN_ENDPOINTS[initialNetwork]);
  const [savedEndpoint, setSavedEndpoint] = useState<string | null>(null);
  const [backend, setBackend] = useState<BitcoinBackend>('esplora');
  const [savedBackend, setSavedBackend] = useState<BitcoinBackend>('esplora');
  const [coreUrl, setCoreUrl] = useState('http://127.0.0.1:8332/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [probe, setProbe] = useState<ProbeState>({ status: 'idle' });
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setPassword('');
    void Promise.all([
      getBitcoinEndpoint(network),
      getBitcoinBackend(network),
      getBitcoinCoreSettings(network),
    ])
      .then(([saved, selected, core]) => {
        if (!live) return;
        setEndpoint(saved ?? DEFAULT_BITCOIN_ENDPOINTS[network]);
        setSavedEndpoint(saved);
        setBackend(selected);
        setSavedBackend(selected);
        const defaults = getBitcoinCoreFormDefaults(network, core);
        setCoreUrl(defaults.endpoint);
        setUsername(defaults.username);
        setPassword(defaults.password);
      })
      .catch((failure) => {
        if (!live) return;
        console.error('Unable to load Bitcoin network settings', failure);
        setProbe({ status: 'error', message: 'Unable to load Bitcoin network settings.' });
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      operation.current?.abort();
    };
  }, [network]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = new AbortController();
    operation.current?.abort();
    operation.current = request;
    setProbe({ status: 'testing' });
    try {
      let client;
      if (backend === 'core') {
        const rpc = createHttpCoreRpc({ endpoint: coreUrl, username, password });
        await ensureHostPermissions([coreUrl.trim()]);
        const identity = {
          network,
          genesisHash: BITCOIN_GENESIS_HASHES[network],
          signetChallenge: '',
        };
        client = new BitcoinCore(identity, rpc);
      } else {
        client = createBitcoinClient(network, endpoint);
        await ensureHostPermissions([endpoint.trim()]);
      }
      request.signal.throwIfAborted();
      await client.getNetworkIdentity(request.signal);
      request.signal.throwIfAborted();
      if (backend === 'esplora') await saveBitcoinEndpoint(network, endpoint);
      if (backend === 'core')
        await saveBitcoinCoreConnection(
          network,
          { endpoint: coreUrl, username, password },
          lockSecret,
        );
      else await saveBitcoinCoreConnection(network, null, lockSecret);
      await saveBitcoinBackend(network, backend);
      request.signal.throwIfAborted();
      if (backend === 'esplora') setSavedEndpoint(endpoint.trim());
      setSavedBackend(backend);
      setPassword(
        backend === 'core'
          ? getBitcoinCoreFormDefaults(network, { endpoint: coreUrl, username }).password
          : '',
      );
      setProbe({ status: 'ok', message: `Server verified · ${networkLabel(network)}` });
    } catch (failure) {
      if (request.signal.aborted) return;
      console.error('Unable to save Bitcoin network settings', failure);
      setProbe({
        status: 'error',
        message: nodeConnectionErrorMessage(failure),
      });
    }
  }

  async function disconnect() {
    const request = new AbortController();
    operation.current?.abort();
    operation.current = request;
    setProbe({ status: 'testing' });
    try {
      await saveBitcoinEndpoint(network, null);
      await saveBitcoinCoreConnection(network, null, lockSecret);
      await saveBitcoinBackend(network, null);
      request.signal.throwIfAborted();
      setSavedEndpoint(null);
      setBackend('esplora');
      setSavedBackend('esplora');
      setPassword('');
      setProbe({ status: 'idle' });
    } catch (failure) {
      if (request.signal.aborted) return;
      console.error('Unable to disconnect Bitcoin node', failure);
      setProbe({ status: 'error', message: 'Unable to disconnect Bitcoin node.' });
    }
  }

  const busy = loading || probe.status === 'testing';
  return (
    <section
      className="card net-section bitcoin-network-settings"
      aria-labelledby="bitcoin-network-heading"
    >
      <h3 className="net-heading" id="bitcoin-network-heading">
        Bitcoin Network
      </h3>
      <div className="net-tabs" role="group" aria-label="Bitcoin network">
        {(Object.keys(DEFAULT_BITCOIN_ENDPOINTS) as BitcoinNetworkId[]).map((id) => {
          const active = network === id;
          const color = networkColor(id);
          return (
            <button
              key={id}
              type="button"
              className={`choice-button net-tab${active ? ' net-tab-active' : ''}`}
              aria-pressed={active}
              disabled={busy}
              style={
                active
                  ? {
                      borderColor: color,
                      color,
                      boxShadow: `0 0 0 1px ${color}, 0 0 12px ${color}55`,
                    }
                  : undefined
              }
              onClick={() => {
                if (active) return;
                setLoading(true);
                setProbe({ status: 'idle' });
                setSavedEndpoint(null);
                setEndpoint(DEFAULT_BITCOIN_ENDPOINTS[id]);
                setNetwork(id);
              }}
            >
              {networkLabel(id)}
            </button>
          );
        })}
      </div>
      <form onSubmit={save}>
        <label className="net-label" htmlFor="bitcoin-backend">
          Backend
        </label>
        <select
          id="bitcoin-backend"
          value={backend}
          disabled={busy}
          onChange={(event) => {
            setBackend(event.target.value as BitcoinBackend);
            setProbe({ status: 'idle' });
          }}
        >
          <option value="esplora">Esplora API</option>
          <option value="core" disabled={network === 'signet'}>
            Bitcoin Core RPC
          </option>
        </select>
        {backend === 'esplora' ? (
          <>
            <label className="net-label" htmlFor="bitcoin-node-endpoint">
              Server
            </label>
            <input
              id="bitcoin-node-endpoint"
              type="url"
              required
              value={endpoint}
              disabled={busy}
              placeholder={network === 'regtest' ? 'http://127.0.0.1:3000' : undefined}
              onChange={(event) => {
                setEndpoint(event.target.value);
                setProbe({ status: 'idle' });
              }}
              autoComplete="off"
              spellCheck={false}
            />
            <p className="hint">This server can see your queried Bitcoin address.</p>
          </>
        ) : (
          <>
            <label className="net-label" htmlFor="bitcoin-core-endpoint">
              RPC URL
            </label>
            <input
              id="bitcoin-core-endpoint"
              type="url"
              required
              value={coreUrl}
              disabled={busy}
              onChange={(event) => {
                setCoreUrl(event.target.value);
                setProbe({ status: 'idle' });
              }}
              autoComplete="off"
              spellCheck={false}
            />
            <label className="net-label" htmlFor="bitcoin-core-username">
              RPC username
            </label>
            <input
              id="bitcoin-core-username"
              required
              value={username}
              disabled={busy}
              onChange={(event) => {
                setUsername(event.target.value);
                setProbe({ status: 'idle' });
              }}
              autoComplete="off"
              spellCheck={false}
            />
            <label className="net-label" htmlFor="bitcoin-core-password">
              RPC password
            </label>
            <input
              id="bitcoin-core-password"
              type="password"
              required
              value={password}
              disabled={busy}
              onChange={(event) => {
                setPassword(event.target.value);
                setProbe({ status: 'idle' });
              }}
              autoComplete="off"
            />
            <p className="hint">
              Password saved encrypted under your Zebgen password. Remote RPC requires HTTPS. Core
              Signet is not yet supported.
            </p>
          </>
        )}
        <button type="submit" className="secondary" disabled={busy}>
          <Save size={18} />
          {probe.status === 'testing' ? 'Testing...' : 'Save and test'}
        </button>
        {probe.status === 'ok' ? (
          <p className="probe-ok" role="status">
            {probe.message}
          </p>
        ) : null}
        {probe.status === 'error' ? (
          <NodeConnectionAlert
            chain="Bitcoin"
            message={probe.message ?? 'Unable to reach the configured node.'}
          />
        ) : null}
        {savedEndpoint || savedBackend === 'core' ? (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void disconnect()}
          >
            Remove server
          </button>
        ) : null}
      </form>
    </section>
  );
}
