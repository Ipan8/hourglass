# Hourglass — Devnet Runbook

How to deploy the program to devnet and run the full live flow:
create → buy → wait for expiry → resolve from the real Pyth feed → claim.

## 0. Prerequisites

```bash
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
solana --version   # 4.4.2
anchor --version   # 1.x (via avm)
```

Solana config must point at devnet and a funded keypair:

```bash
solana config set --url devnet
solana config set --keypair ~/.config/solana/id.json
solana airdrop 2   # devnet SOL for fees (repeat if rate-limited)
```

## 1. Build + deploy

```bash
cd ~/workspace/solana-perps-hackathon/hourglass
anchor build
anchor deploy --provider.cluster devnet
# Program id: EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u
solana program show EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u --url devnet
```

## 2. Get devnet USDC

Devnet USDC mint: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`.
Get it from Circle's public faucet — it DOES support Solana Devnet
(verified 5 Dec 2026): 20 testnet USDC per request, 1 per asset+network
every 2h, no account, at https://faucet.circle.com (form + possible
captcha, needs a browser). Do NOT use the test suite's mint (`anchor test`
creates its own mint — a different mint, useless for a live run).

```bash
# Create your USDC token account
spl-token create-account 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
# Fund it from https://faucet.circle.com (Solana Devnet, 20 USDC/request).
```

## 3. Live flow (scripted via anchor test on devnet)

The fastest path is a small TS script (or `anchor test --provider.cluster devnet`
with the test suite pointed at devnet). Steps:

1. `create_market` with strike = current SOL price rounded (fetch from the
   Pyth push account, see below), expiry = now + 3600.
   - Creator pays the 6,931,472-unit ($6.93) LMSR subsidy into the vault.
2. `buy` YES $10 and NO $5 from two wallets.
3. Wait for expiry (or create a market with a 60-second expiry for the test).
4. Read the Pyth SOL/USD push account and call `resolve` with it.
5. `claim` from the winning wallet; verify the payout is exactly
   (winning shares) × $1.
6. Record every tx signature in `docs/devnet-transactions.md`.

## 4. Pyth accounts (devnet)

| Account | Address |
|---|---|
| Pyth Receiver program | `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` |
| SOL/USD push account | `H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG` |
| SOL/USD sponsored push account | `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` |

**Verification status (5 Dec 2026):** the sponsored push account
`7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` is VERIFIED working —
live-flow run 1 resolved from it (5 Dec ~17:55). Do NOT use
`H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG`: it has EMPTY data and is
System-owned, NOT a PriceUpdateV2 account.
A push account only works for `resolve` if its publish time falls inside
[expiry, expiry + 600s] AND the price is no older than 300s versus the
on-chain clock at resolve time — so resolve promptly after expiry.

Check freshness before resolving:

```bash
solana account H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG --url devnet --output json-compact
```

The account data is a PriceUpdateV2 (pyth-solana-receiver-sdk 2.0.0, 134 bytes):
Anchor discriminator (8) + write_authority (32) + verification_level (2) +
price_message (feed_id 32, price i64, conf u64, exponent i32, publish_time i64,
prev_publish_time i64, ema_price i64, ema_conf u64) + posted_slot (8).
`resolve` requires verification_level == Full (guardian-verified) — the push
accounts posted through the Receiver program carry Full. If the live devnet run
shows the account is Partial, switch `resolve` to
`get_price_no_older_than_with_custom_verification_level(..., VerificationLevel::Partial { num_signatures: 0 })`
and document the weakened trust assumption (the account is still
Receiver-owned, so only Pyth's publisher can write it).

## 5. What "done" looks like

- [ ] Program deployed on devnet (explorer link).
- [ ] `create_market` tx + `buy` tx(s) + `resolve` tx + `claim` tx, all
      confirmed, signatures recorded.
- [ ] Claim payout equals winning shares × $1, verified in explorer.
- [ ] Screenshots of the terminal showing the market lifecycle.
