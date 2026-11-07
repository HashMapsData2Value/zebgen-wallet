import algosdk from 'algosdk';
import { ASA_HOLDING_RESERVE, assetId, curatedAsset } from 'leakswap-utils/dist/algorandAssets.js';
import type { AlgodEndpoint, AlgorandNetworkId } from '../network/networks';
import { verifyAlgorandGenesis } from '../network/chainIdentity';
import { createAlgodClient } from './algodClient';

export interface AssetMetadata {
  id: string;
  symbol: string;
  name: string;
  decimals: number;
  curated: boolean;
}

export interface AssetHolding {
  id: string;
  amountAtomic: string;
  frozen: boolean;
  metadata?: AssetMetadata;
  error?: string;
}

const GENESIS = {
  mainnet: 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
  testnet: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
};

export async function verifiedAssetClient(endpoint: AlgodEndpoint, network: AlgorandNetworkId) {
  const client = createAlgodClient(endpoint);
  const params = await client.getTransactionParams().do();
  verifyAlgorandGenesis(network, params.genesisID ?? '', endpoint.server);
  if (
    network !== 'localnet' &&
    algosdk.bytesToBase64(params.genesisHash ?? new Uint8Array()) !== GENESIS[network]
  )
    throw new Error('Algorand genesis hash does not match the selected asset network.');
  return { client, params };
}

export async function loadAssetMetadata(
  client: algosdk.Algodv2,
  network: AlgorandNetworkId,
  id: string,
): Promise<AssetMetadata> {
  const requested = assetId(id);
  const asset = await client.getAssetByID(requested).do();
  if (asset.index !== requested) throw new Error('Algod returned a different asset ID.');
  if (!asset.params) throw new Error('Asset metadata is unavailable.');
  const decimals = asset.params.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 19)
    throw new Error('Invalid asset precision.');
  const preferred = curatedAsset(network, id);
  if (preferred && preferred.decimals !== decimals)
    throw new Error('Curated asset precision does not match its registry entry.');
  return {
    id: requested.toString(),
    symbol: preferred?.symbol ?? asset.params.unitName?.slice(0, 32) ?? `ASA ${id}`,
    name: preferred?.name ?? asset.params.name?.slice(0, 64) ?? `Asset ${id}`,
    decimals,
    curated: Boolean(preferred),
  };
}

export async function getAlgoAssets(
  endpoint: AlgodEndpoint,
  address: string,
  network: AlgorandNetworkId,
): Promise<AssetHolding[]> {
  const { client } = await verifiedAssetClient(endpoint, network);
  const account = await client.accountInformation(address).do();
  const holdings: AssetHolding[] = [];
  const assets = account.assets ?? [];
  for (let offset = 0; offset < assets.length; offset += 8) {
    holdings.push(
      ...(await Promise.all(
        assets.slice(offset, offset + 8).map(async (holding) => {
          const base = {
            id: holding.assetId.toString(),
            amountAtomic: holding.amount.toString(),
            frozen: holding.isFrozen,
          };
          try {
            return { ...base, metadata: await loadAssetMetadata(client, network, base.id) };
          } catch (error) {
            console.error('Unable to load ASA metadata', base.id, error);
            return { ...base, error: error instanceof Error ? error.message : String(error) };
          }
        }),
      )),
    );
  }
  return holdings.sort(
    (left, right) =>
      Number(Boolean(right.metadata?.curated)) - Number(Boolean(left.metadata?.curated)),
  );
}

export async function buildAssetTransfer(
  endpoint: AlgodEndpoint,
  network: AlgorandNetworkId,
  sender: string,
  receiver: string,
  amount: bigint,
  id: string,
  optIn = false,
  note?: Uint8Array,
) {
  const assetIndex = assetId(id);
  if (amount < 0n || amount > 0xffffffffffffffffn) throw new Error('Invalid ASA amount.');
  if (optIn && (sender !== receiver || amount !== 0n))
    throw new Error('ASA opt-in must be a zero-amount self-transfer.');
  if (!optIn && amount === 0n) throw new Error('ASA transfer amount must be positive.');
  const { client, params } = await verifiedAssetClient(endpoint, network);
  const metadata = await loadAssetMetadata(client, network, id);
  const account = await client.accountInformation(sender).do();
  const holding = account.assets?.find((asset) => asset.assetId === assetIndex);
  if (optIn && holding) throw new Error('This address is already opted into the asset.');
  if (!optIn) {
    if (!holding || holding.amount < amount) throw new Error('Insufficient ASA balance.');
    if (holding.isFrozen) throw new Error('The sender ASA holding is frozen.');
    const recipient =
      sender === receiver ? account : await client.accountInformation(receiver).do();
    const target = recipient.assets?.find((asset) => asset.assetId === assetIndex);
    if (!target || target.isFrozen) throw new Error('Recipient must have an unfrozen ASA opt-in.');
  }
  const transaction = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender,
    receiver,
    amount,
    assetIndex,
    note,
    suggestedParams: params,
  });
  const reserve = optIn ? ASA_HOLDING_RESERVE : 0n;
  const minimumBalance = account.minBalance > 100_000n ? account.minBalance : 100_000n;
  if (account.amount < minimumBalance + reserve + transaction.fee)
    throw new Error(
      optIn
        ? 'Opt-in requires 0.1 ALGO additional minimum balance plus the transaction fee.'
        : 'Insufficient ALGO for the transaction fee while preserving minimum balance.',
    );
  return { transaction, asset: { ...metadata, optIn }, reserveMicroAlgos: reserve };
}
