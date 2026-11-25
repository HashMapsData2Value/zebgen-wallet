export interface ConnectAccounts {
  algoAddress: string | null;
  moneroAddress: string | null;
}

export default function ConnectDisclosure({
  accounts,
  choices,
  disabled = false,
  onChange,
  chains,
}: {
  accounts: (ConnectAccounts & { moneroWalletId?: number | null }) | null;
  choices?: {
    algo: { id: number; address: string }[];
    monero: { id: number; address: string }[];
  } | null;
  disabled?: boolean;
  chains?: ('algorand' | 'monero' | 'bitcoin')[];
  onChange?: (accounts: {
    algoAddress: string | null;
    moneroAddress: string | null;
    moneroWalletId: number | null;
  }) => void;
}) {
  const shareMonero = chains === undefined || chains.includes('monero');
  return (
    <div>
      {chains ? (
        <p>
          Requested chains:{' '}
          {chains
            .map((chain) => ({ algorand: 'Algorand', monero: 'Monero', bitcoin: 'Bitcoin' })[chain])
            .join(' / ')}
        </p>
      ) : null}
      <p>
        This site will see only the public addresses you choose below when you connect. Connecting
        does not share your mnemonic, private spend keys
        {shareMonero ? ', or Monero private view key' : ''}, and does not authorize transactions.
      </p>
      {shareMonero ? (
        <details>
          <summary>Private keys</summary>
          <p>
            A Monero private view key is shared only later through a separately approved
            swap-sharing request.
          </p>
        </details>
      ) : chains?.includes('bitcoin') ? (
        <p>
          No Bitcoin funding address is shared by this connection. Bitcoin funding wallets are
          reviewed separately. This site will see whether an active Bitcoin wallet exists and which
          network it uses.
        </p>
      ) : null}
      <p>
        Choose the wallets to share with this site. Only explicitly shared wallets become active
        wallets in Zebgen. Other sites connected to different wallets will require reconnection.
      </p>
      {accounts && choices && onChange ? (
        <div className="connect-wallet-pickers">
          {choices.algo.length > 1 ? (
            <label>
              Algorand wallet
              <select
                aria-label="Algorand wallet"
                disabled={disabled || choices.algo.length === 0}
                value={accounts.algoAddress ?? ''}
                onChange={(event) =>
                  onChange({
                    ...accounts,
                    moneroWalletId: accounts.moneroWalletId ?? null,
                    algoAddress: event.target.value || null,
                  })
                }
              >
                {!choices.algo.length ? <option value="">No Algorand wallet</option> : null}
                {choices.algo.map((wallet) => (
                  <option key={wallet.id} value={wallet.address}>
                    Wallet {wallet.id}: {wallet.address}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {shareMonero && choices.monero.length > 0 ? (
            <label>
              Share a Monero address (optional)
              <select
                aria-label="Monero wallet"
                disabled={disabled || choices.monero.length === 0}
                value={accounts.moneroWalletId ?? ''}
                onChange={(event) => {
                  const wallet =
                    event.target.value === ''
                      ? undefined
                      : choices.monero.find(
                          (candidate) => candidate.id === Number(event.target.value),
                        );
                  onChange({
                    ...accounts,
                    moneroWalletId: wallet?.id ?? null,
                    moneroAddress: wallet?.address ?? null,
                  });
                }}
              >
                <option value="">Do not share a Monero address</option>
                {choices.monero.map((wallet) => (
                  <option key={wallet.id} value={wallet.id}>
                    Wallet {wallet.id}: {wallet.address}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      {accounts ? (
        <dl>
          <dt>Public ALGO address</dt>
          <dd style={{ overflowWrap: 'anywhere', marginInlineStart: 0 }}>
            {accounts.algoAddress ??
              'No ALGO account. Create or import one in Zebgen before swapping.'}
          </dd>
          {shareMonero && accounts.moneroAddress ? (
            <>
              <dt>Public Monero address</dt>
              <dd style={{ overflowWrap: 'anywhere', marginInlineStart: 0 }}>
                {accounts.moneroAddress}
              </dd>
            </>
          ) : null}
        </dl>
      ) : (
        <p role="status">Loading active accounts...</p>
      )}
    </div>
  );
}
