import { pathToFileURL } from 'node:url';
import { BITCOIN_GENESIS_HASHES } from 'leakswap-utils/dist/bitcoinSwapHandshake.js';
import { createCookieCoreRpc, validateCoreRequest } from './rpc.mjs';

const maximumMessage = 950_000;

export async function handleCoreNativeMessage(message, { rpc, network }) {
  if (
    !message ||
    message.version !== 1 ||
    typeof message.id !== 'string' ||
    !/^[a-zA-Z0-9-]{1,64}$/.test(message.id) ||
    message.network !== network ||
    !Object.hasOwn(BITCOIN_GENESIS_HASHES, network) ||
    network === 'signet'
  )
    throw new Error('Invalid or unsupported Bitcoin Core helper request.');
  validateCoreRequest(message.method, message.params);
  if ((await rpc('getblockhash', [0])) !== BITCOIN_GENESIS_HASHES[network])
    throw new Error('Bitcoin Core helper genesis does not match its configured network.');
  if (['importdescriptors', 'rescanblockchain'].includes(message.method)) {
    const wallet = await rpc('getwalletinfo', []);
    if (
      wallet.private_keys_enabled !== false ||
      wallet.descriptors !== true ||
      wallet.scanning !== false
    )
      throw new Error(
        'Bitcoin Core helper requires an idle, private-keys-disabled descriptor wallet.',
      );
  }
  const result = await rpc(message.method, message.params);
  return { version: 1, id: message.id, ok: true, result };
}

async function readMessage(input) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    if (buffer.length + chunk.length > maximumMessage + 4)
      throw new Error('Bitcoin Core native message exceeds the size limit.');
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length < 4) continue;
    const length = buffer.readUInt32LE(0);
    if (length === 0 || length > maximumMessage)
      throw new Error('Invalid Bitcoin Core native message size.');
    if (buffer.length < length + 4) continue;
    if (buffer.length !== length + 4)
      throw new Error('Only one Bitcoin Core request per native invocation is supported.');
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(4)));
    } catch {
      throw new Error('Invalid Bitcoin Core native JSON message.');
    }
  }
  throw new Error('Bitcoin Core native message is incomplete.');
}

export async function runCoreNativeHost({
  input,
  output,
  rpc,
  network,
  origin,
  expectedOrigin,
  logger = console.error,
}) {
  if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(expectedOrigin ?? '') || origin !== expectedOrigin)
    throw new Error('Bitcoin Core native helper origin is not authorized.');
  const message = await readMessage(input);
  let response;
  try {
    response = await handleCoreNativeMessage(message, { rpc, network });
  } catch (error) {
    logger(error);
    response = {
      version: 1,
      id:
        typeof message?.id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(message.id)
          ? message.id
          : '',
      ok: false,
      error: 'Bitcoin Core helper request failed; see local helper logs.',
    };
  }
  let bytes = Buffer.from(JSON.stringify(response));
  if (bytes.length > maximumMessage)
    bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        id: response.id,
        ok: false,
        error: 'Bitcoin Core helper response exceeds the size limit.',
      }),
    );
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bytes.length);
  await new Promise((resolve, reject) =>
    output.write(Buffer.concat([header, bytes]), (error) => (error ? reject(error) : resolve())),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runCoreNativeHost({
      input: process.stdin,
      output: process.stdout,
      origin: process.argv[2],
      expectedOrigin: process.env.ZEBGEN_BITCOIN_EXTENSION_ORIGIN,
      network: process.env.ZEBGEN_BITCOIN_NETWORK,
      rpc: createCookieCoreRpc({
        endpoint: process.env.ZEBGEN_BITCOIN_RPC_URL,
        cookieFile: process.env.ZEBGEN_BITCOIN_COOKIE_FILE,
      }),
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
