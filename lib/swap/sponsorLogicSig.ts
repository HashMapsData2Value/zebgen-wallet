import algosdk from 'algosdk';

// Fee-sponsor LogicSig from a precompiled artifact split around its template values:
// parts[0] uvarint(appId) parts[1] aliAddress parts[2] xinAddress parts[3].
export function sponsorFromParts(
  parts: readonly string[],
  appId: bigint,
  aliAddress: string,
  xinAddress: string,
  invalidAppId = 'Invalid swap application ID.',
): algosdk.LogicSigAccount {
  if (appId <= 0n || appId > 0xffffffffffffffffn) throw new Error(invalidAppId);
  const varint: number[] = [];
  for (let remaining = appId; ; ) {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    varint.push(byte | (remaining ? 128 : 0));
    if (!remaining) break;
  }
  const [head, afterApp, afterAli, tail] = parts.map((part) =>
    (part.match(/../g) ?? []).map((byte) => parseInt(byte, 16)),
  );
  return new algosdk.LogicSigAccount(
    Uint8Array.from([
      ...head,
      ...varint,
      ...afterApp,
      ...algosdk.decodeAddress(aliAddress).publicKey,
      ...afterAli,
      ...algosdk.decodeAddress(xinAddress).publicKey,
      ...tail,
    ]),
  );
}
