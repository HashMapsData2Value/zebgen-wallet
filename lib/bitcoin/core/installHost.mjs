import { mkdir, writeFile, unlink, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCookieCoreRpc } from './rpc.mjs';

const hostName = 'org.zebgen.bitcoin_core';

function shellQuote(value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value))
    throw new Error('Invalid Core host configuration.');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function planCoreHostInstallation({
  extensionId,
  network,
  endpoint,
  cookieFile,
  browser = 'chromium',
  home = homedir(),
  node = process.execPath,
  platform = process.platform,
}) {
  if (platform !== 'darwin')
    throw new Error('This Core host installer currently supports macOS only.');
  if (
    !/^[a-p]{32}$/.test(extensionId ?? '') ||
    !['mainnet', 'testnet4', 'regtest'].includes(network) ||
    !['chrome', 'chromium'].includes(browser)
  )
    throw new Error(
      'Core host needs a valid Chromium extension ID, supported network and browser.',
    );
  if (!isAbsolute(home) || !isAbsolute(node)) throw new Error('Core host paths must be absolute.');
  createCookieCoreRpc({ endpoint, cookieFile });
  const directory = join(
    home,
    'Library',
    'Application Support',
    browser === 'chrome' ? 'Google/Chrome' : 'Chromium',
    'NativeMessagingHosts',
  );
  const launcherPath = join(directory, `${hostName}.sh`);
  const origin = `chrome-extension://${extensionId}/`;
  const manifest = {
    name: hostName,
    description: 'Zebgen local Bitcoin Core watch-only helper',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: [origin],
  };
  const environment = {
    ZEBGEN_BITCOIN_EXTENSION_ORIGIN: origin,
    ZEBGEN_BITCOIN_NETWORK: network,
    ZEBGEN_BITCOIN_RPC_URL: endpoint,
    ZEBGEN_BITCOIN_COOKIE_FILE: cookieFile,
  };
  const launcher = [
    '#!/bin/sh',
    ...Object.entries(environment).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    `exec ${shellQuote(node)} ${shellQuote(fileURLToPath(new URL('./nativeHost.mjs', import.meta.url)))} "$@"`,
    '',
  ].join('\n');
  return { manifestPath: join(directory, `${hostName}.json`), launcherPath, manifest, launcher };
}

export async function installCoreHost(plan) {
  for (const path of [plan.manifestPath, plan.launcherPath]) {
    try {
      await access(path);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('Core native host already exists; inspect it before replacing it.');
  }
  await mkdir(fileURLToPath(new URL('.', pathToFileURL(plan.manifestPath))), { recursive: true });
  await writeFile(plan.launcherPath, plan.launcher, { mode: 0o700, flag: 'wx' });
  try {
    await writeFile(plan.manifestPath, JSON.stringify(plan.manifest, null, 2), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    await unlink(plan.launcherPath);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const values = {};
    let install = false;
    for (let index = 2; index < process.argv.length; index++) {
      const argument = process.argv[index];
      if (argument === '--install') {
        install = true;
        continue;
      }
      if (
        !['--extension-id', '--network', '--endpoint', '--cookie-file', '--browser'].includes(
          argument,
        ) ||
        !process.argv[index + 1]
      )
        throw new Error(
          'Usage: node lib/bitcoin/core/installHost.mjs [--install] --extension-id ID --network NETWORK --endpoint LOOPBACK_URL --cookie-file ABSOLUTE_PATH [--browser chrome|chromium]',
        );
      values[argument] = process.argv[++index];
    }
    const plan = planCoreHostInstallation({
      extensionId: values['--extension-id'],
      network: values['--network'],
      endpoint: values['--endpoint'],
      cookieFile: values['--cookie-file'],
      browser: values['--browser'] ?? 'chromium',
    });
    if (install) await installCoreHost(plan);
    console.log(JSON.stringify({ installed: install, ...plan }, null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
