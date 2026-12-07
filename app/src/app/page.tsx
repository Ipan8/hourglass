"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ConnectionProvider,
  WalletProvider,
  useConnection,
  useWallet,
} from "@solana/wallet-adapter-react";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import type { WalletName } from "@solana/wallet-adapter-base";
import { Connection, PublicKey } from "@solana/web3.js";
import { AnchorProvider, BN } from "@coral-xyz/anchor";
import {
  DEVNET_RPC,
  LIQUIDITY_B,
  MAX_TRADE_USDC,
  MIN_TRADE_USDC,
  PROGRAM_ID,
  PYTH_PUSH_ACCOUNT,
  SUBSIDY_USDC,
  USDC_MINT,
  fetchSolPrice,
  formatCountdown,
  formatUsd1e6,
  getProgram,
  getUsdcAccount,
  lmsrPriceYes,
  lmsrSharesForUsdc,
  lmsrUsdcForShares,
  marketPda,
  nextHourClose,
  positionPda,
  vaultPda,
  type PythPrice,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TOKEN_PROGRAM_ID,
} from "../lib/hourglass";

function ConnectButton() {
  const { connected, connecting, publicKey, disconnect, select, connect } =
    useWallet();
  if (connected && publicKey) {
    return (
      <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span style={{ fontSize: 13, color: "#4ade80" }}>
          {publicKey.toBase58().slice(0, 4)}…
          {publicKey.toBase58().slice(-4)}
        </span>
        <button style={btn} onClick={() => disconnect()}>
          Disconnect
        </button>
      </span>
    );
  }
  return (
    <button
      style={{ ...btn, background: "#1d4ed8" }}
      disabled={connecting}
      onClick={async () => {
        select("Phantom" as WalletName);
        await connect();
      }}
    >
      {connecting ? "…" : "Connect Phantom"}
    </button>
  );
}

interface MarketRow {
  pubkey: PublicKey;
  creator: PublicKey;
  strikeUsd1e6: number;
  expiryUnix: number;
  yesSupply: number;
  noSupply: number;
  liquidityB: number;
  resolved: boolean;
  resolvedAt: number;
  outcomeYes: boolean;
  vault: PublicKey;
  bump: number;
}

interface PositionRow {
  yesShares: number;
  noShares: number;
  claimed: boolean;
}

const EXPLORER = "https://explorer.solana.com";

function shortKey(k: PublicKey | string): string {
  const s = k.toString();
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function MarketCard({
  market,
  solPrice,
  onRefresh,
}: {
  market: MarketRow;
  solPrice: PythPrice | null;
  onRefresh: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [amount, setAmount] = useState("10");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [position, setPosition] = useState<PositionRow | null>(null);
  // Hydration guard (F2, 7 Dec 2026): the page is server-rendered, so any
  // text derived from Date.now() differs between SSR and hydration and
  // throws React error #418. `mounted` is false during SSR/first render
  // and true only after mount, so time-derived output renders client-only.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const now = mounted ? Math.floor(Date.now() / 1000) : 0;
  const expired = now >= market.expiryUnix;
  const pYes = lmsrPriceYes(market.yesSupply, market.noSupply, market.liquidityB);
  const pNo = 1 - pYes;
  const usdc = Math.round(parseFloat(amount || "0") * 1_000_000);

  const loadPosition = useCallback(async () => {
    if (!wallet.publicKey) {
      setPosition(null);
      return;
    }
    try {
      const provider = new AnchorProvider(connection, wallet as never, {});
      const program = getProgram(provider);
      const [posPda] = positionPda(market.pubkey, wallet.publicKey);
      const pos = await program.account.position.fetchNullable(posPda);
      if (pos) {
        setPosition({
          yesShares: (pos.yesShares as BN).toNumber(),
          noShares: (pos.noShares as BN).toNumber(),
          claimed: pos.claimed as boolean,
        });
      } else {
        setPosition(null);
      }
    } catch {
      setPosition(null);
    }
  }, [connection, wallet, market.pubkey]);

  useEffect(() => {
    loadPosition();
  }, [loadPosition]);

  const send = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    setMsg("");
    try {
      const sig = await fn();
      setMsg(`OK: ${sig.slice(0, 12)}…`);
      await loadPosition();
      onRefresh();
    } catch (e: unknown) {
      setMsg(`Error: ${e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160)}`);
    } finally {
      setBusy("");
    }
  };

  const tradeAccounts = async (sideYes: boolean) => {
    if (!wallet.publicKey) throw new Error("Connect a wallet first");
    const provider = new AnchorProvider(connection, wallet as never, {});
    const program = getProgram(provider);
    const [posPda] = positionPda(market.pubkey, wallet.publicKey);
    const [vault] = vaultPda(market.pubkey);
    const buyerUsdc = await getUsdcAccount(connection, wallet.publicKey);
    return { provider, program, posPda, vault, buyerUsdc };
  };

  const doBuy = (sideYes: boolean) =>
    send(`buy-${sideYes ? "yes" : "no"}`, async () => {
      const { program, posPda, vault, buyerUsdc } = await tradeAccounts(sideYes);
      if (!Number.isFinite(usdc) || usdc < MIN_TRADE_USDC || usdc > MAX_TRADE_USDC)
        throw new Error("Amount must be $0.10 – $1,000");
      return program.methods
        .buy(sideYes, new BN(usdc))
        .accounts({
          buyer: wallet.publicKey!,
          market: market.pubkey,
          vault,
          buyerUsdc,
        })
        .rpc();
    });

  const doSell = (sideYes: boolean) =>
    send(`sell-${sideYes ? "yes" : "no"}`, async () => {
      const { program, posPda, vault, buyerUsdc } = await tradeAccounts(sideYes);
      const held = sideYes ? position?.yesShares ?? 0 : position?.noShares ?? 0;
      if (held <= 0) throw new Error("No shares to sell on this side");
      return program.methods
        .sell(sideYes, new BN(held))
        .accounts({
          buyer: wallet.publicKey!,
          market: market.pubkey,
          vault,
          buyerUsdc,
        })
        .rpc();
    });

  const doResolve = () =>
    send("resolve", async () => {
      if (!wallet.publicKey) throw new Error("Connect a wallet first");
      const provider = new AnchorProvider(connection, wallet as never, {});
      const program = getProgram(provider);
      return program.methods
        .resolve()
        .accounts({ market: market.pubkey, priceUpdate: PYTH_PUSH_ACCOUNT })
        .rpc();
    });

  const doClaim = () =>
    send("claim", async () => {
      if (!wallet.publicKey) throw new Error("Connect a wallet first");
      const provider = new AnchorProvider(connection, wallet as never, {});
      const program = getProgram(provider);
      const [posPda] = positionPda(market.pubkey, wallet.publicKey);
      const [vault] = vaultPda(market.pubkey);
      const claimerUsdc = await getUsdcAccount(connection, wallet.publicKey);
      return program.methods
        .claim()
        .accounts({
          claimer: wallet.publicKey,
          market: market.pubkey,
          vault,
          claimerUsdc,
        })
        .rpc();
    });

  const sharesPreview = (sideYes: boolean) =>
    lmsrSharesForUsdc(usdc, market.yesSupply, market.noSupply, sideYes, market.liquidityB);
  const winningShares = market.outcomeYes
    ? position?.yesShares ?? 0
    : position?.noShares ?? 0;
  const status = market.resolved
    ? `Resolved: ${market.outcomeYes ? "YES" : "NO"} won`
    : expired
      ? "Expired — awaiting resolve"
      : mounted
        ? `Open — closes in ${formatCountdown(market.expiryUnix)}`
        : "Open";

  return (
    <div style={card}>
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>
            SOL ≥ {formatUsd1e6(market.strikeUsd1e6)}
          </div>
          <div style={{ color: "#9a9ab0", fontSize: 13 }}>
            closes {new Date(market.expiryUnix * 1000).toUTCString().slice(0, 22)} UTC
          </div>
        </div>
        <div style={{ textAlign: "right", fontSize: 13, color: expired ? "#fbbf24" : "#4ade80" }}>
          {status}
        </div>
      </div>

      <div style={{ display: "flex", gap: 16, marginTop: 12, fontSize: 14 }}>
        <div>
          <span style={{ color: "#4ade80" }}>YES {(pYes * 100).toFixed(1)}%</span>
          <div style={{ color: "#9a9ab0", fontSize: 12 }}>
            {((market.yesSupply / 1_000_000) | 0).toLocaleString()} shares
          </div>
        </div>
        <div>
          <span style={{ color: "#f87171" }}>NO {(pNo * 100).toFixed(1)}%</span>
          <div style={{ color: "#9a9ab0", fontSize: 12 }}>
            {((market.noSupply / 1_000_000) | 0).toLocaleString()} shares
          </div>
        </div>
        {solPrice && (
          <div>
            <span style={{ color: "#7dd3fc" }}>SOL ${solPrice.priceUsd.toFixed(2)}</span>
            <div style={{ color: "#9a9ab0", fontSize: 12 }}>
              Pyth, {solPrice.ageSecs}s ago
            </div>
          </div>
        )}
      </div>

      {position && (position.yesShares > 0 || position.noShares > 0) && (
        <div style={{ marginTop: 10, fontSize: 13, color: "#e8e8ef" }}>
          Your position: {position.yesShares / 1_000_000} YES ·{" "}
          {position.noShares / 1_000_000} NO
          {market.resolved &&
            (winningShares > 0
              ? ` — you won $${(winningShares / 1_000_000).toFixed(2)}${position.claimed ? " (claimed)" : ""}`
              : " — your side lost")}
        </div>
      )}

      {!market.resolved && !expired && (
        <div style={{ marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal"
            style={input}
            aria-label="USDC amount"
          />
          <span style={{ fontSize: 13, color: "#9a9ab0" }}>USDC</span>
          <button
            style={{ ...btn, background: "#166534" }}
            disabled={!!busy || !wallet.publicKey}
            onClick={() => doBuy(true)}
          >
            {busy === "buy-yes" ? "…" : `Buy YES (~${(sharesPreview(true) / 1_000_000).toFixed(2)} shares)`}
          </button>
          <button
            style={{ ...btn, background: "#7f1d1d" }}
            disabled={!!busy || !wallet.publicKey}
            onClick={() => doBuy(false)}
          >
            {busy === "buy-no" ? "…" : `Buy NO (~${(sharesPreview(false) / 1_000_000).toFixed(2)} shares)`}
          </button>
          {position && position.yesShares > 0 && (
            <button style={btn} disabled={!!busy} onClick={() => doSell(true)}>
              {busy === "sell-yes" ? "…" : "Sell all YES"}
            </button>
          )}
          {position && position.noShares > 0 && (
            <button style={btn} disabled={!!busy} onClick={() => doSell(false)}>
              {busy === "sell-no" ? "…" : "Sell all NO"}
            </button>
          )}
        </div>
      )}

      {expired && !market.resolved && (
        <div style={{ marginTop: 12 }}>
          <button style={{ ...btn, background: "#854d0e" }} disabled={!!busy || !wallet.publicKey} onClick={doResolve}>
            {busy === "resolve" ? "…" : "Resolve from Pyth price"}
          </button>
        </div>
      )}

      {market.resolved && winningShares > 0 && !position?.claimed && (
        <div style={{ marginTop: 12 }}>
          <button style={{ ...btn, background: "#166534" }} disabled={!!busy || !wallet.publicKey} onClick={doClaim}>
            {busy === "claim" ? "…" : `Claim $${(winningShares / 1_000_000).toFixed(2)}`}
          </button>
        </div>
      )}

      {msg && (
        <div style={{ marginTop: 10, fontSize: 12, color: msg.startsWith("OK") ? "#4ade80" : "#f87171" }}>
          {msg}
        </div>
      )}
      <div style={{ marginTop: 8, fontSize: 11, color: "#666680" }}>
        <a href={`${EXPLORER}/address/${market.pubkey.toBase58()}?cluster=devnet`} target="_blank" rel="noreferrer">
          {shortKey(market.pubkey)}
        </a>{" "}
        · creator {shortKey(market.creator)}
      </div>
    </div>
  );
}

function Terminal() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [solPrice, setSolPrice] = useState<PythPrice | null>(null);
  const [loading, setLoading] = useState(true);
  const [strike, setStrike] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  // Hydration guard (F2): `nextHourClose()` in the Create button label is
  // time-derived; render it only after mount (see MarketCard).
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const loadMarkets = useCallback(async () => {
    try {
      const provider = new AnchorProvider(
        connection,
        wallet as never,
        {}
      );
      const program = getProgram(provider);
      const all = await program.account.market.all();
      const rows: MarketRow[] = all.map((m) => ({
        pubkey: m.publicKey,
        creator: m.account.creator as PublicKey,
        strikeUsd1e6: (m.account.strikeUsd1E6 as BN).toNumber(),
        expiryUnix: (m.account.expiryUnix as BN).toNumber(),
        yesSupply: (m.account.yesSupply as BN).toNumber(),
        noSupply: (m.account.noSupply as BN).toNumber(),
        liquidityB: (m.account.liquidityB as BN).toNumber(),
        resolved: m.account.resolved as boolean,
        resolvedAt: (m.account.resolvedAt as BN).toNumber(),
        outcomeYes: m.account.outcomeYes as boolean,
        vault: m.account.vault as PublicKey,
        bump: m.account.bump as number,
      }));
      rows.sort((a, b) => a.expiryUnix - b.expiryUnix);
      setMarkets(rows);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }, [connection, wallet]);

  const loadPrice = useCallback(async () => {
    const p = await fetchSolPrice(connection);
    if (p) setSolPrice(p);
  }, [connection]);

  useEffect(() => {
    loadMarkets();
    loadPrice();
    const t = setInterval(() => {
      loadPrice();
      loadMarkets();
    }, 15000);
    return () => clearInterval(t);
  }, [loadMarkets, loadPrice]);

  useEffect(() => {
    if (solPrice && !strike) setStrike(Math.round(solPrice.priceUsd).toString());
  }, [solPrice, strike]);

  const createMarket = async () => {
    if (!wallet.publicKey) return;
    setBusy("create");
    setMsg("");
    try {
      const provider = new AnchorProvider(connection, wallet as never, {});
      const program = getProgram(provider);
      const strikeUsd1e6 = Math.round(parseFloat(strike) * 1_000_000);
      const expiry = nextHourClose();
      const [marketPdaKey] = marketPda(wallet.publicKey, expiry);
      const [vault] = vaultPda(marketPdaKey);
      const creatorUsdc = await getUsdcAccount(connection, wallet.publicKey);
      const sig = await program.methods
        .createMarket(new BN(strikeUsd1e6), new BN(expiry))
        .accounts({
          creator: wallet.publicKey,
          creatorUsdc,
        })
        .rpc();
      setMsg(`Market created: ${sig.slice(0, 12)}… (subsidy $${(SUBSIDY_USDC / 1_000_000).toFixed(2)} paid)`);
      await loadMarkets();
    } catch (e: unknown) {
      setMsg(`Error: ${e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200)}`);
    } finally {
      setBusy("");
    }
  };

  return (
    <main style={{ maxWidth: 860, margin: "0 auto", padding: "20px 16px 60px" }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 30 }}>⏳ Hourglass</h1>
          <p style={{ margin: "4px 0 0", color: "#9a9ab0", fontSize: 14 }}>
            Bet on where SOL closes next hour. Resolved automatically by the
            Pyth price feed. No one can rig it.
          </p>
        </div>
        <ConnectButton />
      </header>

      <div style={{ ...card, marginTop: 20, display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ fontSize: 12, color: "#9a9ab0" }}>SOL / USD — Pyth (devnet)</div>
          <div style={{ fontSize: 28, fontWeight: 700 }}>
            {solPrice ? `$${solPrice.priceUsd.toFixed(2)}` : "…"}
          </div>
          <div style={{ fontSize: 12, color: "#9a9ab0" }}>
            {solPrice
              ? `±$${solPrice.confUsd.toFixed(3)} · published ${solPrice.ageSecs}s ago · verification ${solPrice.verificationFull ? "Full" : "Partial"}`
              : "loading price…"}
          </div>
        </div>
        <div style={{ fontSize: 12, color: "#9a9ab0", textAlign: "right" }}>
          <div>Network: Solana devnet</div>
          <div>Program: {shortKey(PROGRAM_ID)}</div>
          <div>1 winning share = $1.00 · min trade $0.10</div>
        </div>
      </div>

      <section style={{ ...card, marginTop: 16 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 16 }}>Create the next hourly market</h2>
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "#9a9ab0" }}>
          Strike defaults to the current SOL price. The market closes at the
          next hour. Creating a market deposits a ${(SUBSIDY_USDC / 1_000_000).toFixed(2)} LMSR
          subsidy (the market maker&apos;s worst-case loss) from your devnet USDC.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input
            value={strike}
            onChange={(e) => setStrike(e.target.value)}
            inputMode="decimal"
            style={input}
            aria-label="Strike price in USD"
          />
          <span style={{ fontSize: 13, color: "#9a9ab0" }}>USD strike</span>
          <button
            style={{ ...btn, background: "#1d4ed8" }}
            disabled={!!busy || !wallet.publicKey}
            onClick={createMarket}
          >
            {busy === "create"
              ? "…"
              : mounted
                ? `Create market (closes ${new Date(nextHourClose() * 1000).toUTCString().slice(17, 22)} UTC)`
                : "Create market"}
          </button>
          {!wallet.publicKey && (
            <span style={{ fontSize: 13, color: "#fbbf24" }}>Connect a wallet to trade.</span>
          )}
        </div>
        {msg && (
          <div style={{ marginTop: 10, fontSize: 12, color: msg.startsWith("Market") ? "#4ade80" : "#f87171" }}>
            {msg}
          </div>
        )}
      </section>

      <h2 style={{ fontSize: 16, margin: "24px 0 12px" }}>
        Markets {loading ? "(loading…)" : `(${markets.length})`}
      </h2>
      {markets.length === 0 && !loading && (
        <p style={{ color: "#9a9ab0", fontSize: 14 }}>
          No markets yet. Create the first one above.
        </p>
      )}
      {markets.map((m) => (
        <MarketCard key={m.pubkey.toBase58()} market={m} solPrice={solPrice} onRefresh={loadMarkets} />
      ))}

      <section style={{ ...card, marginTop: 16 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 16 }}>Try it yourself — devnet, free</h2>
        <ol style={{ margin: "0 0 4px", paddingLeft: 20, fontSize: 13, color: "#c9c9d6", lineHeight: 1.7 }}>
          <li>
            Get devnet SOL: <code>solana airdrop 2 --url devnet</code> (Solana CLI).
          </li>
          <li>
            Get devnet USDC (20 per request):{" "}
            <a href="https://faucet.circle.com" target="_blank" rel="noreferrer">faucet.circle.com</a>{" "}
            → Solana Devnet → paste your wallet address (1 request per asset + network every 2h).
          </li>
          <li>
            Switch Phantom to Devnet (Settings → Developer Settings → Testnet Mode), then Connect above.
          </li>
          <li>
            Create a market: set a strike, click Create market — a $6.93 LMSR subsidy comes from your devnet
            USDC. The market closes at the next hour.
          </li>
          <li>
            Trade from $0.10, then anyone can Resolve after expiry and winners Claim — 1 winning share pays
            exactly $1.00 USDC.
          </li>
        </ol>
        <p style={{ margin: "4px 0 0", fontSize: 12, color: "#9a9ab0" }}>
          No real money — devnet only. Full walkthrough + proof of two exact-settlement live flows in the{" "}
          <a href="https://github.com/Ipan8/hourglass" target="_blank" rel="noreferrer">README</a>.
        </p>
      </section>

      <footer style={{ marginTop: 32, fontSize: 12, color: "#666680" }}>
        <p>
          Hourglass — Solana Perps &amp; Prediction Markets Hackathon, Dec 2026.
          Devnet demo, not mainnet. One winning share pays exactly $1.00 USDC.
          Resolution reads the Pyth SOL/USD PriceUpdateV2 account on-chain and
          requires Full guardian verification.
        </p>
        <p>
          Program{" "}
          <a href={`${EXPLORER}/address/${PROGRAM_ID.toBase58()}?cluster=devnet`} target="_blank" rel="noreferrer">
            {PROGRAM_ID.toBase58()}
          </a>{" "}
          ·{" "}
          <a href="https://github.com/Ipan8/hourglass" target="_blank" rel="noreferrer">
            github.com/Ipan8/hourglass
          </a>
        </p>
      </footer>
    </main>
  );
}

const card: React.CSSProperties = {
  background: "#12121c",
  border: "1px solid #26263a",
  borderRadius: 12,
  padding: 16,
  marginBottom: 12,
};

const btn: React.CSSProperties = {
  background: "#27273a",
  color: "#fff",
  border: "1px solid #3a3a55",
  borderRadius: 8,
  padding: "8px 14px",
  fontSize: 14,
};

const input: React.CSSProperties = {
  background: "#0a0a0f",
  color: "#e8e8ef",
  border: "1px solid #3a3a55",
  borderRadius: 8,
  padding: "8px 12px",
  fontSize: 14,
  width: 120,
};

export default function Page() {
  const wallets = useMemo(() => [new PhantomWalletAdapter()], []);
  return (
    <ConnectionProvider endpoint={DEVNET_RPC}>
      <WalletProvider wallets={wallets} autoConnect>
        <Terminal />
      </WalletProvider>
    </ConnectionProvider>
  );
}
