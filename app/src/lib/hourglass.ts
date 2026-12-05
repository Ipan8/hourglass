// Hourglass program client + LMSR math + Pyth price decoding.
// Devnet demo. Program: EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u
import { AnchorProvider, Program, BN } from "@coral-xyz/anchor";
import type { Hourglass } from "./hourglass-types";
import {
  Connection,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import idl from "./hourglass.json";

export const PROGRAM_ID = new PublicKey(
  "EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u"
);
export const USDC_MINT = new PublicKey(
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
);
export const PYTH_PUSH_ACCOUNT = new PublicKey(
  "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"
);
export const SOL_USD_FEED_ID_HEX =
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const DEVNET_RPC = "https://api.devnet.solana.com";
export const SUBSIDY_USDC = 6_931_472; // ceil(10_000_000 * ln 2)
export const LIQUIDITY_B = 10_000_000;
export const MIN_TRADE_USDC = 100_000; // $0.10
export const MAX_TRADE_USDC = 1_000_000_000; // $1,000

export type HourglassProgram = Program<Hourglass>;

export function getProgram(provider: AnchorProvider): HourglassProgram {
  return new Program(idl as unknown as Hourglass, provider);
}

export function marketPda(creator: PublicKey, expiryUnix: number): [PublicKey, number] {
  const expiry = new BN(expiryUnix);
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from("market"),
      creator.toBuffer(),
      expiry.toArrayLike(Buffer, "le", 8),
    ],
    PROGRAM_ID
  );
}

export function vaultPda(market: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), market.toBuffer()],
    PROGRAM_ID
  );
}

export function positionPda(
  market: PublicKey,
  owner: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
    PROGRAM_ID
  );
}

export async function getUsdcAccount(
  connection: Connection,
  owner: PublicKey
): Promise<PublicKey> {
  return getAssociatedTokenAddress(USDC_MINT, owner);
}

// --- LMSR (mirrors the on-chain math) ---

export function lmsrPriceYes(
  qYes: number,
  qNo: number,
  b: number = LIQUIDITY_B
): number {
  return 1 / (1 + Math.exp((qNo - qYes) / b));
}

/** Shares minted for `usdc` of the chosen side (LMSR cost inversion). */
export function lmsrSharesForUsdc(
  usdc: number,
  qYes: number,
  qNo: number,
  sideYes: boolean,
  b: number = LIQUIDITY_B
): number {
  const m = Math.max(qYes, qNo) / b;
  const s =
    Math.exp(qYes / b - m) + Math.exp(qNo / b - m);
  const qOther = sideYes ? qNo : qYes;
  const inner =
    Math.exp(usdc / b) * s - Math.exp(qOther / b - m);
  if (inner <= 0) return 0;
  const qSide = sideYes ? qYes : qNo;
  return Math.max(0, Math.floor((m + Math.log(inner)) * b - qSide));
}

/** USDC returned for selling `shares` of the chosen side. */
export function lmsrUsdcForShares(
  shares: number,
  qYes: number,
  qNo: number,
  sideYes: boolean,
  b: number = LIQUIDITY_B
): number {
  const cost = (qy: number, qn: number) => {
    const m = Math.max(qy, qn) / b;
    return b * (m + Math.log(Math.exp(qy / b - m) + Math.exp(qn / b - m)));
  };
  const qy = sideYes ? qYes - shares : qYes;
  const qn = sideYes ? qNo : qNo - shares;
  return Math.max(0, Math.floor(cost(qYes, qNo) - cost(qy, qn)));
}

// --- Pyth push account decoding (PriceUpdateV2, sdk 2.0.0 layout) ---

export interface PythPrice {
  priceUsd: number;
  confUsd: number;
  exponent: number;
  publishTime: number;
  verificationFull: boolean;
  feedIdHex: string;
  ageSecs: number;
}

export function decodePythPriceUpdate(data: Buffer): PythPrice | null {
  if (data.length < 101) return null;
  let off = 8; // discriminator
  off += 32; // write_authority
  const verif = data.readUInt8(off);
  off += 1; // Borsh enum discriminant: 0 = Partial (+1B payload), 1 = Full
  let partialSigs = 0;
  if (verif === 0) {
    partialSigs = data.readUInt8(off);
    off += 1;
  }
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
  const priceUsd = price * Math.pow(10, exponent);
  const confUsd = conf * Math.pow(10, exponent);
  return {
    priceUsd,
    confUsd,
    exponent,
    publishTime,
    verificationFull: verif === 1,
    feedIdHex,
    ageSecs: Math.floor(Date.now() / 1000) - publishTime,
  };
}

export async function fetchSolPrice(
  connection: Connection
): Promise<PythPrice | null> {
  const info = await connection.getAccountInfo(PYTH_PUSH_ACCOUNT);
  if (!info) return null;
  const decoded = decodePythPriceUpdate(info.data as Buffer);
  if (!decoded || decoded.feedIdHex !== SOL_USD_FEED_ID_HEX) return null;
  return decoded;
}

/** Next hour close (unix seconds), e.g. 14:00:00 for a 13:xx now. */
export function nextHourClose(): number {
  const now = Math.floor(Date.now() / 1000);
  return now - (now % 3600) + 3600;
}

export function formatUsd1e6(v: number): string {
  return `$${(v / 1_000_000).toFixed(2)}`;
}

export function formatCountdown(expiryUnix: number): string {
  const s = Math.max(0, expiryUnix - Math.floor(Date.now() / 1000));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m ${sec.toString().padStart(2, "0")}s`;
}

export { SystemProgram, SYSVAR_RENT_PUBKEY, TOKEN_PROGRAM_ID };
