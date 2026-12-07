# Hourglass

**Hourly prediction markets on Solana, auto-resolved by Pyth.**

> Bet on where SOL closes next hour. Resolved automatically by the price feed. No one can rig it.

## The idea

Prediction markets today resolve slowly and by committee: a human (or a DAO vote)
decides the outcome, days later. Hourglass removes the human entirely:

- Every hour a new binary market opens: **"Is SOL/USD >= $X at the next hour close?"**
- You buy YES or NO shares priced by the logarithmic market scoring rule
  (LMSR) AMM (USDC collateral).
- At the hour close, `resolve` reads the **Pyth SOL/USD price update on-chain**,
  verifies it is the real Pyth account for the SOL/USD feed, checks the price
  was published inside the settlement window, and settles the market.
- Each winning share pays exactly $1. No resolver, no dispute
  window, no trust.

## Why Solana

- **Micro-fees** make $0.10 bets viable — impossible on chains where a trade
  costs dollars.
- **Pyth is native to Solana**: the price feed lives on-chain, so resolution
  is a single program call, not an off-chain oracle round-trip.
- **400ms finality**: a market can open, trade, and settle inside one hour.

## Program

One Anchor program (`programs/hourglass`), ~800 lines, 6 instructions:

| Instruction | What it does |
|---|---|
| `create_market` | Open a market: strike (USD × 1e6) + expiry (unix ts). Anyone can create one. Creator deposits the $6.93 LMSR subsidy. |
| `buy` | Buy YES/NO shares with USDC. Priced by the LMSR cost function. |
| `sell` | Sell shares back for USDC at the LMSR cost difference. |
| `resolve` | Settle from a Pyth PriceUpdateV2 account (feed + freshness verified). |
| `claim` | Each winning share pays exactly $1. One claim per position. |
| `sweep` | After resolution, if nobody holds the winning side — or after the 7-day claim window — the creator recovers the leftover vault balance. |

Pricing is the **logarithmic market scoring rule (LMSR)**, the standard for
binary prediction markets:

```text
C(q_yes, q_no) = b * ln(e^(q_yes/b) + e^(q_no/b)),  b = 10 shares
p_yes = e^(q_yes/b) / (e^(q_yes/b) + e^(q_no/b)),   p_no = 1 - p_yes
```

- Buying YES raises p_yes; buying NO raises p_no. Prices always sum to 1.
- A trade costs the difference of C before and after, so buy-then-sell
  immediately returns (almost) exactly what you paid — no money pump.
- The market maker's worst-case loss is bounded by b·ln(2) ≈ $6.93, funded
  once by the creator as a subsidy at market creation. The vault can always
  pay every winning share.
- One winning share pays exactly $1 at resolution.

Shares are **accounting entries** (Position PDAs), not SPL tokens — transferable
shares are a planned v2 feature.

## Status: live vs mocked

- **Live (devnet):** the Anchor program, real Pyth price account, real USDC
  (devnet mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`), real
  buy/sell/resolve/claim transactions.
- **Demo only:** devnet, not mainnet. The program hardcodes the devnet USDC
  mint; mainnet is a one-line change (mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`).
- **Not built:** transferable share tokens, leverage, multi-asset markets,
  order book, native mobile app — all deliberately cut for the 3-day build.

## Setup (from zero)

```bash
# Toolchain: Solana CLI + Anchor (via avm)
solana --version   # 4.4.2
anchor --version   # 1.x

# Build + test
anchor build
# Rust unit tests (LMSR math + Pyth normalization) — the runnable suite:
cargo test --lib
# NOTE: `anchor test` (TS integration tests in tests/) is BLOCKED on this VM:
# the local validator panics on io_uring, and the TS suite creates a fresh
# USDC mint while the program hardcodes the devnet mint, so it cannot pass
# on any cluster as written. Integration coverage comes from the devnet
# live-flow script instead: npx ts-node --transpile-only scripts/live-flow.ts
# (see docs/devnet-runbook.md). Harness rework is a Round-2 QC decision.

# Deploy to devnet (program id EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u)
anchor deploy --provider.cluster devnet
```

## Frontend

Next.js terminal in `app/`: live markets, countdown to hour close, live SOL
price from Pyth via RPC, buy YES/NO, positions + history. Deploy: Vercel.

## Try it yourself (devnet, free)

Live app: https://hourglass-ipan12.vercel.app/ — no market is open right now
(markets live 1 hour each), so create your own in 5 steps:

1. Get devnet SOL: `solana airdrop 2 --url devnet` (Solana CLI).
2. Get devnet USDC (20 per request): https://faucet.circle.com → Solana
   Devnet → paste your wallet address (1 request per asset + network every 2h).
3. Switch Phantom to Devnet (Settings → Developer Settings → Testnet Mode),
   then Connect on the app.
4. Create a market: set a strike, click Create market — a $6.93 LMSR subsidy
   comes from your devnet USDC. The market closes at the next hour.
5. Trade from $0.10, then anyone can Resolve after expiry and winners Claim —
   1 winning share pays exactly $1.00 USDC.

No real money — devnet only. Proof of two exact-settlement live flows:
`docs/devnet-transactions.md` ($14.898801 claimed exact to the base unit;
$15.100184 exact; loser claim rejected).

## License

MIT
