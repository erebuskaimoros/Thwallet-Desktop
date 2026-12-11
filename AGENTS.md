# Thwallet Desktop Agent Notes

## Project identity

- This checkout owns the Desktop Thwallet product line (Electron + React + TypeScript).
- It is a public GitHub fork of `asgardex/asgardex-desktop` (MIT License).
- `origin` is `https://github.com/erebuskaimoros/Thwallet-Desktop.git` and is the only
  push target.
- `upstream` is `https://github.com/asgardex/asgardex-desktop.git` and is fetch-only
  (`pushurl = DISABLED`). Never push to ASGARDEX.
- Preserve the MIT license, upstream Git history, and attribution.
- Thwallet is independent and must not claim official THORChain, Nine Realms,
  ASGARDEX, or Horizontal Systems endorsement.

## Cross-platform parity

- Thwallet spans three first-class products:
  - Android: `https://github.com/erebuskaimoros/Thwallet`
  - iOS: `https://github.com/erebuskaimoros/Thwallet-iOS`
  - Desktop: `https://github.com/erebuskaimoros/Thwallet-Desktop`
- Keep HD derivation paths, quote validation, zero-affiliate policy, and
  user-visible safety behavior equivalent across Android, iOS, and Desktop.
- Verified 15-chain account-0, index-0 mainnet HD derivation parity
  (`src/shared/utils/derivationParity.test.ts`):
  - `THOR`: `m/44'/931'/0'/0/0` (`thor1...`)
  - `MAYA`: `m/44'/931'/0'/0/0` (`maya1...`)
  - `BTC`: `m/84'/0'/0'/0/0` (P2WPKH `bc1q...`)
  - `BCH`: `m/44'/145'/0'/0/0` (CashAddr `q...`, same payload as Mobile `bitcoincash:q...`)
  - `LTC`: `m/84'/2'/0'/0/0` (P2WPKH `ltc1q...`)
  - `DOGE`: `m/44'/3'/0'/0/0` (P2PKH `D...`)
  - `ETH`, `BSC`, `AVAX`, `BASE`: `m/44'/60'/0'/0/0` (`0x...`)
  - `GAIA`: `m/44'/118'/0'/0/0` (`cosmos1...`)
  - `XRP`: `m/44'/144'/0'/0/0` (`r...`)
  - `TRON`: `m/44'/195'/0'/0/0` (`T...`)
  - `SOL`: `m/44'/501'/0'/0'` (Ed25519 SLIP-0010, aligned with Mobile/Phantom; legacy ASGARDEX `m/44'/501'/0'` remains reachable via custom path)
  - `ZEC`: `m/44'/133'/0'/0/0` transparent P2PKH `t1...` (**known v1 platform exception**: Mobile uses Zcash ZIP-316 Unified Addresses `u1...` with shielded Orchard/Sapling pools and lowest Sapling-valid transparent diversifier index `j`, whereas Desktop v1 is transparent-only at `j = 0`).
- **Known UTXO multi-address caveat**: Mobile (`BitcoinCore`) rotates external receive addresses (`.../0/k`) and change addresses (`.../1/k`), whereas Desktop (`@xchainjs/xchain-utxo`) tracks a single index (`walletIndex = 0`) by default.
- **Known XMR platform exception**: Desktop v1 does not include Monero (`XMR`).

## Product & affiliate policy

- Direct THORChain, MAYAChain, Chainflip, OneClick, and THORChain Swap API v3
  swaps MUST NOT charge a wallet affiliate fee or attach an upstream affiliate
  THORName (`dx`), Chainflip broker commission, or OneClick fee pot.
- Keep `src/shared/const.affiliatePolicy.test.ts` green. Treat any upstream
  change that reintroduces affiliate fees or `dx` memos as a release blocker.
- Do not describe swaps as entirely fee-free: network, liquidity, outbound,
  slip, and gas costs still apply.
- THORChain Swap API v3 (`https://api.thorchain.org/v3`) is used when
  `VITE_THORCHAIN_AGGREGATOR_API_KEY` is configured in gitignored `.env`, with
  automatic graceful fallback to zero-affiliate direct `@xchainjs/xchain-aggregator`
  quoting when the key is unset, on Stagenet/Testnet, for Trade/Synth/Secured
  assets, or on v3 outage.

## Security and releases

- Never commit `.env`, mnemonics, private keys, API keys, signing stores, or
  live service secrets.
- Inherited upstream GitHub release/deploy/notify workflows have been removed
  and auto-update (`src/main/api/appUpdate.ts`) is disabled until Thwallet-owned
  CI, signing identity, and release infrastructure are independently reviewed.
- Storage and packaging are isolated from ASGARDEX (`appId: io.thwallet.desktop`,
  `productName: Thwallet`, fresh NSIS GUID, no ASGARDEX host config mounts or
  legacy Flatpak migration).
- Pre-sign validation MUST verify committed recipient/destination, swap memo
  destination, zero affiliate, slippage/min-out, and EVM contract/chain before
  signing any Swap API v3 transaction.

## Build and test

Use the repository's bundled Yarn Berry release (`.yarn/releases/yarn-4.17.0.cjs`):

```bash
node .yarn/releases/yarn-4.17.0.cjs tsc --noEmit
node .yarn/releases/yarn-4.17.0.cjs test --run
node .yarn/releases/yarn-4.17.0.cjs build
```

- On macOS with CommandLineTools when rebuilding native Electron addons
  (`electron-builder install-app-deps`), set `SDKROOT=$(xcrun --show-sdk-path)`.
- Use imperative commit messages without type prefixes; keep the summary at or
  below 60 characters.

## Upstream synchronization

1. Fetch `upstream` (`git fetch upstream`) and inspect changes before merging.
2. Re-run `src/shared/const.affiliatePolicy.test.ts`, `src/shared/utils/derivationParity.test.ts`,
   and the THORChain Swap API v3 test suite.
3. Verify `.github/workflows/` and `src/main/api/appUpdate.ts` remain isolated
   from upstream release/notify targets.
