import algosdk from 'algosdk';
import { getNetworkSettings } from '../network/networkStore';
import { verifyAlgorandGenesis } from '../network/chainIdentity';
import { bytesToBase64 } from '../provider/base64';

export async function connectVerifiedAlgod(
  options: {
    signal?: AbortSignal;
    expectedGenesisHash?: string;
    mismatch?: string;
    settings?: Awaited<ReturnType<typeof getNetworkSettings>>;
    algod?: algosdk.Algodv2;
  } = {},
) {
  const settings = options.settings ?? (await getNetworkSettings());
  const endpoint = settings.algorand.algod;
  const algod =
    options.algod ?? new algosdk.Algodv2(endpoint.token, endpoint.server, endpoint.port);
  const suggested = await (options.signal
    ? algod.getTransactionParams().do(undefined, { signal: options.signal })
    : algod.getTransactionParams().do());
  verifyAlgorandGenesis(settings.algorand.network, suggested.genesisID ?? '', endpoint.server);
  const genesisHash = suggested.genesisHash ? bytesToBase64(suggested.genesisHash) : '';
  if (
    options.mismatch !== undefined &&
    (!genesisHash ||
      (options.expectedGenesisHash !== undefined && genesisHash !== options.expectedGenesisHash))
  )
    throw new Error(options.mismatch);
  return { settings, endpoint, algod, suggested, genesisHash };
}
