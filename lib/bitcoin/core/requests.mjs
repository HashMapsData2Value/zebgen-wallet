const hashPattern = /^[0-9a-f]{64}$/;
const walletName = 'zebgen-watchonly';

export function isPublicCoreDescriptor(value) {
  return (
    typeof value === 'string' &&
    /^wpkh\((?:(?:xpub|tpub)[1-9A-HJ-NP-Za-km-z]{107}\/[01]\/\*|0[23][0-9a-f]{64})\)(?:#[a-z0-9]{8})?$/.test(
      value,
    )
  );
}

export function validateCoreRequest(method, params) {
  if (!Array.isArray(params)) throw new Error('Invalid Bitcoin Core parameters.');
  const hash = (value) => typeof value === 'string' && hashPattern.test(value);
  const integer = (value) => Number.isSafeInteger(value) && value >= 0;
  const valid = {
    createwallet: () =>
      JSON.stringify(params) === JSON.stringify([walletName, true, true, '', false, true, true]),
    getwalletinfo: () => params.length === 0,
    listdescriptors: () => params.length === 1 && params[0] === false,
    rescanblockchain: () => params.length === 1 && integer(params[0]),
    getdescriptorinfo: () => params.length === 1 && isPublicCoreDescriptor(params[0]),
    importdescriptors: () =>
      params.length === 1 &&
      Array.isArray(params[0]) &&
      ((params[0].length === 1 &&
        params[0][0] &&
        Object.keys(params[0][0]).sort().join(',') === 'active,desc,timestamp' &&
        /^wpkh\(0[23][0-9a-f]{64}\)#[a-z0-9]{8}$/.test(params[0][0].desc) &&
        params[0][0].active === false &&
        params[0][0].timestamp === 0) ||
        (params[0].length === 2 &&
          params[0].every(
            (entry, index) =>
              entry &&
              Object.keys(entry).sort().join(',') === 'active,desc,internal,range,timestamp' &&
              isPublicCoreDescriptor(entry.desc) &&
              integer(entry.timestamp) &&
              entry.timestamp <= 0xffffffff &&
              entry.active === true &&
              entry.internal === (index === 1) &&
              entry.desc.includes(`/${index}/*)`) &&
              Array.isArray(entry.range) &&
              entry.range.length === 2 &&
              entry.range[0] === 0 &&
              integer(entry.range[1]) &&
              entry.range[1] >= 19 &&
              entry.range[1] <= 19999,
          ))),
    getaddressinfo: () =>
      params.length === 1 &&
      typeof params[0] === 'string' &&
      /^(?:bc1q|tb1q|bcrt1q)[a-z0-9]{38}$/.test(params[0]),
    listunspent: () =>
      (params.length === 5 &&
        params[0] === 0 &&
        params[1] === 9999999 &&
        Array.isArray(params[2]) &&
        params[2].length === 0 &&
        params[3] === true &&
        params[4] &&
        typeof params[4] === 'object' &&
        !Array.isArray(params[4]) &&
        Object.keys(params[4]).sort().join(',') === 'include_immature_coinbase,maximumCount' &&
        params[4].include_immature_coinbase === true &&
        params[4].maximumCount === 501) ||
      (params.length === 4 &&
        params[0] === 0 &&
        params[1] === 9999999 &&
        Array.isArray(params[2]) &&
        params[2].length === 1 &&
        typeof params[2][0] === 'string' &&
        /^(?:bc1q|tb1q|bcrt1q)[a-z0-9]{38}$/.test(params[2][0]) &&
        params[3] === true),
    gettransaction: () => params.length === 2 && hash(params[0]) && params[1] === true,
    listsinceblock: () =>
      (params.length === 4 || (params.length === 5 && params[4] === true)) &&
      hash(params[0]) &&
      params[1] === 1 &&
      params[2] === true &&
      params[3] === false,
    getblockchaininfo: () => params.length === 0,
    getrawmempool: () => params.length === 2 && params[0] === false && params[1] === true,
    scantxoutset: () =>
      params.length === 2 &&
      params[0] === 'start' &&
      Array.isArray(params[1]) &&
      params[1].length === 1 &&
      typeof params[1][0] === 'string' &&
      /^addr\((?:bc1q|tb1q|bcrt1q)[a-z0-9]{38}\)$/.test(params[1][0]),
    getblockhash: () => params.length === 1 && integer(params[0]),
    getblockheader: () => params.length === 2 && hash(params[0]) && params[1] === true,
    gettxout: () =>
      params.length === 3 &&
      hash(params[0]) &&
      integer(params[1]) &&
      params[1] <= 0xffffffff &&
      typeof params[2] === 'boolean',
    getrawtransaction: () =>
      (params.length === 2 || (params.length === 3 && hash(params[2]))) &&
      hash(params[0]) &&
      params[1] === false,
    estimatesmartfee: () =>
      params.length === 2 &&
      integer(params[0]) &&
      params[0] >= 1 &&
      params[0] <= 1008 &&
      params[1] === 'conservative',
    sendrawtransaction: () =>
      params.length === 1 &&
      typeof params[0] === 'string' &&
      params[0].length >= 20 &&
      params[0].length <= 800_000 &&
      /^(?:[0-9a-f]{2})+$/.test(params[0]),
  };
  if (!Object.hasOwn(valid, method) || !valid[method]())
    throw new Error('Unsupported or invalid Bitcoin Core request.');
}
