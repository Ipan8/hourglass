import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Hourglass — Hourly prediction markets on Solana",
  description:
    "Bet on where SOL closes next hour. Resolved automatically by the Pyth price feed. No one can rig it.",
  icons: { icon: "/favicon.ico" },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
