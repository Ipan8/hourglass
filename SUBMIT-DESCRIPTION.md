# Hourglass — Submission Description (draft for hackathons.solana.com)

> **$14.898801 claimed exact to the base unit; $15.100184 exact; loser claim
> rejected — 2 full live-flows on devnet.** Program:
> `EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u` (devnet, slot 529788469).
> Rust unit tests 8/8 pass.

## What it is

Hourglass is an hourly prediction market on Solana: every hour a binary market
opens — "Is SOL/USD ≥ $X at the next hour close?" — priced by an LMSR AMM in
USDC. No human resolves anything: `resolve` reads the Pyth SOL/USD
PriceUpdateV2 account **on-chain**, verifies it is the real Pyth account for
the SOL/USD feed, checks Full guardian verification and that the price was
published inside the settlement window, then settles. Each winning share pays
exactly $1.00 USDC. Minimum trade $0.10 — micro-bets only Solana's fees make
viable.

## Proof it works (devnet, real transactions)

Two complete live flows — create → buy → resolve from the real Pyth feed →
claim — all on devnet, all signatures in `docs/devnet-transactions.md`:

- **Market 1** (`6Vs5dzz5sQh58fRbygj1XbCpcZPj2CrzxKVBvNUwD2LW`, SOL ≥ $56):
  winner claimed **14,898,801 base units = $14.898801, expected 14,898,801 —
  EXACT**. Tx
  `5GsfJaTaARmNmSd996XtnN4KLSvL75uAPCJeXGsiWqaAJTssdDXQAi4MPk5haJhy3jakiYo25tmsfQXrsVeqjknY`.
- **Market 2** (`8f5iLHSAemXXVrJhLh6G8Vj2mMYDRCcvr1JauY9Uyd6j`, SOL ≥ $55):
  winner claimed **15,100,184 base units = $15.100184, expected 15,100,184 —
  EXACT**. Tx
  `3DXesEYBZsKnqtA3JFVbqvVqArnmaJ4kKKqBUWQk6SQqdMmi9gz7kHBR9W17dVL54ArkXB5WcvVEWb5fwwyW36fS`.
  **Loser claim rejected** as designed (`NoWinningShares`).
- A 1e6x claim bug was found live during flow 1, fixed in source, and the
  fixed program was deployed (slot 529788469) — both exact claims above ran
  on the fixed build. The story is documented honestly in the README.

## Try it yourself (devnet, free, ~5 minutes)

Live app: https://hourglass-ipan12.vercel.app/

1. Get devnet SOL: `solana airdrop 2 --url devnet`.
2. Get devnet USDC (20 per request): https://faucet.circle.com → Solana
   Devnet → paste your wallet address.
3. Switch Phantom to Devnet (Settings → Developer Settings → Testnet Mode),
   then Connect on the app.
4. Create a market (strike defaults to the live SOL price, closes next hour;
   $6.93 LMSR subsidy from your devnet USDC), trade from $0.10, then anyone
   can Resolve after expiry and winners Claim.

Markets live 1 hour each, so if no market is open when you visit, create one
— it takes one click after the wallet is funded.

## Links

- **App:** https://hourglass-ipan12.vercel.app/
- **Demo video (subtitled):** https://www.youtube.com/watch?v=LcWnR2g6_Zs
- **Repo:** https://github.com/Ipan8/hourglass
- **Program (devnet):**
  https://explorer.solana.com/address/EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u?cluster=devnet
- **Live-flow evidence:** `docs/devnet-transactions.md` in the repo

## Honest scope

Devnet only — the program hardcodes the devnet USDC mint; mainnet is a
one-line change (mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`).
Shares are accounting entries (Position PDAs), not SPL tokens; no leverage,
no multi-asset markets, no order book — deliberately cut for the build week.
