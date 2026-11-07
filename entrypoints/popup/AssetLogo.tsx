import { CURATED_ASSETS } from 'leakswap-utils/dist/algorandAssets.js';

const logos: Record<string, string> = {
  USDC: '/tokens/usdc.png',
  GOLD$: '/tokens/gold.png',
  SILVER$: '/tokens/silver.png',
};

export default function AssetLogo({ assetId, network }: { assetId: string; network?: string }) {
  const asset = CURATED_ASSETS.find(
    (entry) => entry.id === assetId && (network === undefined || entry.network === network),
  );
  const src = asset && logos[asset.symbol];
  return src ? (
    <img
      src={src}
      alt=""
      data-asset-logo={assetId}
      width={22}
      height={22}
      style={{ objectFit: 'contain', verticalAlign: 'middle', flexShrink: 0, marginRight: 6 }}
    />
  ) : null;
}
