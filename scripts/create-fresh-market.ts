// Create ONE fresh Hourglass market on devnet, right before submit.
// DO NOT RUN NOW — run once, ~30 min before submit (target submit 8 Dec
// 16:00 WIB), so the first judge visit sees a LIVE market.
//
// Why now+3600 (not next-hour-boundary): a market only lives 1 hour. Created
// at ~15:30 WIB it stays open until ~16:30 WIB, covering the submit moment
// and immediate post-submit checks. The program does not enforce
// hour-aligned expiry (resolve just needs a Pyth price published inside
// [expiry, expiry+600s]), so a full-hour window is strictly better here.
//
// Creator: defaults to the NO-buyer dev keypair in this workdir
// (no-buyer-keypair.json) — a dev keypair funded by devnet airdrop/faucet,
// NOT Ivan's wallet, NOT the agent wallet. Expected funds (5 Dec figures,
// re-check live at run time): ~$25 USDC, ~0.049 SOL. The script aborts with
// a clear error if USDC < $6.94 (subsidy) or SOL < 0.02. Fallback creator:
// pass the deployer keypair path as argv[2]
// (~/.config/solana/id.json, deployer LrdAuiQ5Gxt6EjKbM9wNM9HxMov3MHLTJaWnTyccMcQ,
// ~$7.97 USDC after the 5 Dec flows — tight but enough for one subsidy).
//
// Usage (from hourglass/):
//   npx ts-node --transpile-only scripts/create-fresh-market.ts [keypair-path]
// After it prints, record the market PDA + tx in docs/devnet-transactions.md
// and confirm the live app shows Markets (3) with the new market Open.

import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { Connection, PublicKey, Keypair } from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  getAccount,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";

const PROGRAM_ID = new PublicKey("EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u");
const USDC_MINT = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const PYTH_PUSH = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const SOL_USD_FEED_ID_HEX =
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const SUBSIDY_USDC = 6_931_472;
const DEVNET_RPC = "https://api.devnet.solana.com";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function decodePythPriceUpdate(data: Buffer) {
  if (data.length < 101) return null;
  let off = 8 + 32;
  const verif = data.readUInt8(off);
  off += 1;
  if (verif === 0) off += 1;
  const feedIdHex = data.subarray(off, off + 32).toString("hex");
  off += 32;
  const price = Number(data.readBigInt64LE(off));
  off += 8;
  off += 8; // conf
  const exponent = data.readInt32LE(off);
  off += 4;
  const publishTime = Number(data.readBigInt64LE(off));
  return {
    priceUsd: price * Math.pow(10, exponent),
    publishTime,
    verificationFull: verif === 1,
    feedIdHex,
    ageSecs: Math.floor(Date.now() / 1000) - publishTime,
  };
}

function marketPda(creator: PublicKey, expiryUnix: number) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), creator.toBuffer(), new BN(expiryUnix).toArrayLike(Buffer, "le", 8)],
    PROGRAM_ID
  );
}
function vaultPda(market: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("vault"), market.toBuffer()], PROGRAM_ID);
}

async function main() {
  const keypairPath = process.argv[2] || path.join(__dirname, "..", "no-buyer-keypair.json");
  const creator = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, "utf8")))
  );
  console.log("creator:", creator.publicKey.toBase58(), "(", keypairPath, ")");

  const connection = new Connection(DEVNET_RPC, "confirmed");
  // WSS fails through the egress proxy; poll confirmations over HTTP.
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

  const sol = await connection.getBalance(creator.publicKey);
  console.log("creator SOL:", sol / 1e9);
  if (sol < 0.02 * 1e9) throw new Error("creator needs >= 0.02 SOL for fees/rent");

  const ata = await getAssociatedTokenAddress(USDC_MINT, creator.publicKey);
  if (!(await connection.getAccountInfo(ata))) {
    const { blockhash } = await connection.getLatestBlockhash();
    const tx = new anchor.web3.Transaction({
      blockhash,
      lastValidBlockHeight: (await connection.getLatestBlockhash()).lastValidBlockHeight,
      feePayer: creator.publicKey,
    }).add(
      createAssociatedTokenAccountInstruction(creator.publicKey, ata, creator.publicKey, USDC_MINT)
    );
    tx.sign(creator);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await confirmHttp(sig);
    console.log("USDC ATA created:", sig);
  }
  const usdc = Number((await getAccount(connection, ata)).amount);
  console.log("creator USDC:", usdc / 1e6);
  if (usdc < SUBSIDY_USDC) throw new Error(`creator needs >= $${SUBSIDY_USDC / 1e6} USDC (subsidy)`);

  const info = await connection.getAccountInfo(PYTH_PUSH);
  if (!info) throw new Error("Pyth push account not found");
  const px = decodePythPriceUpdate(info.data as Buffer);
  if (!px || px.feedIdHex !== SOL_USD_FEED_ID_HEX) throw new Error("Pyth decode/feed mismatch");
  console.log("pyth SOL/USD:", px.priceUsd, "age:", px.ageSecs, "s full:", px.verificationFull);
  if (!px.verificationFull) console.log("WARNING: push account is Partial");

  const strike = Math.round(px.priceUsd) * 1_000_000;
  const expiry = Math.floor(Date.now() / 1000) + 3600; // full hour of life
  const [market] = marketPda(creator.publicKey, expiry);
  const [vault] = vaultPda(market);
  console.log("strike $", strike / 1e6, "| expiry:", expiry, new Date(expiry * 1000).toISOString(),
    "=", new Date(expiry * 1000).toLocaleString("en-GB", { timeZone: "Asia/Jakarta" }), "WIB");
  console.log("market PDA:", market.toBase58(), "| vault:", vault.toBase58());

  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "hourglass.json"), "utf8")
  );
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(creator), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program: any = new Program(idl as any, provider);

  const sig = await (program as any).methods
    .createMarket(new BN(strike), new BN(expiry))
    .accounts({ creator: creator.publicKey, creatorUsdc: ata })
    .rpc();
  console.log("create_market:", sig);
  console.log("RECORD: Market", market.toBase58(), "strike $" + strike / 1e6,
    "expiry", expiry, "create_market", sig,
    "explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
}

main().catch((e) => {
  console.error("FAILED:", e instanceof Error ? e.message : String(e));
  process.exit(1);
});
