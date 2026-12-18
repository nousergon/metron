"""Portfolio analytics over persisted transactions.

Reads a portfolio's stored ``transactions`` and runs them through the engine ledger
(``portfolio_analytics.domain.ledger``) to derive **current holdings** (FIFO cost
basis) and **realized gains** (short/long-term) — the price-free analytics that a
plain transaction history fully determines.

Market value, unrealized P&L, and time-weighted performance need an EOD price series
and are intentionally out of scope here: they arrive with the price service (plan §6
PH1 Marketstack increment). Reporting a market value we cannot source would violate
the product's no-fabrication posture, so this layer returns only what the ledger
proves.

Holdings are derived live from the ledger rather than read from the ``positions``
table: for a CSV/transaction source the ledger IS the position truth, and deriving
keeps the holding reconciled to the transaction history by construction.
"""

from __future__ import annotations

import logging
import uuid
from collections import defaultdict
from collections.abc import Collection, Sequence
from dataclasses import dataclass, field, replace
from datetime import date

from sqlalchemy import func, select
from sqlalchemy.engine import Row
from sqlalchemy.orm import Session

from api.db import models
from api.db.session import REQUEST_SCOPED
from api.services import compute_cache, labels
from api.services import fx as fx_service
from api.services import prices as price_service
from portfolio_analytics.domain import realized_lots_export as realized_lots_export_domain
from portfolio_analytics.domain.ledger import (
    PURCHASE_TYPES,
    Ledger,
    RealizedGain,
    Transaction,
    TxnType,
    apply_broker_lots,
    build_ledger,
)
from portfolio_analytics.domain.realized import YearlyIncome, summarize_income_by_year
from portfolio_analytics.ingestion.base import SNAPSHOT_SOURCES
from portfolio_analytics.prices import ClosePoint
from portfolio_analytics.prices.source import InputSource

logger = logging.getLogger(__name__)


@dataclass
class Holding:
    ticker: str
    quantity: float
    avg_cost: float       # native per-share cost
    cost_basis: float     # native total cost basis (price-free; always known)
    currency: str = "USD"  # instrument's native currency (ISO-4217)
    # Broker-reported native price/value (snapshot sources) — the valuation fallback
    # when the price cache can't resolve a foreign listing. None for ledger-only holdings.
    broker_market_price: float | None = None
    # Broker-reported NATIVE TOTAL market value (the raw sum from the position snapshot,
    # before dividing by quantity). Used as an independent reference to detect ADR ratio
    # changes / stock splits that update the price in BOTH the EOD close AND the quote
    # feed without adjusting the position quantity — the ``_apply_valuation`` cross-check
    # compares ``market_value_local`` (= last_price × quantity) against this raw total
    # and prefers the broker's figure if the ratio is outside [0.5, 2.0].
    # None for ledger-only holdings (no broker snapshot to begin with).
    broker_market_value: float | None = None
    # The broker's own "as of" date for this position (IBKR Flex statement report_date /
    # SnapTrade account last_holdings_sync) — i.e. how current the SHARE COUNT is, as
    # distinct from ``last_price_date`` (how current the PRICE is). None for ledger-only
    # (CSV/OFX) holdings, which have no snapshot to go stale — the ledger is always live.
    broker_as_of: date | None = None
    # True when a snapshot-sourced holding's ``broker_as_of`` is stale relative to today
    # (the broker sync hasn't run recently, e.g. metron-ops#150) — always False for
    # ledger-only holdings. Stamped by security_perf.enrich_holdings (Holdings view only).
    positions_stale: bool = False
    # Valuation — populated by valued_holdings. ``_local`` fields are in the holding's
    # native currency; the bare fields are converted to the portfolio BASE currency.
    # A foreign holding with no cached FX rate keeps the base fields None (never
    # fabricates 1 HKD = 1 USD) while still showing its native ``_local`` values.
    fx_rate: float | None = None              # base per 1 unit of `currency` (1.0 for USD)
    last_price: float | None = None           # native last price
    last_price_date: date | None = None
    # True when last_price came from the live EOD close feed (cached close), False when it
    # fell back to a broker statement snapshot. Drives the close-feed staleness check —
    # a broker snapshot is legitimately old and must NOT read as a stalled live feed.
    last_price_from_close: bool = False
    market_value_local: float | None = None   # native market value
    cost_basis_base: float | None = None       # cost_basis converted to base
    market_value: float | None = None          # base market value
    unrealized_gain: float | None = None        # base unrealized P&L
    unrealized_pct: float | None = None         # currency-invariant ratio
    # Asset class for grouping (cash / bond / equity / etf / fund / option / other),
    # from the Security master's asset_class with a CUSIP/name fallback (metron-ops#47).
    security_type: str = "other"
    # Account attribution — populated ONLY on the per-account ("uncombined") holdings path
    # (valued_holdings_by_account_flat, metron-ops#114), where one row is one (account,
    # ticker). None on the default consolidated path (one row per ticker across accounts).
    account_id: uuid.UUID | None = None
    account_label: str | None = None  # nickname / name / external_id, resolved once
    # Holding period (Brian 2026-11-04): the oldest open lot's buy date, the share-weighted
    # average days held, and the share of the position those lots cover (None = no lots).
    first_acquired: date | None = None
    avg_days_held: float | None = None
    held_coverage: float | None = None
    # User-set display label/alias (so a numeric-CUSIP bond is legible). None when unset.
    user_label: str | None = None
    # Per-security period returns — populated only by the Holdings endpoint via
    # security_perf.enrich_holdings (None elsewhere). Day legs need the intraday feed;
    # YTD/LTM come from cached daily closes (metron-ops#87).
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None
    # Position-level day value change in BASE currency ($): market_value × day_pct/(1+day_pct)
    # — the price-move component only, at today's qty/FX. Live-quote-derived like day_pct.
    day_change: float | None = None
    ytd_pct: float | None = None
    ltm_pct: float | None = None
    # True when the close-fed last_price is ≥1 full trading session behind the latest
    # session that should have printed — i.e. the upstream EOD feed has stalled. Stamped
    # by security_perf.enrich_holdings (Holdings view only); the UI surfaces it loudly so
    # a frozen feed never masquerades as a current price.
    last_price_stale: bool = False
    # True when last_price is a same-day ESTIMATE synthesized from a tracking-proxy ETF's
    # return rather than a real quote — the late-striking mutual-fund NAV mechanism B
    # (metron-ops#112: the fund hasn't struck its own NAV yet today, so its move is
    # estimated from fund_proxy.proxy_for(ticker) and reconciled to the true struck NAV by
    # mechanism A next morning). Stamped by the Holdings endpoint from
    # ``intraday.IntradayMeta.estimated_tickers``. Not a problem flag like
    # ``last_price_stale`` — an expected, clearly-labeled same-day estimate.
    is_estimated: bool = False
    # Reference classification — populated only by the Holdings endpoint via
    # security_perf.enrich_holdings (None elsewhere). GICS sector + country of domicile,
    # cached on the global Security row, sourced from the data spine (metron-ops#…).
    # Country drives the US-vs-international split; both stay None when unclassified
    # (a coverage gap, never a guessed value).
    sector: str | None = None
    country: str | None = None
    # Per-holding valuation / fundamentals / technicals metrics for the Holdings table
    # (Holdings metrics). Populated ONLY by the Holdings endpoint on a feed-entitled build
    # (yfinance-derived data spine → licensed); None off-feed or on a coverage gap, never
    # fabricated. Sourced from the fundamentals + technicals spine artifacts.
    # Valuation:
    market_cap: float | None = None
    pe: float | None = None          # trailing P/E
    fwd_pe: float | None = None
    eps: float | None = None         # $ trailing EPS — raw input behind pe (metron-ops#163)
    fwd_eps: float | None = None     # $ forward EPS — raw input behind fwd_pe (metron-ops#163)
    pb: float | None = None          # price / book
    book_value_per_share: float | None = None  # $ — raw input behind pb (metron-ops#178)
    ps: float | None = None          # price / sales (TTM)
    revenue_per_share: float | None = None  # $ — raw input behind ps (metron-ops#178)
    ev_ebitda: float | None = None
    ebitda: float | None = None      # $ raw EBITDA — input behind ev_ebitda (metron-ops#163)
    enterprise_value: float | None = None  # $ — the other input behind ev_ebitda (metron-ops#178)
    peg: float | None = None
    div_yield: float | None = None   # fraction
    # Fundamentals:
    rev_growth: float | None = None       # fraction
    earnings_growth: float | None = None  # fraction
    gross_margin: float | None = None     # fraction
    op_margin: float | None = None        # fraction
    roe: float | None = None              # fraction
    roa: float | None = None              # fraction
    beta: float | None = None
    # Balance sheet (absolute $ + leverage/liquidity):
    cash: float | None = None             # total cash ($)
    debt: float | None = None             # total debt ($)
    net_debt: float | None = None         # debt − cash ($); derived
    debt_to_equity: float | None = None   # yfinance raw (a percentage, e.g. 47.2)
    net_debt_to_ebitda: float | None = None  # (debt − cash) / EBITDA; derived leverage
    current_ratio: float | None = None
    quick_ratio: float | None = None
    fcf: float | None = None              # free cash flow ($)
    # Technicals:
    rsi_14: float | None = None
    macd_hist: float | None = None
    pct_to_ma_50: float | None = None     # fraction
    pct_to_ma_200: float | None = None    # fraction
    pct_in_52w_range: float | None = None  # 0-1
    mom_20d: float | None = None          # fraction
    # Technical rating (metron-ops#294) — signed [-1, +1] composite MA + oscillator vote.
    # Populated ONLY by the Holdings endpoint on a feed-entitled build (yfinance-derived
    # data spine → licensed); None off-feed or on a coverage gap, never fabricated.
    # ``basis`` is "intraday" (fresh ~15-min-delayed snapshot) or "eod" (fallback); ``as_of``
    # is that basis's own freshness anchor (ISO8601 UTC datetime / ISO date).
    tech_rating_score: float | None = None
    tech_rating_label: str | None = None      # "Strong Sell" … "Strong Buy"
    tech_rating_basis: str | None = None      # "intraday" | "eod"
    tech_rating_as_of: str | None = None
    tech_rating_ma_score: float | None = None
    tech_rating_osc_score: float | None = None
    tech_rating_n_buy: int | None = None
    tech_rating_n_neutral: int | None = None
    tech_rating_n_sell: int | None = None
    tech_rating_n_votes: int | None = None
    # Consensus research + news sentiment (metron-ops#105, Phase 1). Populated ONLY by the
    # Holdings endpoint on a feed-entitled build (free sources, but licensing-uniform with
    # the rest of the spine → feed-gated); None off-feed or on a coverage gap, never
    # fabricated. Sourced from the analyst + sentiment spine artifacts.
    consensus_rating: str | None = None       # strongBuy/buy/hold/sell/strongSell
    consensus_score: float | None = None      # signed [-1, +1] (strongBuy=+1 … strongSell=-1)
    price_target_mean: float | None = None    # mean analyst target (native price units)
    price_target_median: float | None = None
    price_target_upside: float | None = None  # mean_target / last_price − 1 (fraction); derived
    num_analysts: int | None = None
    news_sentiment: float | None = None       # trust-weighted LM composite ∈ [-1, +1]
    news_articles: int | None = None          # # articles behind the sentiment
    # SOTA 6-pillar attractiveness from NE factor profiles (factors/profiles/latest.json).
    attractiveness: float | None = None
    attractiveness_coverage: int | None = None
    attractiveness_quality: float | None = None
    attractiveness_value: float | None = None
    attractiveness_momentum: float | None = None
    attractiveness_growth: float | None = None
    attractiveness_stewardship: float | None = None
    attractiveness_defensiveness: float | None = None
    # Factor-profile publish date (P-28: R4 — the factor-pillar "Factor score" retires at v2
    # phase 4; the daily stamp is what tells a viewer whether it's still updating).
    attractiveness_as_of: date | None = None
    # metron-ops-I334: the two substrate states a blank score cell cannot express. ``stale``
    # mirrors ``attractiveness.Attractiveness.stale`` (factor profiles older than
    # factor_profiles.STALE_AFTER_DAYS — the score is kept but must render as stale);
    # ``retired`` is ``attractiveness.retired()`` stamped on every enriched row, so an empty
    # score once ``settings.retired_v1_surfaces`` is on reads "retired", distinct from an
    # honest per-ticker coverage gap (score None, retired False).
    attractiveness_stale: bool = False
    attractiveness_retired: bool = False
    # Reader name -> the stored producer object the metrics above were read from
    # (metron-ops-I373). Empty until ``metrics_enrichment.enrich_metrics`` runs.
    input_sources: dict[str, InputSource] = field(default_factory=dict)
    # Reader name -> why its content is stale / its universe collapsed (metron-ops-I373).
    stale_reasons: dict[str, str] = field(default_factory=dict)
    universe_reasons: dict[str, str] = field(default_factory=dict)


@dataclass
class RealizedLot:
    ticker: str
    open_date: date | None   # None when the original acquisition date is unknown
    close_date: date
    quantity: float
    proceeds: float       # native
    cost_basis: float | None     # native; None when the basis is unknown
    gain: float | None           # native; None when the basis is unknown
    long_term: bool | None       # None when the acquisition date is unknown
    currency: str = "USD"
    # Independent known-state flags (shares received in kind may lack either one). When
    # False the matching figures above are None — never a transfer-date / zero stand-in.
    basis_known: bool = True
    holding_start_known: bool = True
    fx_rate: float | None = None     # base per 1 unit of `currency` as of close_date (1.0 for USD)
    # Base-currency conversion at the close-date rate; None when that rate isn't cached
    # (no fabrication — the native gain is still shown).
    gain_base: float | None = None
    proceeds_base: float | None = None
    cost_basis_base: float | None = None


@dataclass
class TransactionRow:
    trade_date: date
    txn_type: str  # a ``TxnType.value`` — REINVESTMENT is distinct from BUY (metron-ops#335)
    ticker: str
    quantity: float
    price: float
    amount: float
    fees: float
    currency: str
    # Base-currency conversion at the trade-date rate; None when that rate isn't cached
    # (no fabrication — the native amount is still shown). Mirrors RealizedLot's
    # proceeds_base/cost_basis_base pattern.
    fx_rate: float | None = None
    amount_base: float | None = None


def _scope_key(account_id: uuid.UUID | None, account_ids: Collection[uuid.UUID] | None) -> str:
    """Stable cache-key fragment for an ``(account_id | account_ids | portfolio-wide)``
    scope — shared by every ``compute_cache``-wrapped function in this module so the
    same scope always hashes to the same fragment."""
    if account_id is not None:
        return f"one:{account_id}"
    if account_ids is not None:
        return "set:" + ",".join(sorted(str(a) for a in account_ids))
    return "*"


def _portfolio_rows(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> Sequence[Row[models.Transaction, str]]:
    """Fetch ``(Transaction, ticker)`` for one portfolio, tenant-scoped, oldest first.

    When ``account_id`` is given the result is narrowed to that single account (the
    per-account drill-down); the caller is responsible for verifying the account
    belongs to the portfolio. ``account_ids`` narrows to a SET of accounts (e.g. the
    taxable subset for the Tax lens) — an empty set yields no rows."""
    stmt = (
        select(models.Transaction, models.Security.symbol)
        .join(models.Account, models.Transaction.account_id == models.Account.id)
        .outerjoin(models.Security, models.Transaction.security_id == models.Security.id)
        .where(
            models.Transaction.tenant_id == tenant_id,
            models.Account.portfolio_id == portfolio_id,
        )
        .order_by(models.Transaction.trade_date, models.Transaction.created_at)
    )

    def _run(
        one_account: uuid.UUID | None, many_accounts: Collection[uuid.UUID] | None
    ) -> Sequence[Row[models.Transaction, str]]:
        scoped = stmt
        if one_account is not None:
            scoped = scoped.where(models.Transaction.account_id == one_account)
        if many_accounts is not None:
            scoped = scoped.where(models.Transaction.account_id.in_(many_accounts))
        return session.execute(scoped).all()

    # A request reads this ledger from holdings, income, cash and realized, often for a
    # subset of the same portfolio. Load the portfolio once and filter in memory so those
    # sections share one round trip; the row set matches the filtered SQL (same order).
    if not session.info.get(REQUEST_SCOPED):
        return _run(account_id, account_ids)
    all_rows = compute_cache.request_memo(
        session, ("txn-rows", str(tenant_id), str(portfolio_id)), lambda: _run(None, None)
    )
    rows = all_rows
    if account_id is not None:
        rows = [r for r in rows if r[0].account_id == account_id]
    if account_ids is not None:
        wanted = set(account_ids)
        rows = [r for r in rows if r[0].account_id in wanted]
    return list(rows)


# Stored ``txn_type`` values that carry a quantity × price trade: every purchase type
# (BUY and a dividend REINVESTMENT, which is a buy — metron-ops#335) plus SELL.
_TRADE_TYPE_VALUES = frozenset({t.value for t in PURCHASE_TYPES} | {TxnType.SELL.value})


def _normalize_bond_quantity(txn_type: str, quantity: float, price: float, amount: float) -> float:
    r"""Normalize a fixed-income trade's quantity to the per-$100-par unit (metron-ops#74).

    SnapTrade records a bond/CD/treasury BUY/SELL (or REINVESTMENT) with ``quantity`` = FACE value (e.g.
    10000) but ``price`` = percent of par (e.g. 97.0147, per \$100), so ``quantity*price``
    overstates the cash ~100x — while the broker's POSITION section uses ``quantity`` =
    face/100 (e.g. 100). Replaying the raw transaction therefore inflates the ledger cost
    basis, realized gains, and the reconstructed NAV ~100x (the \$4.5M / −96% Performance
    bug). The ``amount`` field carries the true cash, so the par signature is
    ``quantity*price ≈ 100*amount``; when detected, divide quantity by 100 so
    ``quantity*price ≈ amount`` AND it matches the position unit. Equity trades
    (``quantity*price ≈ amount``) are far outside this band and pass through unchanged."""
    if txn_type in _TRADE_TYPE_VALUES and quantity > 0 and price > 0 and amount > 0:
        ratio = (quantity * price) / (100.0 * amount)
        if 0.8 <= ratio <= 1.25:
            return quantity / 100.0
    return quantity


def _to_engine_txn(row: models.Transaction, ticker: str | None) -> Transaction:
    """Map a stored transaction to an engine ``Transaction`` (floats, not Decimal)."""
    quantity = float(row.quantity)
    price = float(row.price)
    amount = float(row.amount)
    quantity = _normalize_bond_quantity(row.txn_type, quantity, price, amount)
    return Transaction(
        when=row.trade_date,
        type=TxnType(row.txn_type),
        ticker=(ticker or "").upper(),
        quantity=quantity,
        price=price,
        amount=amount,
        fees=float(row.fees),
        currency=row.currency,
    )


def engine_transactions(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[Transaction]:
    """The portfolio's transactions as engine ``Transaction`` objects, oldest first.

    Exposed for historical reconstruction: replaying ``build_ledger`` over the subset
    with ``when <= d`` gives the positions held as of date ``d``. ``account_ids``
    narrows to a set of accounts (e.g. the taxable subset)."""
    return [txn for _aid, txn in engine_transactions_by_account(session, tenant_id, portfolio_id, account_id, account_ids)]


def engine_transactions_by_account(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[tuple[uuid.UUID, Transaction]]:
    """Like ``engine_transactions`` but each transaction is paired with its account id —
    the grouping key ``build_portfolio_ledger`` needs for per-account FIFO lot relief."""
    return [
        (row.account_id, _to_engine_txn(row, ticker))
        for row, ticker in _portfolio_rows(session, tenant_id, portfolio_id, account_id, account_ids)
    ]


@dataclass(frozen=True)
class IncompleteHistory:
    """A per-(account, ticker) transaction group whose history could not be replayed —
    the broker's activity feed starts mid-position (a SELL exceeding reconstructable
    BUYs), so its lots/realized gains are absent from derived analytics."""

    account_id: uuid.UUID | None
    ticker: str
    error: str


def build_portfolio_ledger(
    txns: list[tuple[uuid.UUID | None, Transaction]],
    *,
    log: bool = True,
    broker_lots: dict[tuple[uuid.UUID | None, str], list[tuple[float, date, float]]] | None = None,
) -> tuple[Ledger, list[IncompleteHistory]]:
    """Replay transactions into one merged ``Ledger``, FIFO **per (account, ticker)**.

    Lot relief is per account — a SELL in one account never closes a lot bought in
    another (the IRS reality; mirrors ``reconstruct_tranches``). The strict domain
    ``build_ledger`` raises on a group whose history starts mid-position — a SELL
    exceeding the BUYs we can see, e.g. a broker activity feed that doesn't reach back
    to the opening BUY (live case 2026-06-12: E*TRADE via SnapTrade, ``SELL 27 SQ``
    with no prior BUY in the feed). Here that group ALONE is skipped — WARN-logged and
    returned in the flag list (the recording surfaces for this degradation) — instead
    of one ticker's history gap 500ing every portfolio view that builds a ledger.

    Cash-only transactions (deposits/dividends/interest/fees, no ticker) group per
    account under ticker ``""`` and can never raise.

    ``broker_lots`` maps ``(account_id, TICKER)`` to the broker's reported open lots
    ``(quantity, open_date, total_cost_basis)``. They fill in the basis / acquisition date
    of a lot received in kind that the transfer row did not carry (see
    ``ledger.apply_broker_lots``); lots already known are untouched.
    """
    groups: dict[tuple[uuid.UUID | None, str], list[Transaction]] = {}
    for account_id, txn in txns:
        groups.setdefault((account_id, txn.ticker), []).append(txn)

    merged = Ledger()
    incomplete: list[IncompleteHistory] = []
    for (account_id, ticker), group in groups.items():
        try:
            ledger = build_ledger(group)
        except ValueError as e:
            incomplete.append(IncompleteHistory(account_id=account_id, ticker=ticker, error=str(e)))
            if log:
                logger.warning(
                    "Incomplete history for %s (account %s) — excluded from derived analytics: %s",
                    ticker, account_id, e,
                )
            continue
        if broker_lots:
            for t, lots in ledger.open_lots.items():
                apply_broker_lots(lots, broker_lots.get((account_id, t), []))
        for t, lots in ledger.open_lots.items():
            merged.open_lots.setdefault(t, []).extend(lots)
        merged.realized.extend(ledger.realized)
        merged.cash += ledger.cash
    for lots in merged.open_lots.values():
        lots.sort(key=lambda lot: lot.open_date)
    merged.realized.sort(key=lambda r: r.close_date)
    return merged, incomplete


def load_ledger(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> tuple[Ledger, list[IncompleteHistory]]:
    """Build the FIFO ledger for a portfolio (or a single/subset of accounts) from its
    transactions. Returns ``(ledger, incomplete)`` — ``incomplete`` flags the
    per-(account, ticker) groups whose history could not be replayed (already
    WARN-logged); the ledger carries everything else."""
    txns = engine_transactions_by_account(session, tenant_id, portfolio_id, account_id, account_ids)
    broker_lots: dict[tuple[uuid.UUID | None, str], list[tuple[float, date, float]]] = {}
    if any(t.type is TxnType.TRANSFER_IN for _aid, t in txns):
        # Broker lot-level open positions can supply what a transfer row lacks.
        scope = _scoped_account_ids(session, portfolio_id, account_id, account_ids)
        for row in session.scalars(
            select(models.OpenLot).where(
                models.OpenLot.tenant_id == tenant_id, models.OpenLot.account_id.in_(list(scope))
            )
        ).all() if scope else []:
            broker_lots.setdefault((row.account_id, row.ticker.upper()), []).append(
                (float(row.quantity), row.open_date, float(row.cost_basis))
            )
    return build_portfolio_ledger(txns, broker_lots=broker_lots)


def _position_rows(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> Sequence[Row[float, float, float | None, date, str, str]]:
    """Fetch ``(quantity, avg_cost, market_value_local, as_of, ticker, currency)`` for
    broker-reported positions in a portfolio (snapshot-sourced accounts: Flex/SnapTrade),
    optionally one account or a SET of accounts. ``market_value_local`` is the broker's
    native value (the foreign-listing valuation fallback) and may be None. ``account_ids``
    narrows to a set (an empty set yields no rows). ``currency`` is this row's OWN
    ``Security.currency`` — the position's actual linked security, not a symbol-text
    side-lookup — because ``securities`` is a global table keyed ``(symbol, currency)``
    and the same broker symbol can legitimately have more than one currency variant
    across tenants (metron-ops#274: a stray duplicate ``1299``/USD row outvoted the
    real ``1299``/HKD row in ``_currency_by_symbol``'s "first by id" pick, so a live HKD
    position rendered as an unconverted, 7.8x-inflated USD figure)."""
    stmt = (
        select(
            models.Position.quantity,
            models.Position.avg_cost,
            models.Position.market_value_local,
            models.Position.as_of,
            models.Security.symbol,
            models.Security.currency,
        )
        .join(models.Account, models.Position.account_id == models.Account.id)
        .join(models.Security, models.Position.security_id == models.Security.id)
        .where(models.Position.tenant_id == tenant_id, models.Account.portfolio_id == portfolio_id)
    )
    if account_id is not None:
        stmt = stmt.where(models.Position.account_id == account_id)
    if account_ids is not None:
        stmt = stmt.where(models.Position.account_id.in_(account_ids))
    return session.execute(stmt).all()


def _currency_by_symbol(session: Session, symbols: list[str]) -> dict[str, str]:
    """Authoritative native currency per held symbol, from the global Security master
    (first row per symbol — stable, mirrors the price service). Symbols with no
    Security row default to USD."""
    if not symbols:
        return {}
    rows = session.execute(
        select(models.Security.symbol, models.Security.currency)
        .where(models.Security.symbol.in_(symbols))
        .order_by(models.Security.symbol, models.Security.id)
    ).all()
    out: dict[str, str] = {}
    for symbol, currency in rows:
        out.setdefault(symbol, currency or "USD")
    return out


def _tenant_currency_by_symbol(
    session: Session,
    tenant_id: uuid.UUID,
    symbols: Collection[str],
    *,
    account_ids: Collection[uuid.UUID] | None = None,
) -> dict[str, str]:
    """Native currency per symbol from the Security rows THIS tenant's own positions and
    transactions link to (``security_id``), optionally narrowed to ``account_ids``.

    The tenant-scoped counterpart of :func:`_currency_by_symbol`: ``securities`` is a
    global table keyed ``(symbol, currency)``, so a symbol-text lookup can land on another
    tenant's (or a stray) same-symbol row under another currency (metron-ops#274/#351).
    Resolving through the tenant's own links cannot. Position links win over transaction
    links (a live snapshot over history); a symbol the tenant has no link for is absent —
    the caller decides its fallback."""
    if not symbols:
        return {}
    out: dict[str, str] = {}
    for model in (models.Position, models.Transaction):
        stmt = (
            select(models.Security.symbol, models.Security.currency)
            .join(model, model.security_id == models.Security.id)
            .where(model.tenant_id == tenant_id, models.Security.symbol.in_(list(symbols)))
            .distinct()
            .order_by(models.Security.symbol, models.Security.currency)
        )
        if account_ids is not None:
            stmt = stmt.where(model.account_id.in_(list(account_ids)))
        for symbol, currency in session.execute(stmt).all():
            out.setdefault(symbol, currency or "USD")
    return out


def _ledger_currency_by_symbol(
    session: Session,
    tenant_id: uuid.UUID,
    symbols: Collection[str],
    *,
    account_ids: Collection[uuid.UUID] | None = None,
) -> dict[str, str]:
    """Native currency for symbols that came out of THIS tenant's own ledger.

    Resolves through the tenant's own Security links first
    (:func:`_tenant_currency_by_symbol`), so another tenant's same-symbol row under a
    different currency can't win (metron-ops#351). Only a symbol with no link at all
    falls back to the global lookup, which keeps today's behaviour for that case instead
    of dropping it."""
    symbols = list(dict.fromkeys(symbols))
    out = _tenant_currency_by_symbol(session, tenant_id, symbols, account_ids=account_ids)
    missing = [s for s in symbols if s not in out]
    if missing:
        out.update(_currency_by_symbol(session, missing))
    return out


_CUSIP_LEN = 9
# US Treasury issues share the "912" CUSIP issuer prefix (bills 912796/912797, notes/bonds
# 9128xx + 91282x, long bonds 912810). A strong, no-guess treasury signal off the bare CUSIP.
_TREASURY_CUSIP_PREFIX = "912"


def _has_token(text: str, token: str) -> bool:
    """Whole-token match (so 'cd' matches in 'brokered cd 4.5%' but not inside 'cad')."""
    return f" {token} " in f" {text} "


def _bond_family_subtype(asset_class: str, ticker: str, name: str | None) -> str:
    """Within the fixed-income family, distinguish ``treasury`` / ``cd`` / generic ``bond``
    (metron-ops#114). No-guess: only a confident signal (asset_class keyword, the Treasury
    CUSIP prefix, or a whole-token name match) promotes off the generic ``bond`` — anything
    ambiguous stays ``bond`` and the user can reclassify via the Type override."""
    ac = asset_class  # already lowercased
    nm = (name or "").lower()
    t = (ticker or "").strip()
    if (
        "treasur" in ac
        or "treasur" in nm
        or _has_token(nm, "t-bill")
        or _has_token(nm, "t-note")
        or _has_token(nm, "t-bond")
    ):
        return "treasury"
    if t.isdigit() and len(t) == _CUSIP_LEN and t.startswith(_TREASURY_CUSIP_PREFIX):
        return "treasury"
    if "certificate of deposit" in ac or "certificate of deposit" in nm or _has_token(ac, "cd") or _has_token(nm, "cd"):
        return "cd"
    return "bond"


def classify_security_type(asset_class: str | None, ticker: str, name: str | None) -> str:
    """Asset class for grouping holdings: one of ``cash`` / ``treasury`` / ``cd`` / ``bond``
    / ``equity`` / ``etf`` / ``fund`` / ``option`` / ``other`` (metron-ops#47, fixed-income
    split metron-ops#114).

    The Security master's ``asset_class`` (connector-supplied: EQUITY / ETF / FUND /
    OPTION / CASH / OTHER, lowercased) is authoritative. When it's absent, infer: a
    9-digit numeric symbol is a CUSIP — typically a bond/CD/treasury that surfaces as an
    unreadable number; otherwise fall back to name keywords, else equity (a normal
    alpha ticker). The fixed-income family is split into treasury / cd / generic bond by
    ``_bond_family_subtype`` (no-guess — ambiguous stays ``bond``)."""
    ac = (asset_class or "").strip().lower()
    if ac:
        if "cash" in ac:
            return "cash"
        if (
            "bond" in ac
            or "fixed" in ac
            or "treasur" in ac
            or "certificate of deposit" in ac
            or _has_token(ac, "cd")
        ):
            return _bond_family_subtype(ac, ticker, name)
        if ac == "etf":
            return "etf"
        if ac == "fund" or "mutual" in ac:
            return "fund"
        if ac == "option":
            return "option"
        if ac in ("equity", "stock"):
            return "equity"
        return "other"
    t = (ticker or "").strip()
    if t.isdigit() and len(t) == _CUSIP_LEN:
        return _bond_family_subtype(ac, ticker, name)  # 9-digit CUSIP → fixed-income family
    nm = (name or "").lower()
    if "money market" in nm or "cash" in nm:
        return "cash"
    if "bond" in nm or "treasury" in nm or _has_token(nm, "cd"):
        return _bond_family_subtype(ac, ticker, name)
    return "equity"


def _security_meta_by_symbol(
    session: Session, symbols: list[str], *, currency_by_symbol: dict[str, str] | None = None
) -> dict[str, tuple[str | None, str | None]]:
    """``{symbol: (asset_class, name)}`` from the Security master. Drives the holding
    security-type classification.

    ``securities`` is a GLOBAL, cross-tenant table keyed ``(symbol, currency)`` — pass
    ``currency_by_symbol`` (the caller's own resolved currency per ticker, e.g. from
    ``holdings()``) to match the EXACT row this tenant holds rather than an arbitrary
    "first row by id" pick across every tenant's securities sharing that symbol text
    (metron-I399). Without it, falls back to first-by-id."""
    if not symbols:
        return {}
    rows = session.execute(
        select(models.Security.symbol, models.Security.currency, models.Security.asset_class, models.Security.name)
        .where(models.Security.symbol.in_(symbols))
        .order_by(models.Security.symbol, models.Security.id)
    ).all()
    out: dict[str, tuple[str | None, str | None]] = {}
    currency_by_symbol = currency_by_symbol or {}
    for symbol, currency, asset_class, name in rows:
        wanted = currency_by_symbol.get(symbol)
        if wanted is not None:
            if currency == wanted:
                out[symbol] = (asset_class, name)
        else:
            out.setdefault(symbol, (asset_class, name))
    return out


def _scoped_account_ids(
    session: Session,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None,
    account_ids: Collection[uuid.UUID] | None,
) -> set[uuid.UUID]:
    """The account ids in scope — the portfolio's accounts, narrowed by ``account_id``
    (one) or ``account_ids`` (a set, possibly empty)."""
    scope_key = (
        str(portfolio_id),
        None if account_id is None else str(account_id),
        None if account_ids is None else tuple(sorted(str(a) for a in account_ids)),
    )

    def _load() -> set[uuid.UUID]:
        stmt = select(models.Account.id).where(models.Account.portfolio_id == portfolio_id)
        if account_id is not None:
            stmt = stmt.where(models.Account.id == account_id)
        if account_ids is not None:
            stmt = stmt.where(models.Account.id.in_(account_ids))
        return {row[0] for row in session.execute(stmt)}

    return compute_cache.request_memo(session, ("acct-scope", scope_key), _load)


def _snapshot_sourced_account_ids(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID
) -> set[uuid.UUID]:
    """Accounts whose CURRENT holdings come from the broker ``positions`` snapshot
    (Flex/SnapTrade). Their transactions — which SnapTrade/Flex ALSO populate, for
    realized-gain/dividend history — must NOT also feed the current-holdings ledger,
    or shares + cost basis double-count.

    Classified by **broker source**, not by having position rows: an account that sold
    everything has activities and ZERO position rows, and its empty snapshot is still
    authoritative (live case 2026-06-12: two emptied E*TRADE accounts leaked their
    partial activity history into the holdings ledger). The position-rows check is kept
    as a defensive union for any legacy snapshot data whose broker string predates
    ``SNAPSHOT_SOURCES``."""
    def _load() -> set[uuid.UUID]:
        by_broker = (
            select(models.Account.id)
            .where(
                models.Account.tenant_id == tenant_id,
                models.Account.portfolio_id == portfolio_id,
                models.Account.broker.in_(SNAPSHOT_SOURCES),
            )
        )
        by_positions = (
            select(models.Position.account_id)
            .join(models.Account, models.Position.account_id == models.Account.id)
            .where(models.Position.tenant_id == tenant_id, models.Account.portfolio_id == portfolio_id)
            .distinct()
        )
        return {row[0] for row in session.execute(by_broker)} | {
            row[0] for row in session.execute(by_positions)
        }

    return compute_cache.request_memo(
        session, ("snapshot-accts", str(tenant_id), str(portfolio_id)), _load
    )


def _ledger_cash_by_account(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_ids: Collection[uuid.UUID],
) -> dict[uuid.UUID, float]:
    """Per-account net cash accrual from the transaction ledger — CSV/OFX/manual
    accounts, which report no connector cash balance (``CanonicalAccount.cash_usd``
    stays its 0.0 default for those sources). Deposits/dividends/interest less
    withdrawals/fees/net-buys, exactly the same ``ledger.cash`` arithmetic
    ``build_ledger`` already applies (see ``portfolio_analytics.domain.ledger._apply``).

    Grouped by ``(account_id, ticker)`` and replayed independently per group, same as
    ``_replay_ledger`` — a SELL exceeding reconstructable BUYs for one ticker (an
    incomplete broker activity feed) is skipped (WARN-logged) rather than losing that
    account's ENTIRE cash figure. One query for every account in ``account_ids``."""
    out: dict[uuid.UUID, float] = dict.fromkeys(account_ids, 0.0)
    if not account_ids:
        return out
    groups: dict[tuple[uuid.UUID, str], list[Transaction]] = {}
    for account_id, txn in engine_transactions_by_account(
        session, tenant_id, portfolio_id, account_ids=account_ids
    ):
        groups.setdefault((account_id, txn.ticker), []).append(txn)
    for (account_id, ticker), group in groups.items():
        try:
            ledger = build_ledger(group)
        except ValueError as e:
            logger.warning(
                "Incomplete history for %s (account %s) — excluded from that account's "
                "cash total: %s",
                ticker, account_id, e,
            )
            continue
        out[account_id] = out.get(account_id, 0.0) + ledger.cash
    return out


def _cash_by_account(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_ids: Collection[uuid.UUID] | None = None,
) -> dict[uuid.UUID, float | None]:
    """Per-account cash/sweep balance (base currency), from whichever source has it —
    never both, mirroring the ledger-XOR-broker-snapshot split ``_holdings`` already
    enforces (so an account's cash can't double-count any more than its shares can):

      * snapshot-sourced (Flex/SnapTrade/reference) — the persisted, connector-reported
        ``Account.cash_balance_usd`` (metron-ops: this was computed by every connector
        and silently discarded before persistence — see ``models.Account.cash_balance_usd``
        docstring). None when the account hasn't synced since that column shipped.
      * ledger-sourced (CSV/OFX/manual) — accrued from the transaction ledger via
        ``_ledger_cash_by_account`` (always a known number; these sources have no
        connector balance to be missing).
    """
    scope_ids = _scoped_account_ids(session, portfolio_id, None, account_ids)
    if not scope_ids:
        return {}
    snapshot_ids = _snapshot_sourced_account_ids(session, tenant_id, portfolio_id) & scope_ids
    ledger_ids = scope_ids - snapshot_ids

    out: dict[uuid.UUID, float | None] = {}
    if snapshot_ids:
        rows = session.execute(
            select(models.Account.id, models.Account.cash_balance_usd).where(
                models.Account.id.in_(snapshot_ids)
            )
        ).all()
        for aid, cash in rows:
            out[aid] = float(cash) if cash is not None else None
    if ledger_ids:
        out.update(_ledger_cash_by_account(session, tenant_id, portfolio_id, ledger_ids))
    return out


CASH_SOURCE_CUSTODIAN = "custodian"
CASH_SOURCE_LEDGER = "ledger"


def cash_with_source_by_account(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_ids: Collection[uuid.UUID] | None = None,
) -> dict[uuid.UUID, tuple[float | None, str | None]]:
    """``_cash_by_account`` plus WHERE each figure came from (metron-ops#371): the
    account-basis engine refuses a period whose two ends read cash from different
    sources, so the source is recorded beside the value. ``custodian`` = the connector-
    reported balance of a snapshot-sourced account; ``ledger`` = accrued from the
    transaction ledger. An unobserved balance is ``(None, None)``, never ``(0.0, ...)``."""
    cash = _cash_by_account(session, tenant_id, portfolio_id, account_ids=account_ids)
    if not cash:
        return {}
    snapshot_ids = _snapshot_sourced_account_ids(session, tenant_id, portfolio_id)
    out: dict[uuid.UUID, tuple[float | None, str | None]] = {}
    for aid, value in cash.items():
        if value is None:
            out[aid] = (None, None)
        else:
            out[aid] = (value, CASH_SOURCE_CUSTODIAN if aid in snapshot_ids else CASH_SOURCE_LEDGER)
    return out


def holdings(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[Holding]:
    """Current open positions with share-weighted average cost + total (native) cost basis.
    See :func:`_holdings` for the full documentation of what this computes.

    Cached on the portfolio's content fingerprint (``compute_cache``): this ledger-replay
    read ran uncached on every ``/holdings`` call (and on every ``router.refresh()`` poll
    of any page that renders holdings), which was the dominant driver of Neon's "public
    network transfer" egress for a single-user deployment (metron-ops#198). Callers like
    ``valued_holdings*`` mutate the returned ``Holding`` rows in place (stamping valuation,
    security_type, account labels), so this returns a **fresh copy of each row** on every
    call — the cached entry itself is never touched by a caller's mutation."""
    scope = _scope_key(account_id, account_ids)
    fp = compute_cache.portfolio_fingerprint(session, tenant_id, portfolio_id)
    key = f"holdings|{tenant_id}|{portfolio_id}|{scope}|{fp}"
    cached_rows = compute_cache.cached(
        key, lambda: _holdings(session, tenant_id, portfolio_id, account_id, account_ids)
    )
    return [replace(h) for h in cached_rows]


def _holdings(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[Holding]:
    """Uncached core of :func:`holdings` — see that wrapper for caching.

    Unions the two ingestion models, aggregated by ticker: positions **derived from
    the transaction ledger** (CSV/OFX accounts) and positions **reported directly by
    the broker** (Flex/SnapTrade → the ``positions`` table). The two are NOT mutually
    exclusive on disk — SnapTrade/Flex populate BOTH ``transactions`` (activities, for
    realized-gain/dividend history) AND ``positions`` for the same account — so a naive
    union double-counts shares + cost basis (a phantom loss when the broker market value
    isn't doubled too, e.g. funds with no cached price bar). To keep one account = one
    current-holdings source, an account that has ANY position snapshot is treated as
    snapshot-sourced and its transactions are EXCLUDED from the ledger side here; only
    ledger-sourced accounts (CSV/OFX — no positions) contribute via the ledger. A ticker
    held in both a CSV account and a Flex account still correctly sums across accounts.
    With ``account_id`` (one) or ``account_ids`` (a set) the union is scoped — the SAME
    filter is applied to BOTH sources so the two never desync.

    All monetary values here are in the instrument's NATIVE currency — FX conversion to
    the portfolio base happens in ``valued_holdings``."""
    ledger_ids = _scoped_account_ids(session, portfolio_id, account_id, account_ids) - (
        _snapshot_sourced_account_ids(session, tenant_id, portfolio_id)
    )
    ledger, _incomplete = load_ledger(session, tenant_id, portfolio_id, account_ids=ledger_ids)
    position_rows = _position_rows(session, tenant_id, portfolio_id, account_id, account_ids)
    return _assemble_holdings(
        ledger,
        position_rows,
        # Ledger-only tickers (CSV/OFX, no Position row) have no held currency — resolve
        # those through the Security rows their own transactions link to, never by symbol
        # text against the global table (metron-ops#351).
        lambda tickers: _tenant_currency_by_symbol(session, tenant_id, tickers, account_ids=ledger_ids),
    )


def _assemble_holdings(ledger, position_rows, currency_of_ledger_only) -> list[Holding]:  # noqa: ANN001
    """Fold one scope's replayed ledger + broker position rows into native ``Holding`` rows.

    Pure apart from ``currency_of_ledger_only(tickers)``, the currency lookup for tickers
    no broker position carries a currency for. Shared by :func:`_holdings` (one scope, one
    lookup) and :func:`_holdings_by_account` (every account, lookups already read)."""
    # ticker → [total_shares, total_cost_basis, broker_market_value_local | None]
    agg: dict[str, list[float]] = {}
    broker_mv: dict[str, float] = {}
    broker_as_of: dict[str, date] = {}
    # Currency observed on the ACTUAL held Security row for a ticker (broker-position
    # side only — see _position_rows). Takes priority over the global symbol-text
    # lookup below, which cannot distinguish which of possibly several (symbol,
    # currency) variants in the shared `securities` table this tenant's position
    # actually points at.
    held_ccy: dict[str, str] = {}

    for ticker in ledger.open_lots:
        shares, avg_cost = ledger.position(ticker)
        if shares > 0:
            agg.setdefault(ticker, [0.0, 0.0])
            agg[ticker][0] += shares
            agg[ticker][1] += shares * avg_cost

    for quantity, avg_cost, mv_local, as_of, ticker, currency in position_rows:
        qty = float(quantity)
        if qty <= 0:
            continue
        agg.setdefault(ticker, [0.0, 0.0])
        agg[ticker][0] += qty
        agg[ticker][1] += qty * float(avg_cost)
        if currency:
            held_ccy.setdefault(ticker, currency)
        # Track the OLDEST contributing account's as_of, independent of whether a market
        # value was reported — a ticker held across two accounts is only as fresh as its
        # stalest contributor, and an unpriced snapshot position (no mv_local) must not be
        # silently excluded from staleness detection (that's exactly the case a "positions
        # as of" freshness signal exists to catch, metron-ops#150).
        if as_of is not None and (ticker not in broker_as_of or as_of < broker_as_of[ticker]):
            broker_as_of[ticker] = as_of
        if mv_local is not None:
            broker_mv[ticker] = broker_mv.get(ticker, 0.0) + float(mv_local)

    ccy = currency_of_ledger_only([t for t in agg if t not in held_ccy])
    out: list[Holding] = []
    for t, (shares, basis) in sorted(agg.items()):
        # Per-share broker price from the summed native market value (qty-weighted).
        bm = broker_mv.get(t)
        out.append(
            Holding(
                ticker=t,
                quantity=shares,
                avg_cost=basis / shares if shares else 0.0,
                cost_basis=basis,
                currency=held_ccy.get(t) or ccy.get(t, "USD"),
                broker_market_price=(bm / shares) if (bm is not None and shares) else None,
                broker_market_value=bm,
                broker_as_of=broker_as_of.get(t),
            )
        )
    return out


def holdings_by_account(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID, account_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, list[Holding]]:
    """:func:`holdings` for EVERY account in ``account_ids`` at once — ``{account_id: rows}``,
    each list exactly what ``holdings(..., account_id=aid)`` returns for that account.

    ``valued_holdings_by_account`` used to call ``holdings`` once per account, and each call
    re-read the portfolio's snapshot-account set, its own account's ledger and positions,
    and a currency lookup — about eight statements an account, which is what made
    ``/accounts`` the largest cold cost on the Holdings page (metron#515). Here those reads
    happen once for the whole portfolio and the rows are split per account in memory. Same
    content-fingerprint cache and copy-on-read contract as :func:`holdings`."""
    ids = sorted(account_ids, key=str)
    fp = compute_cache.portfolio_fingerprint(session, tenant_id, portfolio_id)
    key = f"holdings_by_account|{tenant_id}|{portfolio_id}|{','.join(str(a) for a in ids)}|{fp}"
    cached_rows = compute_cache.cached(
        key, lambda: _holdings_by_account(session, tenant_id, portfolio_id, ids)
    )
    return {aid: [replace(h) for h in rows] for aid, rows in cached_rows.items()}


def _holdings_by_account(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID, account_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[Holding]]:
    """Uncached core of :func:`holdings_by_account` — see that wrapper."""
    if not account_ids:
        return {}
    in_scope = set(account_ids)
    ledger_ids = in_scope - _snapshot_sourced_account_ids(session, tenant_id, portfolio_id)

    txns_by_account: dict[uuid.UUID, list[tuple[uuid.UUID, Transaction]]] = {aid: [] for aid in ledger_ids}
    if ledger_ids:
        for aid, txn in engine_transactions_by_account(session, tenant_id, portfolio_id, account_ids=ledger_ids):
            txns_by_account[aid].append((aid, txn))
    ledgers = {aid: build_portfolio_ledger(txns)[0] for aid, txns in txns_by_account.items()}

    positions_by_account: dict[uuid.UUID, list] = {aid: [] for aid in account_ids}
    pos_stmt = (
        select(
            models.Position.account_id,
            models.Position.quantity,
            models.Position.avg_cost,
            models.Position.market_value_local,
            models.Position.as_of,
            models.Security.symbol,
            models.Security.currency,
        )
        .join(models.Account, models.Position.account_id == models.Account.id)
        .join(models.Security, models.Position.security_id == models.Security.id)
        .where(
            models.Position.tenant_id == tenant_id,
            models.Account.portfolio_id == portfolio_id,
            models.Position.account_id.in_(account_ids),
        )
    )
    for aid, *row in session.execute(pos_stmt).all():
        positions_by_account[aid].append(tuple(row))

    # Currency of tickers only a ledger account holds: one lookup over every ledger account,
    # answered per account in _tenant_currency_by_symbol's own precedence (position links
    # before transaction links, first by (symbol, currency)).
    ledger_tickers = {t for led in ledgers.values() for t in led.open_lots}
    ccy_by_account: dict[uuid.UUID, dict[str, str]] = defaultdict(dict)
    if ledger_tickers and ledger_ids:
        for model in (models.Position, models.Transaction):
            stmt = (
                select(model.account_id, models.Security.symbol, models.Security.currency)
                .join(model, model.security_id == models.Security.id)
                .where(
                    model.tenant_id == tenant_id,
                    models.Security.symbol.in_(sorted(ledger_tickers)),
                    model.account_id.in_(list(ledger_ids)),
                )
                .distinct()
                .order_by(models.Security.symbol, models.Security.currency)
            )
            for aid, symbol, currency in session.execute(stmt).all():
                ccy_by_account[aid].setdefault(symbol, currency or "USD")

    out: dict[uuid.UUID, list[Holding]] = {}
    for aid in account_ids:
        own = ccy_by_account.get(aid, {}) if aid in ledger_ids else {}
        out[aid] = _assemble_holdings(
            ledgers.get(aid, Ledger()),
            positions_by_account[aid],
            lambda tickers, own=own: {t: own[t] for t in tickers if t in own},
        )
    return out


# Cross-source scale-coherence bounds shared with the intraday overlay (``intraday.py``):
# a ratio outside [0.5, 2.0] is treated as an ADR-ratio/stock-split scale class, not a real
# single-session move. Used here to compare the computed market_value_local against the
# broker's raw total market value (see _apply_valuation docstring).
_VALUATION_CROSS_CHECK_BOUNDS = (0.5, 2.0)


def _apply_valuation(h: Holding, prices: dict, fx_rates: dict[str, float | None]) -> None:
    """Fold a cached price + FX rate into one native ``Holding``, in place.

    The single valuation rule shared by ``valued_holdings`` and
    ``valued_holdings_by_account`` so per-portfolio and per-account views value
    identically. Native price = cached close, else broker-native fallback; base fields
    stay None when no FX rate is cached (never fabricates 1 unit foreign = 1 USD).

    Cross-source scale coherence (2026-07-09, complement to the intraday-layer guard in
    ``intraday._overlay``): the intraday guard catches a wrong-scale quote vs a good EOD
    close, but an ADR-ratio change updates BOTH the EOD close AND the live quote to the
    new scale proportionally, so the intraday guard sees ratio ~1.0 and lets it through.
    Here, the computed ``market_value_local`` (= last_price × quantity) is additionally
    checked against the broker's raw ``market_value_local`` from the position snapshot
    (``Holding.broker_market_value``). If the ratio is outside ``_VALUATION_CROSS_CHECK_BOUNDS``
    [0.5, 2.0], the broker's figure is treated as authoritative — the holding is re-priced
    from the broker's total value, and the price feed is logged as suspect for that symbol.
    This guard works when the broker has already adjusted the position quantity for the
    ratio change but the EOD/quote feeds haven't (or vice versa); it does NOT help when
    neither the broker nor the feeds has adjusted yet — that case requires a fresh broker
    sync (timer-based Flex sync)."""
    h.fx_rate = fx_rates.get(h.currency)
    # Cost basis → base (needs only the FX rate, not a price).
    if h.fx_rate is not None:
        h.cost_basis_base = h.cost_basis * h.fx_rate
    # Native price: cached close first, broker-native fallback.
    point = prices.get(h.ticker)
    if point is not None:
        h.last_price = point.close
        h.last_price_date = point.bar_date
        h.last_price_from_close = True
    elif h.broker_market_price is not None:
        h.last_price = h.broker_market_price
        h.last_price_date = h.broker_as_of
    if h.last_price is None:
        return
    h.market_value_local = h.last_price * h.quantity
    # Cross-source scale coherence cross-check: if the broker reports a raw total
    # market_value_local that differs from the computed value by more than the coherence
    # threshold, the broker's figure is authoritative — the price feed likely reflects an
    # ADR ratio change / stock split that the position quantity hasn't caught up with yet.
    if (
        h.broker_market_value is not None
        and h.market_value_local > 0
        and h.quantity > 0
    ):
        ratio = h.market_value_local / h.broker_market_value
        if not (_VALUATION_CROSS_CHECK_BOUNDS[0] <= ratio <= _VALUATION_CROSS_CHECK_BOUNDS[1]):
            logger.warning(
                "ADR scale coherence for %s: computed market_value_local=%.2f vs "
                "broker_market_value=%.2f (ratio=%.3f) — preferring broker total, "
                "price feed suspect for this symbol",
                h.ticker, h.market_value_local, h.broker_market_value, ratio,
            )
            # Re-price from the broker's total market value.
            h.last_price = h.broker_market_value / h.quantity
            h.last_price_date = h.broker_as_of
            h.last_price_from_close = False
            h.market_value_local = h.broker_market_value
    # Currency-invariant return ratio (native over native).
    h.unrealized_pct = ((h.market_value_local - h.cost_basis) / h.cost_basis) if h.cost_basis else None
    if h.fx_rate is not None:
        h.market_value = h.market_value_local * h.fx_rate
        if h.cost_basis_base is not None:
            h.unrealized_gain = h.market_value - h.cost_basis_base


def valued_holdings(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
    *,
    prices: dict[str, ClosePoint] | None = None,
) -> list[Holding]:
    """Holdings enriched with market value, converted to the portfolio base currency.

    Each holding's NATIVE price comes from the latest cached close, falling back to the
    broker-reported native price (so a foreign listing yfinance can't resolve still
    values). The native price/value populate the ``_local`` fields; the FX rate
    (``base`` per 1 unit of the holding's currency) folds them into the base-currency
    ``market_value`` / ``cost_basis_base`` / ``unrealized_gain``.

    ``prices`` overrides the price source (``{ticker: ClosePoint}``): the LIVE intraday
    valuation passes intraday last-prices merged over EOD closes so NAV recomputes from
    fresh balances (metron-ops#79). Default ``None`` reads the latest cached EOD close —
    the persisted NAV-history snapshot path always uses this, never intraday.

    Never fabricates: an unpriced holding keeps its valuation None (shown at cost), and a
    foreign holding with **no cached FX rate** keeps its BASE fields None (the native
    ``_local`` values are still shown) rather than mis-counting 1 unit foreign as 1 USD.
    Composes with account_id / account_ids, so per-account views value cleanly too."""
    held = holdings(session, tenant_id, portfolio_id, account_id, account_ids)
    if not held:
        return held
    base = _base_currency(session, portfolio_id)
    ccy_by_ticker = {h.ticker: h.currency for h in held}
    if prices is None:
        prices = price_service.latest_close_by_symbol(session, [h.ticker for h in held], currency_by_symbol=ccy_by_ticker)
    fx_rates = fx_service.rates_to_base(session, [h.currency for h in held], base=base)
    meta = _security_meta_by_symbol(session, [h.ticker for h in held], currency_by_symbol=ccy_by_ticker)
    user_labels = labels.labels_by_symbol(session, tenant_id, [h.ticker for h in held])
    for h in held:
        _apply_valuation(h, prices, fx_rates)
        asset_class, name = meta.get(h.ticker, (None, None))
        h.security_type = classify_security_type(asset_class, h.ticker, name)
        h.user_label = user_labels.get(h.ticker)
    return held


def valued_holdings_by_account(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID
) -> dict[uuid.UUID, list[Holding]]:
    """Per-account valued holdings for EVERY account in the portfolio, in one shot.

    Powers the Accounts panel's per-account cost basis / market value / unrealized. Each
    account's holdings come from the existing per-account ``holdings`` union (ledger XOR
    broker-snapshot, FIFO replayed per account so cost basis is correct), but the price +
    FX lookups run **once** over the union of all tickers/currencies — no N round-trips.
    Returns ``{account_id: [Holding, …]}`` (empty list for an account with no open
    positions)."""
    acct_ids = list(
        session.scalars(
            select(models.Account.id).where(
                models.Account.tenant_id == tenant_id, models.Account.portfolio_id == portfolio_id
            )
        ).all()
    )
    per_account = holdings_by_account(session, tenant_id, portfolio_id, acct_ids)
    all_held = [h for hs in per_account.values() for h in hs]
    if not all_held:
        return per_account
    base = _base_currency(session, portfolio_id)
    ccy_by_ticker = {h.ticker: h.currency for h in all_held}
    prices = price_service.latest_close_by_symbol(session, [h.ticker for h in all_held], currency_by_symbol=ccy_by_ticker)
    fx_rates = fx_service.rates_to_base(session, [h.currency for h in all_held], base=base)
    # Classify asset class per holding (one meta lookup over the union) so per-account
    # callers can detect FUND legs — the late-fund-NAV provisional/reconcile path needs
    # `security_type` at account grain, matching what `valued_holdings` already stamps.
    meta = _security_meta_by_symbol(session, [h.ticker for h in all_held], currency_by_symbol=ccy_by_ticker)
    for hs in per_account.values():
        for h in hs:
            _apply_valuation(h, prices, fx_rates)
            asset_class, name = meta.get(h.ticker, (None, None))
            h.security_type = classify_security_type(asset_class, h.ticker, name)
    return per_account


def valued_holdings_by_account_flat(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_ids: Collection[uuid.UUID] | None = None,
    *,
    prices: dict[str, ClosePoint] | None = None,
) -> list[Holding]:
    """Per-account valued holdings as a FLAT list — one row per (account, ticker), each
    tagged with ``account_id`` + ``account_label`` (metron-ops#114).

    The "uncombined" Holdings view: a security held in N accounts shows as N rows. Scoped
    to ``account_ids`` (None = every account in the portfolio). Prices + FX resolve ONCE
    over the union of tickers/currencies (no N round-trips), exactly like
    ``valued_holdings_by_account``; ``prices`` overrides the source (the intraday overlay).
    Native + base fields populate identically to the consolidated ``valued_holdings`` path,
    so the two views value the same security identically."""
    acct_rows = session.execute(
        select(
            models.Account.id, models.Account.nickname, models.Account.name, models.Account.external_id
        ).where(
            models.Account.tenant_id == tenant_id,
            models.Account.portfolio_id == portfolio_id,
        )
    ).all()
    scope = set(account_ids) if account_ids is not None else None
    label_of: dict[uuid.UUID, str] = {}
    aids: list[uuid.UUID] = []
    for aid, nickname, name, external_id in acct_rows:
        if scope is not None and aid not in scope:
            continue
        aids.append(aid)
        label_of[aid] = nickname or name or external_id or str(aid)

    flat: list[Holding] = []
    for aid in aids:
        for h in holdings(session, tenant_id, portfolio_id, account_id=aid):
            h.account_id = aid
            h.account_label = label_of[aid]
            flat.append(h)
    if not flat:
        return flat
    base = _base_currency(session, portfolio_id)
    ccy_by_ticker = {h.ticker: h.currency for h in flat}
    if prices is None:
        prices = price_service.latest_close_by_symbol(session, [h.ticker for h in flat], currency_by_symbol=ccy_by_ticker)
    fx_rates = fx_service.rates_to_base(session, [h.currency for h in flat], base=base)
    meta = _security_meta_by_symbol(session, [h.ticker for h in flat], currency_by_symbol=ccy_by_ticker)
    user_labels = labels.labels_by_symbol(session, tenant_id, [h.ticker for h in flat])
    for h in flat:
        _apply_valuation(h, prices, fx_rates)
        asset_class, name = meta.get(h.ticker, (None, None))
        h.security_type = classify_security_type(asset_class, h.ticker, name)
        h.user_label = user_labels.get(h.ticker)
    flat.sort(key=lambda h: (h.ticker, h.account_label or ""))
    return flat


def _base_currency(session: Session, portfolio_id: uuid.UUID) -> str:
    """The portfolio's base/reporting currency (defaults to USD)."""
    portfolio = session.get(models.Portfolio, portfolio_id)
    return (portfolio.base_currency if portfolio else "USD") or "USD"


def _stored_realized_lots(
    session: Session, tenant_id: uuid.UUID, account_ids: Collection[uuid.UUID]
) -> list[tuple[uuid.UUID, str, RealizedGain]]:
    """Broker-reported authoritative closed lots (e.g. IBKR ``fifoPnlRealized``) for the
    given accounts → ``(account_id, currency, RealizedGain)``. These exist for brokers
    with no replayable trade feed; their gains are correct regardless of import window
    (the broker FIFO-matched against full history) — metron-ops#81."""
    if not account_ids:
        return []
    rows = session.scalars(
        select(models.RealizedLot).where(
            models.RealizedLot.tenant_id == tenant_id,
            models.RealizedLot.account_id.in_(list(account_ids)),
        )
    ).all()
    return [
        (
            row.account_id,
            row.currency or "USD",
            RealizedGain(
                ticker=row.ticker,
                open_date=row.open_date,
                close_date=row.close_date,
                quantity=float(row.quantity),
                proceeds=float(row.proceeds),
                cost_basis=float(row.cost_basis),
            ),
        )
        for row in rows
    ]


def realized(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[RealizedLot]:
    """Closed lots with proceeds, basis, gain, and holding-period classification.

    Two disjoint sources, merged: the FIFO ledger replayed from transactions (activity-feed
    brokers), and broker-reported authoritative closed lots (e.g. IBKR ``fifoPnlRealized``,
    which carry the correct gain regardless of import window — metron-ops#81). An account
    with stored lots is excluded from the replay so a disposal is never counted twice.

    Native amounts are converted to the portfolio base currency at the FX rate **as of
    the close date** (the rate when the gain was realized). A lot whose currency has no
    cached as-of rate keeps its base fields None (native still shown). Scopes to one
    account (``account_id``) or a set (``account_ids``).

    Cached on the portfolio's content fingerprint (``compute_cache``, metron-ops#198) —
    the merged rows are read-only downstream, no defensive copy needed (contrast
    :func:`holdings`)."""
    scope = _scope_key(account_id, account_ids)
    fp = compute_cache.portfolio_fingerprint(session, tenant_id, portfolio_id)
    key = f"realized|{tenant_id}|{portfolio_id}|{scope}|{fp}"
    return compute_cache.cached(
        key, lambda: _realized(session, tenant_id, portfolio_id, account_id, account_ids)
    )


def _realized(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[RealizedLot]:
    """Uncached core of :func:`realized` — see that wrapper for caching."""
    base = _base_currency(session, portfolio_id)
    scope = _scoped_account_ids(session, portfolio_id, account_id, account_ids)
    stored = _stored_realized_lots(session, tenant_id, scope)
    authoritative = {aid for aid, _ccy, _rg in stored}
    replay_ids = scope - authoritative

    # (currency_override | None, RealizedGain): stored lots carry their own currency; a
    # replayed lot resolves currency from the security.
    merged: list[tuple[str | None, RealizedGain]] = [(ccy, rg) for _aid, ccy, rg in stored]
    if replay_ids:
        ledger, _incomplete = load_ledger(session, tenant_id, portfolio_id, account_ids=replay_ids)
        merged += [(None, r) for r in ledger.realized]

    ccy_by_ticker = _ledger_currency_by_symbol(
        session, tenant_id, [rg.ticker for ccy, rg in merged if ccy is None], account_ids=replay_ids
    )
    # Every close-date rate from one read, not a query per foreign lot.
    fx_history = fx_service.rate_history(
        session, {ccy or ccy_by_ticker.get(r.ticker, base) for ccy, r in merged}, base=base
    )
    out: list[RealizedLot] = []
    for ccy, r in sorted(merged, key=lambda x: x[1].close_date):
        currency = ccy or ccy_by_ticker.get(r.ticker, base)
        rate = fx_history.rate_as_of(currency, r.close_date)
        out.append(
            RealizedLot(
                ticker=r.ticker,
                open_date=r.open_date if r.holding_start_known else None,
                close_date=r.close_date,
                quantity=r.quantity,
                proceeds=r.proceeds,
                cost_basis=r.cost_basis if r.basis_known else None,
                gain=r.measured_gain,
                long_term=(r.term == "long") if r.holding_start_known else None,
                currency=currency,
                basis_known=r.basis_known,
                holding_start_known=r.holding_start_known,
                fx_rate=rate,
                gain_base=(r.gain * rate) if rate is not None and r.basis_known else None,
                proceeds_base=(r.proceeds * rate) if rate is not None else None,
                cost_basis_base=(r.cost_basis * rate) if rate is not None and r.basis_known else None,
            )
        )
    return out


def realized_lots_export(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    year: int,
) -> dict:
    """The contract payload of :func:`realized_lots_export_with_unknown` (lots with an
    unknown basis or acquisition date are not in it)."""
    return realized_lots_export_with_unknown(session, tenant_id, portfolio_id, year)[0]


def realized_lots_export_with_unknown(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    year: int,
) -> tuple[dict, list[realized_lots_export_domain.ExportLot]]:
    """The realized-lots export plus the lots it could NOT carry.

    The contract needs a numeric ``cost_basis`` and a ``term`` per row and has no way to
    say "unknown", so a closed lot whose basis or original acquisition date is unknown
    (shares received in kind) is left out of the payload and returned in the second
    element instead — never exported with a fabricated basis or term.

    The realized-lots export for ``year``, TAXABLE accounts only, conforming to the
    telos ``realized_lots`` contract v1.0.0 (metron-ops#127; consumer: telos#6
    ``engine.reconcile_lots``).

    A pure projection of the closed lots ``realized()`` already computes (proceeds, basis,
    short/long-term) into one Form 8949 row per lot — no lot tracking is redone here. Only
    lots closed in the calendar ``year`` are included; tax-advantaged accounts are excluded
    (a gain in an IRA/401(k)/Roth is never a taxable disposal). Reporting currency is the
    portfolio base currency — proceeds/basis use the close-date-converted ``*_base`` figures
    when the FX rate is cached, else the native amount (Metron never fabricates a rate).

    Box assignment lives in ``domain.realized_lots_export`` (crypto → G/J, else A/D, always
    the basis-reported box); the ``source`` is the account's connector (e.g. ``ibkr_flex``)."""
    from api.services import account_meta  # local import avoids a cycle (account_meta → models)

    taxable_ids = account_meta.taxable_account_ids(session, tenant_id, portfolio_id)
    accounts = {
        a.id: a
        for a in session.scalars(
            select(models.Account).where(models.Account.id.in_(taxable_ids))
        ).all()
    } if taxable_ids else {}

    export_lots: list[realized_lots_export_domain.ExportLot] = []
    all_symbols: list[str] = []
    ccy_by_ticker: dict[str, str] = {}
    # Per account so each lot keeps its source (the account connector); realized() already
    # merges stored + replayed lots and resolves the base-currency figures for that account.
    pending: list[tuple[str, RealizedLot]] = []
    for aid, account in accounts.items():
        source = account.broker or ""
        for lot in realized(session, tenant_id, portfolio_id, account_id=aid):
            if lot.close_date.year != year:
                continue
            pending.append((source, lot))
            all_symbols.append(lot.ticker)
            ccy_by_ticker.setdefault(lot.ticker, lot.currency)

    asset_class_by_symbol = {
        sym: ac
        for sym, (ac, _name) in _security_meta_by_symbol(
            session, all_symbols, currency_by_symbol=ccy_by_ticker
        ).items()
    }
    for source, lot in pending:
        proceeds = lot.proceeds_base if lot.proceeds_base is not None else lot.proceeds
        cost_basis = lot.cost_basis_base if lot.cost_basis_base is not None else lot.cost_basis
        export_lots.append(
            realized_lots_export_domain.ExportLot(
                description=lot.ticker,
                date_acquired=lot.open_date,
                date_sold=lot.close_date,
                proceeds=proceeds,
                cost_basis=cost_basis if cost_basis is not None else 0.0,  # unused when unknown
                long_term=lot.long_term,
                source=source,
                asset_class=asset_class_by_symbol.get(lot.ticker),
                basis_known=lot.basis_known,
                holding_start_known=lot.holding_start_known,
            )
        )

    export_lots.sort(key=lambda lot: (lot.date_sold, lot.description))
    return (
        realized_lots_export_domain.build_export(export_lots),
        realized_lots_export_domain.unmeasurable(export_lots),
    )


def transactions(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[TransactionRow]:
    """The portfolio's stored transactions, oldest first (optionally one account or a set).

    ``amount`` is converted to the portfolio base currency at the FX rate **as of the
    trade date** — the same as-of-date convention ``realized()`` uses for proceeds/basis.
    A currency with no cached as-of rate keeps ``amount_base`` None (native still shown).

    Cached on the portfolio's content fingerprint (``compute_cache``, metron-ops#198) —
    the rows are read-only downstream, no defensive copy needed (contrast :func:`holdings`)."""
    scope = _scope_key(account_id, account_ids)
    fp = compute_cache.portfolio_fingerprint(session, tenant_id, portfolio_id)
    key = f"transactions|{tenant_id}|{portfolio_id}|{scope}|{fp}"
    return compute_cache.cached(
        key, lambda: _transactions(session, tenant_id, portfolio_id, account_id, account_ids)
    )


def _transactions(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_id: uuid.UUID | None = None,
    account_ids: Collection[uuid.UUID] | None = None,
) -> list[TransactionRow]:
    """Uncached core of :func:`transactions` — see that wrapper for caching."""
    base = _base_currency(session, portfolio_id)
    rows = list(_portfolio_rows(session, tenant_id, portfolio_id, account_id, account_ids))
    # Every trade-date rate from one read, not a query per foreign transaction.
    fx_history = fx_service.rate_history(session, {row.currency for row, _ticker in rows}, base=base)
    out: list[TransactionRow] = []
    for row, ticker in rows:
        rate = fx_history.rate_as_of(row.currency, row.trade_date)
        amount = float(row.amount)
        out.append(
            TransactionRow(
                trade_date=row.trade_date,
                txn_type=row.txn_type,
                ticker=ticker or "",
                quantity=float(row.quantity),
                price=float(row.price),
                amount=amount,
                fees=float(row.fees),
                currency=row.currency,
                fx_rate=rate,
                amount_base=(amount * rate) if rate is not None else None,
            )
        )
    return out


@dataclass
class AccountInfo:
    account_id: uuid.UUID
    broker: str
    external_id: str
    name: str
    currency: str
    nickname: str | None = None
    institution: str | None = None
    account_type: str | None = None
    tax_treatment: str | None = None
    taxable: bool = True
    # Effective tax class (account_meta.tax_class) — groups an untagged account by what it is.
    tax_class: str | None = None
    # Per-account valuation (base currency), from valued_holdings_by_account. cost_basis
    # is price-free (always known when convertible); market_value / unrealized_gain are
    # None until priced. n_unconverted flags holdings excluded for want of a cached FX rate.
    cost_basis_base: float | None = None
    market_value: float | None = None
    unrealized_gain: float | None = None
    n_unconverted: int = 0
    # Cash/sweep balance (base currency) — deliberately SEPARATE from ``market_value``
    # (which stays "sum of priced holdings" so ``unrealized_gain = market_value −
    # cost_basis_base`` keeps holding). None = unknown (a snapshot-sourced account that
    # hasn't synced since ``cash_balance_usd`` shipped); 0.0 = known zero. Callers that
    # want the brokerage-statement total add ``market_value + cash`` themselves (treating
    # a None side as 0) — see ``_cash_by_account``.
    cash: float | None = None
    # Per-account period returns (metron-ops#87) — enriched by the accounts endpoint via
    # performance.account_period_returns. Day legs need the intraday feed; YTD/LTM derive
    # from the per-account reconstructed NAV series. None until enriched / when unavailable.
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None
    # Half-width of the ~95% range for day_pct given the quote delay (performance.delay_band).
    day_band_pct: float | None = None
    ytd_pct: float | None = None
    ltm_pct: float | None = None


@dataclass
class AccountMeta:
    """Cacheable selector metadata for one account — no valuation fields, so the
    frontend can short-TTL cache this response without any stale-NAV risk
    (metron-ops#91 Part 2). `AccountInfo`/`accounts()` remains the no-store source
    for market_value/day_pct and everything else that reflects live market state."""

    account_id: uuid.UUID
    broker: str
    external_id: str
    name: str
    currency: str
    nickname: str | None = None
    institution: str | None = None
    account_type: str | None = None
    tax_treatment: str | None = None
    taxable: bool = True
    tax_class: str | None = None


def accounts_meta(session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID) -> list[AccountMeta]:
    """The portfolio's connected accounts' selector metadata only — a bare read of the
    `accounts` table (+ derived taxable status), with NO `valued_holdings_by_account`
    join. That join is what makes `accounts()` a live, no-store read; omitting it here
    is what makes this response safe to cache (metron-ops#91 Part 2)."""
    from api.services import account_meta  # local import avoids a cycle (account_meta → models)

    rows = session.scalars(
        select(models.Account)
        .where(models.Account.tenant_id == tenant_id, models.Account.portfolio_id == portfolio_id)
        .order_by(models.Account.broker, models.Account.external_id)
    ).all()
    return [
        AccountMeta(
            account_id=a.id,
            broker=a.broker,
            external_id=a.external_id,
            name=a.name or "",
            currency=a.currency,
            nickname=a.nickname,
            institution=a.institution,
            account_type=a.account_type,
            tax_treatment=a.tax_treatment,
            taxable=account_meta.is_taxable(a),
            tax_class=account_meta.tax_class(a),
        )
        for a in rows
    ]


@dataclass
class PortfolioSummary:
    base_currency: str
    n_accounts: int
    n_holdings: int
    total_cost_basis: float
    realized_st: float
    realized_lt: float
    dividends: float
    interest: float
    distributions: float = 0.0  # taxable withdrawals from tax-deferred accounts (ordinary income)
    # YTD realized gains for the Overview cards (base currency). Taxable (the tax-relevant
    # figure) keeps the ST/LT split; tax-advantaged is a single never-taxed total.
    realized_st_ytd: float = 0.0
    realized_lt_ytd: float = 0.0
    realized_ytd_taxadv: float = 0.0
    # Valuation — None when no holding has a cached price (price-free path); otherwise
    # the sum over priced holdings (an unpriced holding contributes only its cost basis).
    # All monetary fields are in ``base_currency``.
    market_value: float | None = None
    unrealized_gain: float | None = None
    # Holdings excluded from the base-currency totals because their FX rate isn't cached
    # yet (foreign listing, no ``{CCY}USD=X`` bar) — surfaced so the UI can flag a
    # partial total rather than silently undercount.
    n_unconverted: int = 0
    # Portfolio-level cash total (base currency) — see ``AccountInfo.cash`` for why this
    # is kept separate from ``market_value`` rather than folded in. Sum of only the
    # accounts with a KNOWN cash figure (never fabricates an unknown account's cash as
    # 0); None when no account in scope has one yet.
    cash: float | None = None
    # Closed lots whose gain or term is unknown (cost basis / acquisition date not known —
    # shares received in kind). They are in none of the realized figures above, so when
    # this is > 0 those figures and ``taxable_income`` cover only the known lots.
    n_unknown_realized: int = 0

    @property
    def realized_complete(self) -> bool:
        return self.n_unknown_realized == 0

    @property
    def realized_total(self) -> float:
        return self.realized_st + self.realized_lt

    @property
    def taxable_income(self) -> float:
        return self.realized_total + self.dividends + self.interest + self.distributions


def income(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    *,
    account_ids: Collection[uuid.UUID] | None = None,
    distribution_account_ids: Collection[uuid.UUID] | None = None,
) -> list[YearlyIncome]:
    """Per-year realized taxable income — realized ST/LT gains + dividends + interest +
    tax-deferred distributions.

    Realized gains come from the FIFO ledger; dividends/interest are summed directly
    from the cash transactions (they never enter the lot ledger). Every native amount is
    converted to the portfolio base currency at the FX rate **as of its event date**
    (close date for a realized lot, trade date for a dividend/interest) — so a HKD
    dividend lands in the USD income total at the rate it was actually worth, not today's.
    A row whose currency has no cached as-of rate is excluded (never summed at face
    value). Newest year first. ``account_ids`` restricts to a set of accounts (e.g. the
    taxable subset, so an IRA's dividends don't inflate a taxable-income figure).

    ``distribution_account_ids`` (the tax-deferred accounts, computed by the caller from
    the *candidate* scope, NOT the taxable subset) adds their WITHDRAWAL transactions as
    a separate **distributions** column — taxable ordinary income for a retiree even
    though the account is otherwise excluded from the taxable view (metron-ops#62).

    Cached on the portfolio's content fingerprint (``compute_cache``, metron-ops#198) —
    the rows are read-only downstream, no defensive copy needed (contrast :func:`holdings`).
    This is also the biggest remaining gap from #198: ``income()`` re-read ``_portfolio_rows``
    directly rather than going through the cached ``transactions()``/``realized()`` wrappers,
    and it's on the hot path via ``totals()`` (the Overview/home-page summary, hit on every
    page load and every ``router.refresh()`` poll)."""
    scope = _scope_key(None, account_ids)
    dist_scope = _scope_key(None, distribution_account_ids)
    fp = compute_cache.portfolio_fingerprint(session, tenant_id, portfolio_id)
    key = f"income|{tenant_id}|{portfolio_id}|{scope}|{dist_scope}|{fp}"
    return compute_cache.cached(
        key,
        lambda: _income(
            session, tenant_id, portfolio_id,
            account_ids=account_ids, distribution_account_ids=distribution_account_ids,
        ),
    )


def _income(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    *,
    account_ids: Collection[uuid.UUID] | None = None,
    distribution_account_ids: Collection[uuid.UUID] | None = None,
) -> list[YearlyIncome]:
    """Uncached core of :func:`income` — see that wrapper for caching."""
    base = _base_currency(session, portfolio_id)
    rows = _portfolio_rows(session, tenant_id, portfolio_id, account_ids=account_ids)
    # Broker-authoritative closed lots (IBKR) for accounts in scope — their realized comes
    # from the stored lots, NOT a FIFO replay, so exclude their rows from the realized
    # ledger to avoid double-counting (metron-ops#81). Their cash rows still feed
    # dividends/interest below (the loop runs over the full `rows`).
    stored = _stored_realized_lots(
        session, tenant_id, _scoped_account_ids(session, portfolio_id, None, account_ids)
    )
    authoritative = {aid for aid, _ccy, _rg in stored}
    ledger, _incomplete = build_portfolio_ledger(
        [(row.account_id, _to_engine_txn(row, ticker)) for row, ticker in rows if row.account_id not in authoritative]
    )

    # Realized gains → base at the close-date rate (rebuild each lot with base proceeds /
    # cost so its derived gain is in base; drop a lot we can't convert). Replayed lots
    # first, then the stored authoritative lots (their stored currency).
    ccy_by_ticker = _ledger_currency_by_symbol(
        session, tenant_id, [r.ticker for r in ledger.realized], account_ids=account_ids
    )
    replayed = [(ccy_by_ticker.get(r.ticker, base), r) for r in ledger.realized]
    lots = replayed + [(c, rg) for _aid, c, rg in stored]
    # Tax-deferred distribution rows are read up front so ONE rate read covers every
    # conversion below — not a query per foreign lot / dividend / withdrawal.
    distribution_rows = (
        _portfolio_rows(session, tenant_id, portfolio_id, account_ids=list(distribution_account_ids))
        if distribution_account_ids
        else []
    )
    fx_history = fx_service.rate_history(
        session,
        {ccy for ccy, _r in lots}
        | {row.currency for row, _t in rows}
        | {row.currency for row, _t in distribution_rows},
        base=base,
    )
    realized_base: list[RealizedGain] = []
    for ccy, r in lots:
        rate = fx_history.rate_as_of(ccy, r.close_date)
        if rate is None:
            continue
        realized_base.append(
            RealizedGain(
                ticker=r.ticker,
                open_date=r.open_date,
                close_date=r.close_date,
                quantity=r.quantity,
                proceeds=r.proceeds * rate,
                cost_basis=r.cost_basis * rate,
                basis_known=r.basis_known,
                holding_start_known=r.holding_start_known,
            )
        )

    dividends: dict[int, float] = defaultdict(float)
    interest: dict[int, float] = defaultdict(float)
    for row, _ticker in rows:
        if row.txn_type not in (TxnType.DIVIDEND.value, TxnType.INTEREST.value):
            continue
        rate = fx_history.rate_as_of(row.currency, row.trade_date)
        if rate is None:
            continue
        amount = float(row.amount) * rate
        bucket = dividends if row.txn_type == TxnType.DIVIDEND.value else interest
        bucket[row.trade_date.year] += amount

    # Tax-deferred distributions: WITHDRAWAL transactions from the caller-supplied
    # tax-deferred accounts are taxable ordinary income (Trad IRA / 401(k) withdrawals +
    # RMDs). Scanned from their own account scope — they're deliberately outside the
    # taxable ``account_ids`` above, so this is a separate query.
    distributions: dict[int, float] = defaultdict(float)
    for row, _ticker in distribution_rows:
        if row.txn_type != TxnType.WITHDRAWAL.value:
            continue
        rate = fx_history.rate_as_of(row.currency, row.trade_date)
        if rate is None:
            continue
        distributions[row.trade_date.year] += abs(float(row.amount)) * rate

    return summarize_income_by_year(realized_base, dict(dividends), dict(interest), dict(distributions))


def accounts(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    *,
    held_by_account: dict[uuid.UUID, list[Holding]] | None = None,
) -> list[AccountInfo]:
    """The portfolio's connected accounts (one row per broker account), with tags +
    derived taxable status + per-account valuation (cost basis / market value /
    unrealized, base currency). Always lists ALL accounts (the panel is the selector).
    ``held_by_account`` is the caller's own :func:`valued_holdings_by_account` when it will
    reuse it for other reads of the same request (read-only here)."""
    from api.services import account_meta  # local import avoids a cycle (account_meta → models)

    rows = session.scalars(
        select(models.Account)
        .where(models.Account.tenant_id == tenant_id, models.Account.portfolio_id == portfolio_id)
        .order_by(models.Account.broker, models.Account.external_id)
    ).all()
    by_account = (
        held_by_account if held_by_account is not None else valued_holdings_by_account(session, tenant_id, portfolio_id)
    )
    cash_by_account = _cash_by_account(session, tenant_id, portfolio_id)
    out: list[AccountInfo] = []
    for a in rows:
        held = by_account.get(a.id, [])
        convertible = [h for h in held if h.cost_basis_base is not None]
        priced = [h for h in held if h.market_value is not None]
        out.append(
            AccountInfo(
                account_id=a.id,
                broker=a.broker,
                external_id=a.external_id,
                name=a.name or "",
                currency=a.currency,
                nickname=a.nickname,
                institution=a.institution,
                account_type=a.account_type,
                tax_treatment=a.tax_treatment,
                taxable=account_meta.is_taxable(a),
                tax_class=account_meta.tax_class(a),
                # Sum only over convertible/priced holdings (a foreign holding with no
                # cached FX rate is excluded + counted, never summed at native face value).
                cost_basis_base=sum(h.cost_basis_base for h in convertible) if convertible else None,
                market_value=sum(h.market_value for h in priced) if priced else None,
                unrealized_gain=(
                    sum(h.unrealized_gain for h in priced if h.unrealized_gain is not None)
                    if priced
                    else None
                ),
                n_unconverted=len(held) - len(convertible),
                cash=cash_by_account.get(a.id),
            )
        )
    return out


def foreign_transaction_currencies(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID, *, base: str = "USD"
) -> tuple[list[str], date | None]:
    """The distinct non-base currencies that appear in a portfolio's transactions, plus
    the earliest transaction date across them — the span over which FX history must be
    backfilled so realized gains / dividends convert at their as-of-date rate."""
    base = (base or "USD").strip().upper()
    rows = session.execute(
        select(models.Transaction.currency, func.min(models.Transaction.trade_date))
        .join(models.Account, models.Transaction.account_id == models.Account.id)
        .where(
            models.Transaction.tenant_id == tenant_id,
            models.Account.portfolio_id == portfolio_id,
            func.upper(models.Transaction.currency) != base,
        )
        .group_by(models.Transaction.currency)
    ).all()
    currencies = [c for c, _ in rows if c]
    earliest = min((d for _, d in rows if d is not None), default=None)
    return currencies, earliest


def summary(
    session: Session,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    account_ids: Collection[uuid.UUID] | None = None,
    *,
    prices: dict[str, ClosePoint] | None = None,
    held: list[Holding] | None = None,
) -> PortfolioSummary:
    """Portfolio-level totals for the home view — cost basis, realized, income, plus
    market value / unrealized P&L when prices are cached (None otherwise, never
    fabricated). ``account_ids`` scopes every total to the selected accounts; None =
    whole portfolio. ``prices`` overrides the price source (the LIVE intraday valuation
    passes intraday last over EOD close so the headline NAV is fresh — metron-ops#79).

    ``held`` is that same valuation when the caller already has it (glance values the
    book once and hands the rows here). It must be the holdings of this exact scope and
    price source; ``None`` computes them."""
    from api.services import account_meta  # local import avoids a cycle (account_meta → models)

    portfolio = session.get(models.Portfolio, portfolio_id)
    if held is None:
        held = valued_holdings(session, tenant_id, portfolio_id, account_ids=account_ids, prices=prices)
    # Realized lots split by tax treatment so the headline can surface YTD realized the
    # same way it splits unrealized — the taxable figure carries the tax consequence; an
    # IRA/401(k)/Roth realization is never taxed. Two disjoint scoped calls union back to
    # the full scope (realized() is per-account, so the partition loses nothing) and give
    # the taxable-vs-tax-advantaged split for free.
    scope_ids = _scoped_account_ids(session, portfolio_id, None, account_ids)
    taxable_ids = account_meta.taxable_account_ids(session, tenant_id, portfolio_id) & scope_ids
    adv_ids = scope_ids - taxable_ids
    taxable_lots = realized(session, tenant_id, portfolio_id, account_ids=taxable_ids)
    adv_lots = realized(session, tenant_id, portfolio_id, account_ids=adv_ids)
    closed = taxable_lots + adv_lots
    this_year = date.today().year  # calendar-year YTD, matching the Tax page's year tag
    # Tax-deferred accounts in scope → their withdrawals are taxable distributions.
    deferred = account_meta.tax_deferred_account_ids(session, tenant_id, portfolio_id)
    if account_ids is not None:
        deferred &= set(account_ids)
    yearly = income(
        session, tenant_id, portfolio_id, account_ids=account_ids, distribution_account_ids=deferred
    )
    count_stmt = (
        select(func.count())
        .select_from(models.Account)
        .where(models.Account.tenant_id == tenant_id, models.Account.portfolio_id == portfolio_id)
    )
    if account_ids is not None:
        count_stmt = count_stmt.where(models.Account.id.in_(account_ids))
    n_accounts = session.scalar(count_stmt)
    priced = [h for h in held if h.market_value is not None]
    market_value = sum(h.market_value for h in priced) if priced else None
    unrealized_gain = (
        sum(h.unrealized_gain for h in priced if h.unrealized_gain is not None) if priced else None
    )
    # Cost basis totals only over holdings we could express in the base currency; a
    # foreign holding with no cached FX rate is excluded (and counted) rather than
    # summed at face value into a USD total.
    convertible = [h for h in held if h.cost_basis_base is not None]
    n_unconverted = len(held) - len(convertible)
    cash_by_account = _cash_by_account(session, tenant_id, portfolio_id, account_ids=account_ids)
    known_cash = [c for c in cash_by_account.values() if c is not None]
    total_cash = sum(known_cash) if known_cash else None
    return PortfolioSummary(
        base_currency=portfolio.base_currency if portfolio else "USD",
        n_accounts=int(n_accounts or 0),
        n_holdings=len(held),
        total_cost_basis=sum(h.cost_basis_base for h in convertible),
        # Base-currency realized gains (close-date FX); a lot with no cached rate is
        # excluded rather than mixed into the base total at native face value.
        # A lot with an unknown basis has no gain_base; one with an unknown acquisition
        # date has no term (``long_term`` None) and is in neither bucket — both are
        # counted in ``n_unknown_realized`` so the totals read as incomplete.
        realized_st=sum(r.gain_base for r in closed if r.long_term is False and r.gain_base is not None),
        realized_lt=sum(r.gain_base for r in closed if r.long_term is True and r.gain_base is not None),
        n_unknown_realized=sum(1 for r in closed if r.gain is None or r.long_term is None),
        # YTD realized, split by tax treatment for the Overview cards. Taxable carries the
        # ST/LT breakdown (the tax-relevant figure); tax-advantaged is a single no-tax total.
        realized_st_ytd=sum(
            r.gain_base for r in taxable_lots
            if r.long_term is False and r.gain_base is not None and r.close_date.year == this_year
        ),
        realized_lt_ytd=sum(
            r.gain_base for r in taxable_lots
            if r.long_term is True and r.gain_base is not None and r.close_date.year == this_year
        ),
        realized_ytd_taxadv=sum(
            r.gain_base for r in adv_lots
            if r.gain_base is not None and r.close_date.year == this_year
        ),
        dividends=sum(i.dividends for i in yearly),
        interest=sum(i.interest for i in yearly),
        distributions=sum(i.distributions for i in yearly),
        market_value=market_value,
        unrealized_gain=unrealized_gain,
        n_unconverted=n_unconverted,
        cash=total_cash,
    )
