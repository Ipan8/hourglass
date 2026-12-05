//! Hourglass — hourly prediction markets on Solana, auto-resolved by Pyth.
//!
//! One market = one binary question: "Is SOL/USD >= strike when the hour
//! closes?" Shares are accounting entries (Position PDAs), not SPL tokens —
//! transferable shares are a v2 feature, deliberately out of scope.
//!
//! Pricing is the **logarithmic market scoring rule (LMSR)**, the standard
//! for binary prediction markets:
//!
//! ```text
//! C(q_yes, q_no) = b * ln(e^(q_yes/b) + e^(q_no/b))
//! p_yes          = e^(q_yes/b) / (e^(q_yes/b) + e^(q_no/b)),  p_no = 1 - p_yes
//! ```
//!
//! - Buying YES raises p_yes; buying NO raises p_no. Prices always sum to 1.
//! - A trade's cost is the difference of C before and after the trade, so
//!   buy-then-sell immediately returns (almost) exactly what you paid —
//!   there is no money pump and no spread to exploit.
//! - The market maker's worst-case loss is bounded by b*ln(2). The creator
//!   funds that bound once, as a subsidy deposited into the vault at market
//!   creation. The vault can therefore always pay every winning share.
//! - One winning share pays exactly $1 (1_000_000 USDC base units) at
//!   resolution. No pro-rata math, no reserve snapshot.
//!
//! All LMSR math uses f64 with the log-sum-exp trick (exponents are kept
//! <= 0), so it cannot overflow for any reachable market size. A single
//! trade is capped at 100*b of USDC so the cost inversion stays in f64 range.
//!
//! Resolution is trustless: `resolve` reads a Pyth PriceUpdateV2 account,
//! verifies it is owned by the Pyth Receiver program, checks the feed id is
//! SOL/USD and the publish time falls inside [expiry, expiry + 600s], then
//! compares the normalized price against the strike. No human resolver.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use pyth_solana_receiver_sdk::price_update::{FeedId, PriceUpdateV2};

declare_id!("EvUS3UBj4sEafHMT4FuywK73bKQ8BVRdTCrr2iZ7PX1u");

/// SOL/USD price feed id (32-byte hex ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d).
pub const SOL_USD_FEED_ID: FeedId = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];

/// Devnet USDC mint. Mainnet USDC is EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v.
/// The program targets devnet for the hackathon demo; mainnet is a one-line change.
pub const USDC_MINT: Pubkey = pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");

/// LMSR liquidity parameter, in share units (1 share = 1_000_000 units = $1).
/// b = 10 shares. The market maker's worst-case loss is b*ln(2) ~= $6.93,
/// funded once by the creator as SUBSIDY_USDC.
pub const LIQUIDITY_B: u64 = 10_000_000;
/// Creator subsidy deposited at market creation: ceil(b * ln 2).
pub const SUBSIDY_USDC: u64 = 6_931_472;
/// Maximum single trade: 100 * b of USDC ($1,000). Keeps the LMSR cost
/// inversion inside f64 range.
pub const MAX_TRADE_USDC: u64 = 1_000_000_000;
/// Minimum trade size: $0.10 of USDC (6 decimals).
pub const MIN_TRADE_USDC: u64 = 100_000;
/// USDC base units paid per micro-share at resolution. Shares are
/// micro-denominated throughout the LMSR math (1_000_000 micro-shares =
/// 1 share = $1), so one micro-share pays exactly 1 base unit.
/// (Was 1_000_000 — that overpaid by 1e6x and made every claim fail with
/// InsufficientReserve; proven by the first devnet live-flow run, 5 Dec 2026.)
pub const PAYOUT_PER_MICRO_SHARE_USDC: u64 = 1;
/// A resolve price must be published inside [expiry, expiry + this].
pub const RESOLVE_WINDOW_SECS: i64 = 600;
/// Max age (seconds) the Pyth price may have versus the on-chain clock.
pub const MAX_PRICE_AGE_SECS: u64 = 300;
/// Maximum market lifetime at creation: 7 days.
pub const MAX_MARKET_LIFETIME_SECS: i64 = 7 * 24 * 3600;
/// After this long past resolution, the creator may sweep the leftover vault
/// balance (unclaimed winnings are forfeited after the window).
pub const CLAIM_WINDOW_SECS: i64 = 7 * 24 * 3600;

#[program]
pub mod hourglass {
    use super::*;

    /// Create a new hourly market. Strike is USD * 1e6 (e.g. $56.73 -> 56_730_000).
    /// Expiry is a unix timestamp; must be in the future and within 7 days.
    /// The creator deposits the LMSR subsidy (SUBSIDY_USDC) into the vault.
    pub fn create_market(
        ctx: Context<CreateMarket>,
        strike_usd_1e6: u64,
        expiry_unix: i64,
    ) -> Result<()> {
        require!(strike_usd_1e6 > 0, HourglassError::InvalidStrike);
        let now = Clock::get()?.unix_timestamp;
        require!(expiry_unix > now, HourglassError::InvalidExpiry);
        require!(
            expiry_unix - now <= MAX_MARKET_LIFETIME_SECS,
            HourglassError::InvalidExpiry
        );

        // Creator funds the LMSR subsidy.
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.creator_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.creator.to_account_info(),
                },
            ),
            SUBSIDY_USDC,
        )?;

        let market = &mut ctx.accounts.market;
        market.creator = ctx.accounts.creator.key();
        market.strike_usd_1e6 = strike_usd_1e6;
        market.expiry_unix = expiry_unix;
        market.yes_supply = 0;
        market.no_supply = 0;
        market.liquidity_b = LIQUIDITY_B;
        market.resolved = false;
        market.resolved_at = 0;
        market.outcome_yes = false;
        market.vault = ctx.accounts.vault.key();
        market.bump = ctx.bumps.market;

        emit!(MarketCreated {
            market: market.key(),
            creator: market.creator,
            strike_usd_1e6,
            expiry_unix,
        });
        Ok(())
    }

    /// Buy YES (side=true) or NO (side=false) shares with USDC.
    /// Shares are priced by the LMSR cost function; buying a side raises its price.
    pub fn buy(ctx: Context<Trade>, side_yes: bool, usdc_amount: u64) -> Result<()> {
        let market = &mut ctx.accounts.market;
        let now = Clock::get()?.unix_timestamp;
        require!(!market.resolved, HourglassError::MarketResolved);
        require!(now < market.expiry_unix, HourglassError::MarketExpired);
        require!(usdc_amount >= MIN_TRADE_USDC, HourglassError::TradeTooSmall);
        require!(usdc_amount <= MAX_TRADE_USDC, HourglassError::TradeTooLarge);

        let shares = lmsr_shares_for_usdc(
            usdc_amount,
            market.yes_supply,
            market.no_supply,
            market.liquidity_b,
            side_yes,
        )?;
        require!(shares > 0, HourglassError::TradeTooSmall);

        // Move USDC from the buyer into the vault.
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.buyer_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.buyer.to_account_info(),
                },
            ),
            usdc_amount,
        )?;

        let market = &mut ctx.accounts.market;
        if side_yes {
            market.yes_supply = market
                .yes_supply
                .checked_add(shares)
                .ok_or(HourglassError::MathOverflow)?;
        } else {
            market.no_supply = market
                .no_supply
                .checked_add(shares)
                .ok_or(HourglassError::MathOverflow)?;
        }

        let position = &mut ctx.accounts.position;
        if position.owner == Pubkey::default() {
            position.owner = ctx.accounts.buyer.key();
            position.market = market.key();
            position.bump = ctx.bumps.position;
        }
        if side_yes {
            position.yes_shares = position
                .yes_shares
                .checked_add(shares)
                .ok_or(HourglassError::MathOverflow)?;
        } else {
            position.no_shares = position
                .no_shares
                .checked_add(shares)
                .ok_or(HourglassError::MathOverflow)?;
        }

        emit!(TradeExecuted {
            market: market.key(),
            trader: ctx.accounts.buyer.key(),
            side_yes,
            usdc_amount,
            shares,
        });
        Ok(())
    }

    /// Sell YES (side=true) or NO (side=false) shares back for USDC.
    /// Payout is the LMSR cost difference; selling returns (almost) exactly
    /// what the shares cost to buy — no spread to exploit.
    pub fn sell(ctx: Context<Trade>, side_yes: bool, shares: u64) -> Result<()> {
        let market = &mut ctx.accounts.market;
        let now = Clock::get()?.unix_timestamp;
        require!(!market.resolved, HourglassError::MarketResolved);
        require!(now < market.expiry_unix, HourglassError::MarketExpired);
        require!(shares > 0, HourglassError::TradeTooSmall);

        let position = &mut ctx.accounts.position;
        let held = if side_yes {
            position.yes_shares
        } else {
            position.no_shares
        };
        require!(held >= shares, HourglassError::InsufficientShares);

        let payout = lmsr_usdc_for_shares(
            shares,
            market.yes_supply,
            market.no_supply,
            market.liquidity_b,
            side_yes,
        )?;
        require!(payout > 0, HourglassError::TradeTooSmall);

        // Vault pays out; the market PDA signs as vault authority.
        let creator_key = market.creator;
        let expiry_bytes = market.expiry_unix.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"market",
            creator_key.as_ref(),
            expiry_bytes.as_ref(),
            &[market.bump],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.buyer_usdc.to_account_info(),
                    authority: market.to_account_info(),
                },
                &[seeds],
            ),
            payout,
        )?;

        let market = &mut ctx.accounts.market;
        if side_yes {
            market.yes_supply -= shares;
            position.yes_shares -= shares;
        } else {
            market.no_supply -= shares;
            position.no_shares -= shares;
        }

        emit!(TradeExecuted {
            market: market.key(),
            trader: ctx.accounts.buyer.key(),
            side_yes,
            usdc_amount: payout,
            shares,
        });
        Ok(())
    }

    /// Resolve the market from a Pyth price update. Anyone may call it after expiry.
    /// The price must be the SOL/USD feed, published inside [expiry, expiry + 600s].
    /// Outcome is YES when price >= strike.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        let now = Clock::get()?.unix_timestamp;
        require!(!market.resolved, HourglassError::MarketResolved);
        require!(now >= market.expiry_unix, HourglassError::MarketNotExpired);

        // Account<'info, PriceUpdateV2> already guarantees the account is owned
        // by the Pyth Receiver program (rec5EKMG...). get_price_no_older_than
        // additionally requires Full guardian verification and a fresh price.
        let clock = Clock::get()?;
        let price = ctx
            .accounts
            .price_update
            .get_price_no_older_than(&clock, MAX_PRICE_AGE_SECS, &SOL_USD_FEED_ID)
            .map_err(|_| HourglassError::InvalidOraclePrice)?;
        require!(
            price.publish_time >= market.expiry_unix,
            HourglassError::PriceTooOld
        );
        require!(
            price.publish_time <= market.expiry_unix + RESOLVE_WINDOW_SECS,
            HourglassError::PriceTooNew
        );
        let price_usd_1e6 = normalize_to_usd_1e6(price.price, price.exponent)?;

        let market = &mut ctx.accounts.market;
        market.resolved = true;
        market.resolved_at = now;
        market.outcome_yes = price_usd_1e6 >= market.strike_usd_1e6;

        emit!(Resolved {
            market: market.key(),
            outcome_yes: market.outcome_yes,
            price_usd_1e6,
            publish_time: price.publish_time,
        });
        Ok(())
    }

    /// Claim winnings. Each winning share pays exactly $1; shares are
    /// micro-denominated, so the payout in USDC base units equals the
    /// micro-share count (PAYOUT_PER_MICRO_SHARE_USDC = 1).
    /// Losing shares pay 0. One claim per position.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.resolved, HourglassError::MarketNotResolved);
        let position = &mut ctx.accounts.position;
        require!(!position.claimed, HourglassError::AlreadyClaimed);

        let user_shares = if market.outcome_yes {
            position.yes_shares
        } else {
            position.no_shares
        };
        require!(user_shares > 0, HourglassError::NoWinningShares);
        let payout = user_shares
            .checked_mul(PAYOUT_PER_MICRO_SHARE_USDC)
            .ok_or(HourglassError::MathOverflow)?;
        require!(
            ctx.accounts.vault.amount >= payout,
            HourglassError::InsufficientReserve
        );

        position.claimed = true;

        let creator_key = market.creator;
        let expiry_bytes = market.expiry_unix.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"market",
            creator_key.as_ref(),
            expiry_bytes.as_ref(),
            &[market.bump],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.claimer_usdc.to_account_info(),
                    authority: market.to_account_info(),
                },
                &[seeds],
            ),
            payout,
        )?;

        emit!(Claimed {
            market: market.key(),
            claimer: ctx.accounts.claimer.key(),
            payout,
        });
        Ok(())
    }

    /// Sweep the leftover vault balance to the creator, only after resolution and
    /// only when either nobody holds the winning side, or the 7-day claim
    /// window has passed. Without this, leftover subsidy / unclaimed winnings
    /// would lock in the vault forever.
    pub fn sweep(ctx: Context<Sweep>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.resolved, HourglassError::MarketNotResolved);
        let now = Clock::get()?.unix_timestamp;
        let winning_supply = if market.outcome_yes {
            market.yes_supply
        } else {
            market.no_supply
        };
        let no_winners = winning_supply == 0;
        let window_passed = now >= market.resolved_at + CLAIM_WINDOW_SECS;
        require!(
            no_winners || window_passed,
            HourglassError::ClaimWindowOpen
        );
        let amount = ctx.accounts.vault.amount;
        require!(amount > 0, HourglassError::EmptyVault);

        let creator_key = market.creator;
        let expiry_bytes = market.expiry_unix.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"market",
            creator_key.as_ref(),
            expiry_bytes.as_ref(),
            &[market.bump],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.creator_usdc.to_account_info(),
                    authority: market.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        Ok(())
    }
}

/// LMSR cost function C(q_yes, q_no) = b * ln(e^(q_yes/b) + e^(q_no/b)),
/// computed with the log-sum-exp trick so it cannot overflow.
fn lmsr_cost(q_yes: u64, q_no: u64, b: u64) -> Result<f64> {
    let bf = b as f64;
    require!(bf > 0.0, HourglassError::MathOverflow);
    let m = (q_yes.max(q_no) as f64) / bf;
    let sum = ((q_yes as f64 / bf) - m).exp() + ((q_no as f64 / bf) - m).exp();
    Ok(bf * (m + sum.ln()))
}

/// Implied probability of YES (0.0..1.0), overflow-safe.
/// Test-only helper: the frontend computes prices off-chain from q_yes/q_no.
#[cfg(test)]
fn lmsr_price_yes(q_yes: u64, q_no: u64, b: u64) -> Result<f64> {
    let bf = b as f64;
    require!(bf > 0.0, HourglassError::MathOverflow);
    let diff = (q_no as f64 - q_yes as f64) / bf;
    Ok(1.0 / (1.0 + diff.exp()))
}

/// Shares minted for `usdc` of the chosen side, by inverting the LMSR cost:
/// e^((q_side+d)/b) = e^(usdc/b) * (e^(q_yes/b) + e^(q_no/b)) - e^(q_other/b).
/// The log-sum-exp form keeps every exponent <= 0 except e^(usdc/b), which is
/// bounded by the MAX_TRADE_USDC cap (usdc/b <= 100).
fn lmsr_shares_for_usdc(
    usdc: u64,
    q_yes: u64,
    q_no: u64,
    b: u64,
    side_yes: bool,
) -> Result<u64> {
    let bf = b as f64;
    require!(bf > 0.0, HourglassError::MathOverflow);
    let m = (q_yes.max(q_no) as f64) / bf;
    let s = ((q_yes as f64 / bf) - m).exp() + ((q_no as f64 / bf) - m).exp();
    let q_other = if side_yes { q_no } else { q_yes } as f64;
    // e^((q_side+d)/b - m) = e^(usdc/b) * s - e^(q_other/b - m)
    let inner = (usdc as f64 / bf).exp() * s - ((q_other / bf) - m).exp();
    require!(inner > 0.0, HourglassError::MathOverflow);
    let q_side = if side_yes { q_yes } else { q_no } as f64;
    let q_new = (m + inner.ln()) * bf;
    let delta = q_new - q_side;
    require!(delta > 0.0, HourglassError::MathOverflow);
    // Truncate toward zero: rounding favors the pool, never the trader.
    Ok(delta as u64)
}

/// USDC paid for selling `shares` of the chosen side:
/// payout = C(q) - C(q - shares). Always <= what the shares cost to buy.
fn lmsr_usdc_for_shares(
    shares: u64,
    q_yes: u64,
    q_no: u64,
    b: u64,
    side_yes: bool,
) -> Result<u64> {
    let (qy, qn) = if side_yes {
        (
            q_yes.checked_sub(shares).ok_or(HourglassError::MathOverflow)?,
            q_no,
        )
    } else {
        (
            q_yes,
            q_no.checked_sub(shares).ok_or(HourglassError::MathOverflow)?,
        )
    };
    let payout = lmsr_cost(q_yes, q_no, b)? - lmsr_cost(qy, qn, b)?;
    require!(payout > 0.0, HourglassError::MathOverflow);
    Ok(payout as u64)
}

/// Normalize a Pyth price (value * 10^exponent USD) to USD * 1e6, with i128 math.
fn normalize_to_usd_1e6(price: i64, exponent: i32) -> Result<u64> {
    require!(price > 0, HourglassError::InvalidOraclePrice);
    let shift = exponent
        .checked_add(6)
        .ok_or(HourglassError::MathOverflow)?;
    require!(
        (-18..=18).contains(&shift),
        HourglassError::InvalidOraclePrice
    );
    let v = price as i128;
    let out = if shift >= 0 {
        let factor = 10i128
            .checked_pow(shift as u32)
            .ok_or(HourglassError::MathOverflow)?;
        v.checked_mul(factor)
            .ok_or(HourglassError::MathOverflow)?
    } else {
        let factor = 10i128
            .checked_pow((-shift) as u32)
            .ok_or(HourglassError::MathOverflow)?;
        v.checked_div(factor)
            .ok_or(HourglassError::MathOverflow)?
    };
    let out_u64: u64 = out
        .try_into()
        .map_err(|_| HourglassError::InvalidOraclePrice)?;
    Ok(out_u64)
}

#[derive(Accounts)]
#[instruction(strike_usd_1e6: u64, expiry_unix: i64)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", creator.key().as_ref(), &expiry_unix.to_le_bytes()],
        bump,
    )]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = creator,
        seeds = [b"vault", market.key().as_ref()],
        bump,
        token::mint = usdc_mint,
        token::authority = market,
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = usdc_mint, token::authority = creator)]
    pub creator_usdc: Account<'info, TokenAccount>,
    #[account(address = USDC_MINT)]
    pub usdc_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed,
        payer = buyer,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", market.key().as_ref(), buyer.key().as_ref()],
        bump,
    )]
    pub position: Account<'info, Position>,
    #[account(mut, address = market.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = usdc_mint, token::authority = buyer)]
    pub buyer_usdc: Account<'info, TokenAccount>,
    #[account(address = USDC_MINT)]
    pub usdc_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    /// Anchor verifies this account is owned by the Pyth Receiver program
    /// (rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ) and has the right
    /// discriminator. Feed id + freshness + Full verification are checked
    /// by `get_price_no_older_than` in the handler.
    pub price_update: Account<'info, PriceUpdateV2>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub claimer: Signer<'info>,
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position", market.key().as_ref(), claimer.key().as_ref()],
        bump = position.bump,
    )]
    pub position: Account<'info, Position>,
    #[account(mut, address = market.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = usdc_mint, token::authority = claimer)]
    pub claimer_usdc: Account<'info, TokenAccount>,
    #[account(address = USDC_MINT)]
    pub usdc_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Sweep<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator)]
    pub market: Account<'info, Market>,
    #[account(mut, address = market.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = usdc_mint, token::authority = creator)]
    pub creator_usdc: Account<'info, TokenAccount>,
    #[account(address = USDC_MINT)]
    pub usdc_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub creator: Pubkey,
    pub strike_usd_1e6: u64,
    pub expiry_unix: i64,
    pub yes_supply: u64,
    pub no_supply: u64,
    pub liquidity_b: u64,
    pub resolved: bool,
    pub resolved_at: i64,
    pub outcome_yes: bool,
    pub vault: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub yes_shares: u64,
    pub no_shares: u64,
    pub claimed: bool,
    pub bump: u8,
}

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub creator: Pubkey,
    pub strike_usd_1e6: u64,
    pub expiry_unix: i64,
}

#[event]
pub struct TradeExecuted {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub side_yes: bool,
    pub usdc_amount: u64,
    pub shares: u64,
}

#[event]
pub struct Resolved {
    pub market: Pubkey,
    pub outcome_yes: bool,
    pub price_usd_1e6: u64,
    pub publish_time: i64,
}

#[event]
pub struct Claimed {
    pub market: Pubkey,
    pub claimer: Pubkey,
    pub payout: u64,
}

#[error_code]
pub enum HourglassError {
    #[msg("Strike price must be greater than zero.")]
    InvalidStrike,
    #[msg("Expiry must be in the future and within 7 days.")]
    InvalidExpiry,
    #[msg("Market is already resolved.")]
    MarketResolved,
    #[msg("Market is not resolved yet.")]
    MarketNotResolved,
    #[msg("Market has expired; trading is closed.")]
    MarketExpired,
    #[msg("Market has not expired yet; cannot resolve.")]
    MarketNotExpired,
    #[msg("Trade is below the minimum size ($0.10).")]
    TradeTooSmall,
    #[msg("Trade exceeds the maximum single-trade size ($1,000).")]
    TradeTooLarge,
    #[msg("Not enough shares in this position.")]
    InsufficientShares,
    #[msg("Vault does not hold enough USDC for this payout.")]
    InsufficientReserve,
    #[msg("Pyth price is invalid, stale, or for the wrong feed.")]
    InvalidOraclePrice,
    #[msg("Pyth price was published before market expiry.")]
    PriceTooOld,
    #[msg("Pyth price was published too long after market expiry.")]
    PriceTooNew,
    #[msg("Position already claimed.")]
    AlreadyClaimed,
    #[msg("This position holds no winning shares.")]
    NoWinningShares,
    #[msg("The claim window is still open; sweep is not allowed yet.")]
    ClaimWindowOpen,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
    #[msg("Vault is empty.")]
    EmptyVault,
}

#[cfg(test)]
mod tests {
    use super::*;

    const B: u64 = LIQUIDITY_B;

    #[test]
    fn subsidy_equals_b_times_ln2() {
        // ceil(b * ln 2) = ceil(6,931,471.8) = 6,931,472.
        let exact = (B as f64) * 2f64.ln();
        assert!(exact > 6_931_471.0 && exact < 6_931_472.0);
        assert_eq!(SUBSIDY_USDC, 6_931_472);
    }

    #[test]
    fn buy_ten_dollars_of_yes_from_empty_market() {
        // From q=(0,0), $10 of YES buys ~14.90 shares and moves p_yes to ~0.816.
        let shares = lmsr_shares_for_usdc(10_000_000, 0, 0, B, true).unwrap();
        assert!(
            (14_800_000..=15_000_000).contains(&shares),
            "shares = {shares}"
        );
        let p = lmsr_price_yes(shares, 0, B).unwrap();
        assert!((0.81..0.82).contains(&p), "p_yes = {p}");
    }

    #[test]
    fn buying_one_side_raises_its_price() {
        let s1 = lmsr_shares_for_usdc(10_000_000, 0, 0, B, true).unwrap();
        // A second $10 YES buy buys FEWER shares (price rose).
        let s2 = lmsr_shares_for_usdc(10_000_000, s1, 0, B, true).unwrap();
        assert!(s2 < s1, "s1 = {s1}, s2 = {s2}");
        // And a $10 NO buy after the YES buy buys MORE shares than the first YES buy
        // (NO is now cheap: p_no ~= 0.184).
        let s3 = lmsr_shares_for_usdc(10_000_000, s1, 0, B, false).unwrap();
        assert!(s3 > s1, "s1 = {s1}, s3 = {s3}");
    }

    #[test]
    fn buy_then_sell_returns_the_same_money() {
        // No money pump: selling the shares just bought returns (almost) the $10.
        let shares = lmsr_shares_for_usdc(10_000_000, 0, 0, B, true).unwrap();
        let back = lmsr_usdc_for_shares(shares, shares, 0, B, true).unwrap();
        assert!(
            (9_999_000..=10_000_000).contains(&back),
            "payout = {back}"
        );
    }

    #[test]
    fn sell_payout_never_exceeds_buy_cost() {
        // For any sequence, selling can never return more than the shares cost.
        let s1 = lmsr_shares_for_usdc(10_000_000, 0, 0, B, true).unwrap();
        let s2 = lmsr_shares_for_usdc(5_000_000, s1, 0, B, true).unwrap();
        let back = lmsr_usdc_for_shares(s2, s1 + s2, 0, B, true).unwrap();
        assert!(back <= 5_000_000, "payout = {back}");
        assert!(back > 4_900_000, "payout = {back}");
    }

    #[test]
    fn prices_sum_to_one() {
        for (qy, qn) in [(0, 0), (14_898_801, 0), (14_898_801, 23_361_696), (100_000_000, 5_000_000)]
        {
            let p_yes = lmsr_price_yes(qy, qn, B).unwrap();
            let p_no = 1.0 - p_yes;
            assert!(p_yes > 0.0 && p_yes < 1.0, "p_yes = {p_yes}");
            assert!(p_no > 0.0 && p_no < 1.0, "p_no = {p_no}");
            assert!((p_yes + p_no - 1.0).abs() < 1e-12);
        }
        assert!((lmsr_price_yes(0, 0, B).unwrap() - 0.5).abs() < 1e-12);
    }

    #[test]
    fn cost_function_never_overflows() {
        // Even at absurd market sizes the log-sum-exp trick stays finite.
        let c = lmsr_cost(u64::MAX / 2, u64::MAX / 3, B).unwrap();
        assert!(c.is_finite(), "cost = {c}");
        // At absurd sizes the price may saturate to exactly 0.0 or 1.0 in f64
        // (economically correct: one side is ~certain) — finite is what matters.
        let p = lmsr_price_yes(u64::MAX / 2, u64::MAX / 3, B).unwrap();
        assert!(p.is_finite() && p >= 0.0 && p <= 1.0, "p = {p}");
        // At realistic large sizes the price stays strictly inside (0, 1).
        // q/b = 20 here (200 shares one-sided); f64 saturates only past q/b ~= 36.
        let p2 = lmsr_price_yes(200_000_000, 0, B).unwrap();
        assert!(p2.is_finite() && p2 > 0.0 && p2 < 1.0, "p2 = {p2}");
    }

    #[test]
    fn normalize_pyth_price() {
        // SOL at $56.73, exponent -8: raw 5_673_000_000 -> 56_730_000 (USD 1e6).
        assert_eq!(normalize_to_usd_1e6(5_673_000_000, -8).unwrap(), 56_730_000);
        // Exponent -6: raw value is already USD 1e6.
        assert_eq!(normalize_to_usd_1e6(150_000_000, -6).unwrap(), 150_000_000);
        // Exponent -2: raw 56 -> $0.56 -> 560_000 (USD 1e6).
        assert_eq!(normalize_to_usd_1e6(56, -2).unwrap(), 560_000);
        // Zero or negative price is rejected.
        assert!(normalize_to_usd_1e6(0, -8).is_err());
        assert!(normalize_to_usd_1e6(-1, -8).is_err());
        // Absurd exponents are rejected.
        assert!(normalize_to_usd_1e6(1_000_000, 30).is_err());
    }
}
