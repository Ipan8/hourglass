import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Hourglass } from "../target/types/hourglass";
import { PublicKey, Keypair, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createMint,
  createAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { assert } from "chai";

const USDC_DECIMALS = 6;
const SUBSIDY_USDC = 6_931_472; // ceil(10_000_000 * ln 2)

describe("hourglass", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Hourglass as Program<Hourglass>;
  const payer = provider.wallet as anchor.Wallet;

  let usdcMint: PublicKey;
  let creatorUsdc: PublicKey;
  let buyerUsdc: PublicKey;
  // One shared expiry for the whole suite: every test trades the SAME market.
  let expiry: anchor.BN;

  function marketPda(creator: PublicKey, expiry: anchor.BN) {
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("market"),
        creator.toBuffer(),
        expiry.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
  }
  function vaultPda(market: PublicKey) {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), market.toBuffer()],
      program.programId
    );
  }
  function positionPda(market: PublicKey, owner: PublicKey) {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
      program.programId
    );
  }

  before(async () => {
    expiry = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);
    usdcMint = await createMint(
      provider.connection,
      payer.payer,
      payer.publicKey,
      null,
      USDC_DECIMALS
    );
    creatorUsdc = await createAccount(
      provider.connection,
      payer.payer,
      usdcMint,
      payer.publicKey
    );
    await mintTo(
      provider.connection,
      payer.payer,
      usdcMint,
      creatorUsdc,
      payer.publicKey,
      1_000_000_000 // 1000 USDC
    );
    buyerUsdc = creatorUsdc; // creator is also the buyer in these tests
  });

  it("creates a market, funded by the creator subsidy", async () => {
    const [market] = marketPda(payer.publicKey, expiry);
    const [vault] = vaultPda(market);
    const strike = new anchor.BN(56_730_000); // $56.73
    await program.methods
      .createMarket(strike, expiry)
      .accounts({
        creator: payer.publicKey,
        creatorUsdc,
      })
      .rpc();
    const m = await program.account.market.fetch(market);
    assert.equal(m.strikeUsd1e6.toNumber(), 56_730_000);
    assert.equal(m.yesSupply.toNumber(), 0);
    assert.equal(m.noSupply.toNumber(), 0);
    assert.equal(m.liquidityB.toNumber(), 10_000_000);
    assert.equal(m.resolved, false);
    const vaultBal = await getAccount(provider.connection, vault);
    assert.equal(Number(vaultBal.amount), SUBSIDY_USDC);
  });

  it("buy $10 of YES at 0.50 -> ~14.9 shares, price moves to ~0.816", async () => {
    const [market] = marketPda(payer.publicKey, expiry);
    const [vault] = vaultPda(market);
    const [position] = positionPda(market, payer.publicKey);
    await program.methods
      .buy(true, new anchor.BN(10_000_000))
      .accounts({
        buyer: payer.publicKey,
        market,
        vault,
        buyerUsdc,
      })
      .rpc();
    const m = await program.account.market.fetch(market);
    const yes = m.yesSupply.toNumber();
    assert.isAtLeast(yes, 14_800_000);
    assert.isAtMost(yes, 15_000_000);
    assert.equal(m.noSupply.toNumber(), 0);
    const p = await program.account.position.fetch(position);
    assert.equal(p.yesShares.toNumber(), yes);
    const vaultBal = await getAccount(provider.connection, vault);
    assert.equal(
      Number(vaultBal.amount),
      SUBSIDY_USDC + 10_000_000
    );
  });

  it("sell half the YES shares returns almost what they cost", async () => {
    const [market] = marketPda(payer.publicKey, expiry);
    const [vault] = vaultPda(market);
    const [position] = positionPda(market, payer.publicKey);
    const before = await getAccount(provider.connection, buyerUsdc);
    const m0 = await program.account.market.fetch(market);
    const half = Math.floor(m0.yesSupply.toNumber() / 2);
    await program.methods
      .sell(true, new anchor.BN(half))
      .accounts({
        buyer: payer.publicKey,
        market,
        vault,
        buyerUsdc,
      })
      .rpc();
    const after = await getAccount(provider.connection, buyerUsdc);
    const payout = Number(after.amount) - Number(before.amount);
    // Selling half of ~14.9 shares bought for $10 returns ~$5.60 (LMSR cost
    // difference; the marginal shares sold were the most expensive ones).
    // Strictly less than the $10 paid — no money pump.
    assert.isAtLeast(payout, 5_000_000);
    assert.isAtMost(payout, 6_000_000);
    const p = await program.account.position.fetch(position);
    assert.equal(p.yesShares.toNumber(), m0.yesSupply.toNumber() - half);
  });

  it("rejects trades below the $0.10 minimum", async () => {
    const [market] = marketPda(payer.publicKey, expiry);
    const [vault] = vaultPda(market);
    const [position] = positionPda(market, payer.publicKey);
    try {
      await program.methods
        .buy(true, new anchor.BN(50_000))
        .accounts({
          buyer: payer.publicKey,
          market,
          vault,
          buyerUsdc,
        })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "TradeTooSmall");
    }
  });

  it("rejects trades above the $1,000 maximum", async () => {
    const [market] = marketPda(payer.publicKey, expiry);
    const [vault] = vaultPda(market);
    const [position] = positionPda(market, payer.publicKey);
    try {
      await program.methods
        .buy(true, new anchor.BN(1_000_000_001))
        .accounts({
          buyer: payer.publicKey,
          market,
          vault,
          buyerUsdc,
        })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "TradeTooLarge");
    }
  });

  it("rejects resolve before expiry", async () => {
    const [market] = marketPda(payer.publicKey, expiry);
    // Use the real devnet SOL/USD push account; resolve must fail on expiry,
    // not on the oracle, proving the expiry gate runs first.
    const priceUpdate = new PublicKey(
      "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"
    );
    try {
      await program.methods
        .resolve()
        .accounts({ market, priceUpdate })
        .rpc();
      assert.fail("should have thrown");
    } catch (e: any) {
      assert.include(e.toString(), "MarketNotExpired");
    }
  });

  // NOTE: the full resolve/claim flow is tested against devnet with a real
  // Pyth price update (see docs/devnet-runbook.md) — localnet has no live
  // Pyth feed, and a mock PriceUpdateV2 requires the receiver program.
  // LMSR math is covered by the unit tests in programs/hourglass/src/lib.rs
  // (cargo test).
});
