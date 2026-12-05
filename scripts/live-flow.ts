// Hourglass live-flow test on devnet (run once, real Pyth feed).
// Steps: create market (expiry +120s) -> buy YES $10 (deployer) -> buy NO $5
// (second wallet) -> wait expiry -> resolve from sponsored Pyth push account
// -> claim from winning wallet -> verify payout == winning shares x $1.
// All tx signatures are printed as JSON and appended to docs/devnet-transactions.md.
//
// Usage (from hourglass/):
//   npx ts-node --transpile-only scripts/live-flow.ts
// Requires: program deployed on devnet, deployer USDC ATA funded (>= $16.94),
// second-wallet USDC ATA funded (>= $5.00), devnet SOL for fees.

import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import {
  Connection,
  PublicKey,
  Keypair,
  clusterApiUrl,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  getAccount,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";

const PROGRAM_ID = new PublicKey(
  "EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u"
);
const USDC_MINT = new PublicKey(
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
);
const PYTH_PUSH = new PublicKey(
  "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"
);
const SOL_USD_FEED_ID_HEX =
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const SUBSIDY_USDC = 6_931_472;
const DEVNET_RPC = "https://api.devnet.solana.com";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface PythPrice {
  priceUsd: number;
  exponent: number;
  publishTime: number;
  verificationFull: boolean;
  feedIdHex: string;
  ageSecs: number;
}

function decodePythPriceUpdate(data: Buffer): PythPrice | null {
  if (data.length < 101) return null;
  let off = 8; // discriminator
  off += 32; // write_authority
  const verif = data.readUInt8(off);
  off += 1; // Borsh enum discriminant: 0 = Partial (+1B), 1 = Full
  if (verif === 0) off += 1;
  const feedIdHex = data.subarray(off, off + 32).toString("hex");
  off += 32;
  const price = Number(data.readBigInt64LE(off));
  off += 8;
  const conf = Number(data.readBigUInt64LE(off));
  off += 8;
  const exponent = data.readInt32LE(off);
  off += 4;
  const publishTime = Number(data.readBigInt64LE(off));
  off += 8;
  return {
    priceUsd: price * Math.pow(10, exponent),
    exponent,
    publishTime,
    verificationFull: verif === 1,
    feedIdHex,
    ageSecs: Math.floor(Date.now() / 1000) - publishTime,
  };
}

function marketPda(creator: PublicKey, expiryUnix: number) {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from("market"),
      creator.toBuffer(),
      new BN(expiryUnix).toArrayLike(Buffer, "le", 8),
    ],
    PROGRAM_ID
  );
}
function vaultPda(market: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), market.toBuffer()],
    PROGRAM_ID
  );
}
function positionPda(market: PublicKey, owner: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
    PROGRAM_ID
  );
}

async function ensureAta(
  connection: Connection,
  payer: Keypair,
  owner: PublicKey
): Promise<PublicKey> {
  const ata = await getAssociatedTokenAddress(USDC_MINT, owner);
  const info = await connection.getAccountInfo(ata);
  if (!info) {
    const ix = createAssociatedTokenAccountInstruction(
      payer.publicKey,
      ata,
      owner,
      USDC_MINT
    );
    const { blockhash } = await connection.getLatestBlockhash();
    const tx = new anchor.web3.Transaction({
      blockhash,
      lastValidBlockHeight: (await connection.getLatestBlockhash()).lastValidBlockHeight,
      feePayer: payer.publicKey,
    }).add(ix);
    tx.sign(payer);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    console.log(`ATA created for ${owner.toBase58()}: ${sig}`);
  }
  return ata;
}

async function main() {
  const connection = new Connection(DEVNET_RPC, "confirmed");
  // WSS subscriptions fail through the egress proxy (wss EPROTO "wrong version
  // number"), so confirmations must poll over HTTP. Patch this connection's
  // confirmTransaction (used by Anchor's sendAndConfirm too) to poll
  // getSignatureStatus instead of waiting on the websocket.
  const confirmHttp = async (sig: string, timeoutMs = 90000): Promise<void> => {
    const start = Date.now();
    for (;;) {
      const st = await connection.getSignatureStatus(sig);
      const s = st?.value;
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
        if (s.err) throw new Error(`tx failed: ${sig}: ${JSON.stringify(s.err)}`);
        return;
      }
      if (Date.now() - start > timeoutMs) throw new Error(`confirm timeout for ${sig}`);
      await sleep(2000);
    }
  };
  (connection as any).confirmTransaction = async (strategy: any) => {
    const sig = typeof strategy === "string" ? strategy : strategy.signature;
    await confirmHttp(sig);
    return { context: { slot: 0 }, value: { err: null } };
  };
  const deployer = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(fs.readFileSync(path.join(process.env.HOME!, ".config/solana/id.json"), "utf8"))
    )
  );
  console.log("deployer:", deployer.publicKey.toBase58());
  const sol = await connection.getBalance(deployer.publicKey);
  console.log("deployer SOL:", sol / 1e9);

  // Second wallet (NO buyer): load or create.
  const noBuyerPath = path.join(__dirname, "..", "no-buyer-keypair.json");
  let noBuyer: Keypair;
  if (fs.existsSync(noBuyerPath)) {
    noBuyer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(noBuyerPath, "utf8"))));
  } else {
    noBuyer = Keypair.generate();
    fs.writeFileSync(noBuyerPath, JSON.stringify(Array.from(noBuyer.secretKey)), { mode: 0o600 });
  }
  console.log("no-buyer:", noBuyer.publicKey.toBase58());

  // Fund the NO buyer with a little SOL for fees (from deployer).
  const noBuyerSol = await connection.getBalance(noBuyer.publicKey);
  if (noBuyerSol < 0.02 * 1e9) {
    const { blockhash } = await connection.getLatestBlockhash();
    const tx = new anchor.web3.Transaction({
      blockhash,
      lastValidBlockHeight: (await connection.getLatestBlockhash()).lastValidBlockHeight,
      feePayer: deployer.publicKey,
    }).add(
      anchor.web3.SystemProgram.transfer({
        fromPubkey: deployer.publicKey,
        toPubkey: noBuyer.publicKey,
        lamports: 0.05 * 1e9,
      })
    );
    tx.sign(deployer);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    console.log("funded no-buyer 0.05 SOL:", sig);
  }

  // Program client (IDL from target/idl).
  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "hourglass.json"), "utf8")
  );
  const wallet = new anchor.Wallet(deployer);
  const provider = new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program: any = new Program(idl as any, provider);
  console.log("program:", program.programId.toBase58());

  // USDC accounts + balances.
  const deployerUsdc = await ensureAta(connection, deployer, deployer.publicKey);
  const noBuyerUsdc = await ensureAta(connection, deployer, noBuyer.publicKey);
  const balDeployer = Number((await getAccount(connection, deployerUsdc)).amount);
  const balNoBuyer = Number((await getAccount(connection, noBuyerUsdc)).amount);
  console.log("deployer USDC:", balDeployer / 1e6, "| no-buyer USDC:", balNoBuyer / 1e6);
  if (balDeployer < SUBSIDY_USDC + 10_000_000)
    throw new Error(`deployer needs >= $${(SUBSIDY_USDC + 10_000_000) / 1e6} USDC`);
  if (balNoBuyer < 5_000_000)
    throw new Error("no-buyer needs >= $5.00 USDC");

  // Current SOL price -> strike (nearest whole dollar).
  const info = await connection.getAccountInfo(PYTH_PUSH);
  if (!info) throw new Error("Pyth push account not found");
  const px = decodePythPriceUpdate(info.data as Buffer);
  if (!px || px.feedIdHex !== SOL_USD_FEED_ID_HEX)
    throw new Error("Pyth push account decode/feed mismatch");
  console.log("pyth SOL/USD:", px.priceUsd, "age:", px.ageSecs, "s full:", px.verificationFull);
  if (!px.verificationFull) console.log("WARNING: push account is Partial, resolve may fail");
  const strike = Math.round(px.priceUsd) * 1_000_000;
  const expiry = Math.floor(Date.now() / 1000) + 120;
  console.log("strike $", strike / 1e6, "expiry:", expiry, new Date(expiry * 1000).toISOString());

  const [market] = marketPda(deployer.publicKey, expiry);
  const [vault] = vaultPda(market);
  console.log("market PDA:", market.toBase58(), "| vault:", vault.toBase58());

  const results: Record<string, string> = { market: market.toBase58(), vault: vault.toBase58() };

  // 1. create_market
  const sigCreate = await (program as any).methods
    .createMarket(new BN(strike), new BN(expiry))
    .accounts({ creator: deployer.publicKey, creatorUsdc: deployerUsdc })
    .rpc();
  results.create_market = sigCreate;
  console.log("create_market:", sigCreate);

  // 2. buy YES $10 (deployer)
  const sigBuyYes = await (program as any).methods
    .buy(true, new BN(10_000_000))
    .accounts({ buyer: deployer.publicKey, market, vault, buyerUsdc: deployerUsdc })
    .rpc();
  results.buy_yes_10 = sigBuyYes;
  console.log("buy YES $10:", sigBuyYes);

  // 3. buy NO $5 (second wallet) — needs a provider for the second signer.
  const provider2 = new anchor.AnchorProvider(connection, new anchor.Wallet(noBuyer), {
    commitment: "confirmed",
  });
  const program2: any = new Program(idl as any, provider2);
  const sigBuyNo = await (program2 as any).methods
    .buy(false, new BN(5_000_000))
    .accounts({ buyer: noBuyer.publicKey, market, vault, buyerUsdc: noBuyerUsdc })
    .rpc();
  results.buy_no_5 = sigBuyNo;
  console.log("buy NO $5:", sigBuyNo);

  // Market state before expiry.
  let m: any = await program.account.market.fetch(market);
  console.log(
    "pre-expiry market: yes_supply",
    m.yesSupply.toString(),
    "no_supply",
    m.noSupply.toString()
  );
  results.yes_supply_pre = m.yesSupply.toString();
  results.no_supply_pre = m.noSupply.toString();

  // 4. Wait for expiry, then resolve (retry loop: push account must publish
  // inside [expiry, expiry+600] and be fresh <300s).
  const now = Math.floor(Date.now() / 1000);
  if (expiry > now) {
    console.log(`waiting ${expiry - now + 5}s for expiry...`);
    await sleep((expiry - now + 5) * 1000);
  }
  let resolved = false;
  let lastErr = "";
  for (let attempt = 1; attempt <= 20 && !resolved; attempt++) {
    try {
      const sigResolve = await (program as any).methods
        .resolve()
        .accounts({ market, priceUpdate: PYTH_PUSH })
        .rpc();
      results.resolve = sigResolve;
      console.log(`resolve (attempt ${attempt}):`, sigResolve);
      resolved = true;
    } catch (e: any) {
      lastErr = String(e?.message || e);
      console.log(`resolve attempt ${attempt} failed:`, lastErr.split("\n")[0]);
      await sleep(15000);
    }
  }
  if (!resolved) throw new Error("resolve failed after 20 attempts: " + lastErr);

  m = await program.account.market.fetch(market);
  console.log("resolved:", m.resolved, "outcome_yes:", m.outcomeYes);
  results.outcome_yes = String(m.outcomeYes);
  results.resolved_at = String(m.resolvedAt);

  // 5. Claim from the winning wallet; verify payout == winning shares x $1.
  const winner = m.outcomeYes ? deployer : noBuyer;
  const winnerUsdc = m.outcomeYes ? deployerUsdc : noBuyerUsdc;
  const winnerPos = positionPda(market, winner.publicKey)[0];
  const posBefore: any = await program.account.position.fetch(winnerPos);
  const winShares = m.outcomeYes
    ? Number(posBefore.yesShares)
    : Number(posBefore.noShares);
  // winShares is a MICRO-share count; 1 micro-share = 1 USDC base unit
  // (1_000_000 micro-shares = 1 share = $1), so the payout in base units
  // is exactly winShares — NOT winShares * 1_000_000 (that 1e6x error was
  // the claim bug found in live-flow run 1, 5 Dec 2026).
  const expectedPayout = winShares;
  console.log("winner:", winner.publicKey.toBase58(), "winning shares:", winShares, "expected payout (base units):", expectedPayout);
  const balBefore = Number((await getAccount(connection, winnerUsdc)).amount);
  const progWinner = m.outcomeYes ? program : program2;
  const sigClaim = await (progWinner as any).methods
    .claim()
    .accounts({ claimer: winner.publicKey, market, vault, claimerUsdc: winnerUsdc })
    .rpc();
  results.claim = sigClaim;
  console.log("claim:", sigClaim);
  const balAfter = Number((await getAccount(connection, winnerUsdc)).amount);
  const actualPayout = balAfter - balBefore;
  console.log("payout actual:", actualPayout, "expected:", expectedPayout, "MATCH:", actualPayout === expectedPayout);
  results.claim_payout_actual = String(actualPayout);
  results.claim_payout_expected = String(expectedPayout);
  results.payout_match = String(actualPayout === expectedPayout);

  // 6. Negative test: loser claim must fail with NoWinningShares.
  try {
    const loser = m.outcomeYes ? noBuyer : deployer;
    const loserUsdc = m.outcomeYes ? noBuyerUsdc : deployerUsdc;
    const progLoser = m.outcomeYes ? program2 : program;
    await (progLoser as any).methods
      .claim()
      .accounts({ claimer: loser.publicKey, market, vault, claimerUsdc: loserUsdc })
      .rpc();
    results.loser_claim = "UNEXPECTEDLY SUCCEEDED";
    console.log("loser claim: UNEXPECTEDLY SUCCEEDED");
  } catch (e: any) {
    const msg = String(e?.message || e);
    results.loser_claim = msg.includes("NoWinningShares") ? "failed as expected (NoWinningShares)" : "failed: " + msg.split("\n")[0];
    console.log("loser claim:", results.loser_claim);
  }

  console.log("RESULTS:", JSON.stringify(results, null, 2));
  const logPath = path.join(__dirname, "..", "docs", "devnet-transactions.md");
  const stamp = new Date().toISOString();
  const entry = `\n## Live-flow run ${stamp}\n\n- Market: ${market.toBase58()} (strike $${strike / 1e6}, expiry ${expiry})\n- Vault: ${vault.toBase58()}\n- create_market: ${results.create_market}\n- buy YES $10 (deployer): ${results.buy_yes_10}\n- buy NO $5 (no-buyer ${noBuyer.publicKey.toBase58()}): ${results.buy_no_5}\n- Pre-expiry supplies: YES ${results.yes_supply_pre}, NO ${results.no_supply_pre}\n- resolve: ${results.resolve} (outcome_yes=${results.outcome_yes})\n- claim (winner ${winner.publicKey.toBase58()}): ${results.claim} — payout ${results.claim_payout_actual} base units, expected ${results.claim_payout_expected}, match=${results.payout_match}\n- loser claim: ${results.loser_claim}\n- Explorer: https://explorer.solana.com/address/${market.toBase58()}?cluster=devnet\n`;
  fs.appendFileSync(logPath, entry);
  console.log("appended to", logPath);
}

main().catch((e) => {
  console.error("LIVE-FLOW FAILED:", e);
  process.exit(1);
});
