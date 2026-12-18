"""Portfolios router — CRUD + file ingestion + ledger-derived analytics (PH1).

Tenant resolution is authenticated (PH4, metron-ops#179): a bearer JWT from the
shared nousergon-auth identity service resolves to the caller's tenant via
``api.services.identity.require_tenant_id`` (the read-only demo tenant is the one
header-based carve-out — see that module).

PH1 adds the ingestion round-trip the free beta is built on. Every source lands
through one canonical pipeline + persistence bridge: ``POST …/import/csv``,
``…/import/ofx``, and ``…/positions/manual`` (transaction-sourced — a trade
history / single synthesized BUY the ledger reconstructs positions from) and
``…/import/flex`` (snapshot-sourced — IBKR reports current positions directly).
``GET …/holdings`` unions both models; ``…/transactions`` / ``…/realized`` read
the ledger view back out. Price-dependent analytics (market value, performance,
risk) arrive in later PH1–PH3 increments.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, date, datetime
from typing import Literal

from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, Response, UploadFile
from pydantic import BaseModel, ConfigDict
from sqlalchemy import delete as sa_delete
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from api import entitlements as ent
from api.config import settings
from api.db import models
from api.db.session import get_session
from api.lineage import InputSourceOut, lineage
from api.services import (
    account_basis,
    account_meta,
    analytics,
    attribution,
    benchmark_gap,
    calendar,
    crypto,
    data_spine,
    demo,
    demo_household,
    deploy_cash,
    holding_period,
    indices,
    intraday,
    labels,
    market_note,
    metrics_enrichment,
    performance,
    persistence,
    risk,
    security_perf,
    tax,
    watchlist,
)
from api.services import (
    classifications as classifications_service,
)
from api.services import (
    countries as countries_service,
)
from api.services import diagnostics as diagnostics_service
from api.services import fx as fx_service
from api.services import identity as identity_service
from api.services import invariants as _inv
from api.services import prices as price_service
from api.services import (
    sectors as sectors_service,
)
from api.services import (
    tearsheet as tearsheet_service,
)
from api.services import valuation_medians as valuation_medians_service
from portfolio_analytics.broker_io.csv_import import parse_transactions_csv
from portfolio_analytics.broker_io.file_import import FileImportError, FileImportResult, SkippedRecord
from portfolio_analytics.broker_io.manual_entry import ManualEntryError, ManualPosition, build_manual_snapshot
from portfolio_analytics.broker_io.ofx_import import parse_ofx
from portfolio_analytics.broker_io.snaptrade_reader import SnapTradeReader
from portfolio_analytics.domain.ledger import TxnType
from portfolio_analytics.domain.tax import LotMethod, LotPick
from portfolio_analytics.ingestion.base import ConnectorSnapshot
from portfolio_analytics.ingestion.ibkr_flex_connector import IbkrFlexConnector
from portfolio_analytics.ingestion.snaptrade import SnapTradeConnector

router = APIRouter(prefix="/portfolios", tags=["portfolios"])

# Cap the per-row error detail echoed back so a pathologically dirty upload can't
# return a multi-megabyte body; the total skipped count is always exact.
_MAX_ERROR_DETAIL = 100


class PortfolioIn(BaseModel):
    name: str
    base_currency: str = "USD"


class PortfolioOut(BaseModel):
    id: uuid.UUID
    name: str
    base_currency: str


class PortfolioRename(BaseModel):
    # Both optional so the Settings page can PATCH name and/or base currency; at least
    # one must be provided.
    name: str | None = None
    base_currency: str | None = None


class AccountTagsIn(BaseModel):
    """Editable account tags from the Settings page. The PATCH handler reads
    ``model_fields_set`` so an omitted field is left as-is, while an explicitly-sent
    field (including ``taxable_override: null``, which reverts to auto-derivation) is
    applied."""

    model_config = ConfigDict(extra="forbid")

    nickname: str | None = None
    institution: str | None = None
    account_type: str | None = None
    # The 3-way type (taxable | tax_deferred | tax_exempt). Setting it clears any binary
    # taxable_override so the 3-way is the single governing control; null = Auto-derive.
    tax_treatment: str | None = None
    taxable_override: bool | None = None


class PreferencesIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    risk_tolerance: str | None = None
    objective: str | None = None
    notes: str | None = None
    # The single user-facing intraday-overlay switch (default ON). Omitted/None leaves the
    # stored value alone, so a client that never sends it cannot switch the overlay off.
    intraday_enabled: bool | None = None


class PreferencesOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    risk_tolerance: str | None = None
    objective: str | None = None
    notes: str | None = None
    intraday_enabled: bool | None = None


class HoldingOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    quantity: float
    avg_cost: float            # native per-share cost
    cost_basis: float          # native total cost basis
    currency: str = "USD"
    fx_rate: float | None = None          # base per 1 unit of `currency` (1.0 for USD)
    # Null on the price-free path; populated from the cached close (see prices/refresh).
    # ``_local`` fields are native; the bare market_value/cost_basis_base are base-currency.
    last_price: float | None = None
    last_price_date: date | None = None
    # True when the close-fed last_price is ≥1 full trading session stale (upstream EOD
    # feed stalled). Drives the Holdings "prices as of" staleness warning. Always False on
    # the broker-snapshot / intraday-overlay paths (see security_perf.enrich_holdings).
    last_price_stale: bool = False
    # True when last_price is a same-day ESTIMATE synthesized from a tracking-proxy ETF's
    # return (metron-ops#112 mechanism B) — a late-striking mutual fund that hasn't struck
    # its own NAV yet today. Not a problem flag like last_price_stale — an expected,
    # clearly-labeled estimate, reconciled to the true struck NAV by mechanism A tomorrow.
    is_estimated: bool = False
    # Broker-reported "as of" date for this position (IBKR Flex statement / SnapTrade
    # last_holdings_sync) — how current the SHARE COUNT is, distinct from
    # last_price_date (how current the PRICE is). None for ledger-only (CSV/OFX)
    # holdings, which have no broker snapshot to go stale.
    broker_as_of: date | None = None
    # True when a snapshot-sourced holding's broker_as_of is stale (metron-ops#150) —
    # e.g. the daily broker re-sync hasn't run recently, so a real trade at the broker
    # may not yet be reflected here even though last_price looks fresh. Drives the
    # Holdings "positions as of" staleness warning. Always False for ledger-only holdings.
    positions_stale: bool = False
    market_value_local: float | None = None
    cost_basis_base: float | None = None
    market_value: float | None = None
    unrealized_gain: float | None = None
    unrealized_pct: float | None = None
    # Coarse asset class for grouping (cash / bond / equity / etf / fund / option / other).
    security_type: str = "other"
    # Account attribution — set only on the ?by_account=1 (uncombined) view, where one row
    # is one (account, ticker). Null on the default consolidated view (metron-ops#114).
    account_id: uuid.UUID | None = None
    account_label: str | None = None
    # Holding period (Brian 2026-11-04): the oldest open lot's buy date, the share-weighted
    # average days held, and the share of the position those lots cover (None = no lots).
    first_acquired: date | None = None
    avg_days_held: float | None = None
    held_coverage: float | None = None
    # User-set display label/alias (so a numeric-CUSIP bond is legible). None when unset.
    user_label: str | None = None
    # Per-security period returns (metron-ops#87). Day legs (overnight/intraday/day) need the
    # intraday feed → null off a feed-entitled build; YTD/LTM from cached daily closes.
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None
    # Position-level day value change in base currency ($) — see analytics.Holding.
    day_change: float | None = None
    ytd_pct: float | None = None
    ltm_pct: float | None = None
    # Reference classification (cached from the data spine). GICS sector + country of
    # domicile; country drives the Holdings US-vs-international split. None = unclassified
    # coverage gap, never guessed.
    sector: str | None = None
    country: str | None = None
    # Valuation / fundamentals / technicals metrics (Holdings metrics) — feed-gated
    # (yfinance data spine). None off a feed-entitled build or on a coverage gap.
    market_cap: float | None = None
    pe: float | None = None
    fwd_pe: float | None = None
    eps: float | None = None
    fwd_eps: float | None = None
    pb: float | None = None
    book_value_per_share: float | None = None
    ps: float | None = None
    revenue_per_share: float | None = None
    ev_ebitda: float | None = None
    ebitda: float | None = None
    enterprise_value: float | None = None
    peg: float | None = None
    div_yield: float | None = None
    rev_growth: float | None = None
    earnings_growth: float | None = None
    gross_margin: float | None = None
    op_margin: float | None = None
    roe: float | None = None
    roa: float | None = None
    beta: float | None = None
    cash: float | None = None
    debt: float | None = None
    net_debt: float | None = None
    debt_to_equity: float | None = None
    net_debt_to_ebitda: float | None = None
    current_ratio: float | None = None
    quick_ratio: float | None = None
    fcf: float | None = None
    rsi_14: float | None = None
    macd_hist: float | None = None
    pct_to_ma_50: float | None = None
    pct_to_ma_200: float | None = None
    pct_in_52w_range: float | None = None
    mom_20d: float | None = None
    # Technical rating (metron-ops#294) — signed [-1, +1] composite MA + oscillator vote,
    # "Strong Sell" … "Strong Buy". Feed-gated like the rest of Technicals; None off a
    # feed-entitled build or on a coverage gap. basis: "intraday" (~15-min delayed, fresh)
    # or "eod" (fallback); as_of is that basis's own freshness anchor.
    tech_rating_score: float | None = None
    tech_rating_label: str | None = None
    tech_rating_basis: str | None = None
    tech_rating_as_of: str | None = None
    tech_rating_ma_score: float | None = None
    tech_rating_osc_score: float | None = None
    tech_rating_n_buy: int | None = None
    tech_rating_n_neutral: int | None = None
    tech_rating_n_sell: int | None = None
    tech_rating_n_votes: int | None = None
    # Consensus research + news sentiment (metron-ops#105) — feed-gated (data spine, free
    # sources). None off a feed-entitled build or on a coverage gap, never fabricated.
    consensus_rating: str | None = None
    consensus_score: float | None = None
    price_target_mean: float | None = None
    price_target_median: float | None = None
    price_target_upside: float | None = None
    num_analysts: int | None = None
    news_sentiment: float | None = None
    news_articles: int | None = None
    attractiveness: float | None = None
    attractiveness_coverage: int | None = None
    attractiveness_quality: float | None = None
    attractiveness_value: float | None = None
    attractiveness_momentum: float | None = None
    attractiveness_growth: float | None = None
    attractiveness_stewardship: float | None = None
    attractiveness_defensiveness: float | None = None
    attractiveness_as_of: date | None = None
    # metron-ops-I334 — see analytics.Holding.attractiveness_stale / _retired.
    attractiveness_stale: bool = False
    attractiveness_retired: bool = False
    # Producer objects the enriched metrics were read from, by reader (metron-ops-I373).
    input_sources: dict[str, InputSourceOut] = {}
    # Reader name -> why its content is stale / its symbol universe collapsed (metron-ops-I373).
    stale_reasons: dict[str, str] = {}
    universe_reasons: dict[str, str] = {}


class GroupMediansOut(BaseModel):
    """Sector- or country-level median multiples (SP1500-broad peer benchmark) for the
    Holdings "by sector → country" bands. None fields = the producer had no usable sample."""
    model_config = ConfigDict(from_attributes=True)

    n: int = 0
    trailing_pe: float | None = None
    forward_pe: float | None = None
    price_to_book: float | None = None
    price_to_sales: float | None = None
    ev_ebitda: float | None = None
    dividend_yield: float | None = None


class ValuationMediansOut(BaseModel):
    """Median bands restricted to the sectors/countries the portfolio actually holds."""
    as_of: date | None = None
    by_sector: dict[str, GroupMediansOut] = {}
    by_country: dict[str, GroupMediansOut] = {}
    input_source: InputSourceOut | None = None  # the producer object the medians were read from
    stale_reason: str | None = None  # content as_of older than the weekly cadence (metron-ops-I373)
    universe_reason: str | None = None  # empty sector map (metron-ops-I373)


class DeployCashConfigOut(BaseModel):
    """The constraint block the plan was run under, echoed back so the panel renders the
    limits that actually applied rather than a hardcoded copy of them (metron-ops#300)."""
    model_config = ConfigDict(from_attributes=True)

    max_position_weight: float
    max_sector_weight: float
    min_line_usd: float
    whole_shares_only: bool
    eligible_labels: list[str]


class DeployCashLineOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    usd: float
    shares_est: float
    price: float
    price_as_of: date | None = None
    technical_label: str
    score: float
    reasons: list[str] = []
    constraints_hit: list[str] = []


class DeployCashSkipOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    reason: str
    detail: str


class DeployCashPlanOut(BaseModel):
    """A ranking under constraints — never a forecast (metron-ops#295: the rating graded
    IC ~= 0 at 1-20 days). ``disclaimer`` is the verbatim copy the panel must render."""
    model_config = ConfigDict(from_attributes=True)

    as_of: date
    amount_usd: float
    allocated_usd: float
    unallocated_usd: float
    unallocated_reasons: list[str] = []
    lines: list[DeployCashLineOut] = []
    portfolio_value: float
    deployment_basis: float
    base_currency: str
    rating_as_of: str | None = None
    rating_basis: str | None = None
    config: DeployCashConfigOut
    champion: str
    disclaimer: str
    skipped: list[DeployCashSkipOut] = []


class RealizedOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    open_date: date | None   # null when the original acquisition date is unknown
    close_date: date
    quantity: float
    proceeds: float          # native
    cost_basis: float | None  # native; null when the basis is unknown
    gain: float | None       # native; null when the basis is unknown
    long_term: bool | None   # null when the acquisition date is unknown
    basis_known: bool = True
    holding_start_known: bool = True
    currency: str = "USD"
    fx_rate: float | None = None       # close-date base-per-unit (1.0 for USD)
    gain_base: float | None = None     # gain in the base currency at the close-date rate
    proceeds_base: float | None = None
    cost_basis_base: float | None = None


class TransactionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    trade_date: date
    # The canonical ledger type, published as an enum so clients can tell a dividend
    # REINVESTMENT from a plain BUY (metron-ops#335) — stored values are only ever
    # ``TxnType.value``.
    txn_type: TxnType
    ticker: str
    quantity: float
    price: float
    amount: float
    fees: float
    currency: str
    fx_rate: float | None = None       # trade-date base-per-unit (1.0 for USD)
    amount_base: float | None = None


class IncomeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    year: int
    realized_st: float
    realized_lt: float
    dividends: float
    interest: float
    distributions: float = 0.0
    net_capital_gains: float
    taxable_income: float
    # Closed lots this year with an unknown gain or term: not in any figure above, so when
    # > 0 the realized, net-capital-gains and taxable-income figures are incomplete.
    n_unknown_realized: int = 0
    unknown_proceeds: float = 0.0
    realized_complete: bool = True


class AccountOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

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
    # Per-account valuation (base currency); None until priced (cost basis is price-free).
    cost_basis_base: float | None = None
    market_value: float | None = None
    unrealized_gain: float | None = None
    n_unconverted: int = 0
    # Cash/sweep balance (base currency), kept separate from ``market_value`` (holdings
    # only) — see analytics.AccountInfo.cash. None = unknown, never fabricated.
    cash: float | None = None
    # Per-account period returns (metron-ops#87). Day legs need the intraday feed; YTD/LTM
    # from the per-account reconstructed NAV series. Null when unavailable.
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None
    # ± half-width of the ~95% range for day_pct given the quote delay; null when closed.
    day_band_pct: float | None = None
    ytd_pct: float | None = None
    ltm_pct: float | None = None


class AccountMetaOut(BaseModel):
    """Selector metadata only (metron-ops#91 Part 2) — deliberately excludes every
    valuation/return field on `AccountOut` so this response is safe to short-TTL cache."""

    model_config = ConfigDict(from_attributes=True)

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


class SummaryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    base_currency: str
    n_accounts: int
    n_holdings: int
    total_cost_basis: float
    realized_st: float
    realized_lt: float
    realized_total: float
    realized_st_ytd: float = 0.0
    realized_lt_ytd: float = 0.0
    realized_ytd_taxadv: float = 0.0
    dividends: float
    interest: float
    distributions: float = 0.0
    taxable_income: float
    market_value: float | None = None
    unrealized_gain: float | None = None
    n_unconverted: int = 0
    # Portfolio-level cash total (base currency) — see analytics.PortfolioSummary.cash.
    cash: float | None = None
    # Closed lots with an unknown gain or term (basis / acquisition date unknown): left out
    # of the realized figures, so when > 0 they and ``taxable_income`` are incomplete.
    n_unknown_realized: int = 0
    realized_complete: bool = True


class IntradayStatusOut(BaseModel):
    """Live-valuation status for the Overview/Holdings "intraday" label + poll
    (metron-ops#79); coverage disclosure per metron-ops#146."""

    applied: bool                  # the intraday overlay is currently in effect
    as_of_utc: str | None = None   # producer write time of the snapshot in use
    stale: bool = False            # snapshot older than the freshness window (market closed?)
    n_priced: int = 0              # held positions revalued from a fresh intraday quote
    n_total: int = 0               # held positions in scope — un-priced ones keep EOD close
    n_estimated: int = 0           # of n_priced, synthesized fund estimates (metron-ops#112)
    reason: str | None = None      # why not applied ("feed" / "stale" / "unavailable")
    # NAV-weighted coverage (metron-ops#152): base-$ market value of the covered
    # (delayed/estimated) positions vs the whole valued portfolio, both in live-NAV terms —
    # the "covers $X of $Y NAV" disclosure. A ticker count misstates coverage whenever
    # position sizes differ; these don't. None when the overlay isn't applied.
    covered_nav: float | None = None
    total_nav: float | None = None
    # Per-ticker pricing source (metron-ops#152): "delayed" / "estimated" / "last_close" /
    # "unpriced" — derived, never a manual flag. Empty when the overlay isn't applied.
    sources: dict[str, str] = {}
    # Market/session state (metron-ops-I156): "live" (overlay applied, in session) /
    # "recap" (today's session closed; the stale snapshot IS its closing state) /
    # "closed" (pre-market / weekend / holiday / unreadable). Drives the valuation
    # toggle's label — "Live session" vs "Today's session" vs grayed out.
    session_state: str = "closed"


class TodayRowOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    label: str
    quantity: float
    currency: str
    prev_close: float | None = None
    open: float | None = None
    last: float | None = None
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None
    overnight_gain: float | None = None
    intraday_gain: float | None = None
    day_gain: float | None = None


class ExcludedRowOut(BaseModel):
    """A held position excluded from the covered live-session basis, with the reason
    (metron-ops#152) — drives the explicit not-in-live-session disclosure."""

    model_config = ConfigDict(from_attributes=True)

    ticker: str
    label: str
    reason: str  # "suspect" / "no_quote" / "no_fx"


class TodayOut(BaseModel):
    """The Today view — per-holding overnight·intraday·day decomposition + totals
    (metron-ops#23). Covered-basis by construction: excluded holdings are in neither the
    leg $ nor the % denominator (``covered_prev_mv``), and are named in ``excluded_rows``
    (metron-ops#152)."""

    model_config = ConfigDict(from_attributes=True)

    available: bool
    base_currency: str
    reason: str | None = None
    as_of_utc: str | None = None
    stale: bool = False
    n_priced: int = 0
    n_excluded: int = 0
    overnight_gain: float | None = None
    intraday_gain: float | None = None
    day_gain: float | None = None
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None
    # ± half-width of the ~95% range for intraday_pct and day_pct given the quote delay
    # (both end at the delayed last price; overnight is open vs prior close, both exact).
    # Null when the session is closed or there is too little history to estimate it.
    delay_band_pct: float | None = None
    covered_prev_mv: float | None = None
    rows: list[TodayRowOut] = []
    excluded_rows: list[ExcludedRowOut] = []


class AccountDetailOut(BaseModel):
    """One account's holdings + activity — the per-account drill-down, in one call.

    Every figure is scoped to this single account (its own ledger + broker-reported
    positions), so a multi-account portfolio breaks down cleanly. Price-free, like the
    portfolio-level views."""

    account: AccountOut
    holdings: list[HoldingOut]
    realized: list[RealizedOut]
    transactions: list[TransactionOut]


class PriceRefreshOut(BaseModel):
    """Result of refreshing the EOD price cache for a portfolio's held tickers."""

    symbols_requested: int
    prices_updated: int
    snapshot_recorded: bool


class PerfPointOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    snap_date: date
    nav: float
    external_flow: float
    spy_close: float | None
    # Per-leg estimate stamps for this dated valuation (metron-ops-I370); null = exact.
    estimated_inputs: list[dict] | None = None


class RollingRiskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    snap_date: date
    volatility: float | None
    sharpe: float | None
    sortino: float | None
    max_drawdown: float | None
    psr: float | None
    cvar: float | None


class AccountBasisMetricOut(BaseModel):
    """One ``account_performance.v1`` metric. ``value`` is null exactly when
    ``unavailable_reason`` says why (metron-ops#371)."""

    model_config = ConfigDict(from_attributes=True)

    name: str
    value: float | None
    basis: str
    units: str
    start: date
    end: date
    n: int
    uncertainty: float | None = None
    unavailable_reason: str | None = None
    contract: str


class AccountBasisAccountOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    account_id: uuid.UUID
    n_snapshots: int
    n_provisional_excluded: int
    first_date: date | None
    last_date: date | None
    periods_reconciled: int
    periods_unreconciled: int
    periods_unavailable: int
    unavailable_reason: str | None = None
    metrics: list[AccountBasisMetricOut] = []


class AccountBasisRollupOut(BaseModel):
    """The scope as one book (metron-ops#371 slice 3c): wealth summed across its accounts on
    the dates every one of them has a final snapshot."""

    model_config = ConfigDict(from_attributes=True)

    account_ids: list[uuid.UUID]
    n_dates: int
    n_dates_skipped: int
    first_date: date | None
    last_date: date | None
    periods_reconciled: int
    periods_unreconciled: int
    periods_unavailable: int
    unavailable_reason: str | None = None
    metrics: list[AccountBasisMetricOut] = []


class AccountBasisOut(BaseModel):
    """The opt-in account basis (``?basis=account``): per-account wealth = holdings + cash,
    external capital at the account boundary only, every metric self-describing. Not
    blended with the holdings-sleeve fields beside it."""

    model_config = ConfigDict(from_attributes=True)

    contract: str
    basis: str
    conventions: dict[str, str]
    accounts: list[AccountBasisAccountOut]
    # Null only when the scope has no accounts.
    rollup: AccountBasisRollupOut | None = None


class PerformanceOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    n_snapshots: int
    first_date: date | None
    last_date: date | None
    days: int
    latest_nav: float | None
    latest_cost_basis: float | None
    net_contributions: float
    cumulative_return: float | None
    twr: float | None
    annualized_twr: float | None
    mwr: float | None = None
    annualized_mwr: float | None = None
    volatility: float | None
    sharpe: float | None
    sortino: float | None
    max_drawdown: float | None
    psr: float | None
    cvar: float | None
    spy_return: float | None
    alpha: float | None
    rolling: list[RollingRiskOut] = []
    points: list[PerfPointOut]
    estimated: bool = False
    # Only with ``?basis=account`` (metron-ops#371 slice 3b); null on the default response.
    account_basis: AccountBasisOut | None = None
    estimated_note: str | None = None


class TaxLotOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    open_date: date
    quantity: float
    currency: str = "USD"
    cost_basis: float | None             # native total cost basis; null when unknown
    term: str                            # "Unknown" when the acquisition date is unknown
    cost_basis_base: float | None = None  # base-currency cost basis
    market_value: float | None           # base-currency market value
    unrealized_gain: float | None
    harvestable_loss: float | None
    basis_known: bool = True
    holding_start_known: bool = True


class TaxOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    as_of: date
    base_currency: str = "USD"
    n_lots: int
    n_priced: int
    unrealized_st: float | None
    unrealized_lt: float | None
    unrealized_total: float | None
    unrealized_position_total: float | None = None
    harvestable_loss: float | None
    n_accounts_excluded: int = 0
    n_incomplete: int = 0
    incomplete_tickers: list[str] = []
    lots: list[TaxLotOut]
    # Lots with an unknown basis / acquisition date. The aggregates that depend on them are
    # null (see ``tax.TaxSummary``); ``unrealized_known_total`` sums only measurable lots.
    n_unknown_basis: int = 0
    n_unknown_holding: int = 0
    unrealized_known_total: float | None = None


class RiskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    computable: bool
    benchmark: str
    reason: str | None
    required_tier: str | None = None
    as_of: date | None
    n_obs: int
    n_modeled: int
    excluded: list[str]
    total_vol: float | None
    factor_vol: float | None
    idio_vol: float | None
    idio_pct: float | None
    tracking_error: float | None
    factor_exposures: dict[str, float]
    factor_pct_contrib: dict[str, float]


class SectorEffectOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    sector: str
    port_weight: float
    bench_weight: float
    port_return: float | None
    bench_return: float | None
    allocation: float
    selection: float
    interaction: float
    total: float


class UnattributedHoldingOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    market_value: float
    reason: str


class AttributionReconciliationOut(BaseModel):
    """The attribution against the observed returns over its own window (metron-ops-I372)."""

    model_config = ConfigDict(from_attributes=True)

    available: bool
    reason: str | None = None
    observed_portfolio_return: float | None = None
    observed_benchmark_return: float | None = None
    observed_active_return: float | None = None
    portfolio_residual: float | None = None
    benchmark_residual: float | None = None
    active_residual: float | None = None
    within_tolerance: bool = False
    tolerance: float


class AttributionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    computable: bool
    benchmark: str
    reason: str | None
    required_tier: str | None = None
    # The common window every return was measured over (metron-ops-I372).
    as_of: date | None
    start_date: date | None
    requested_start: date | None = None
    lookback_days: int
    coverage: float
    n_sectors: int
    portfolio_return: float | None
    benchmark_return: float | None
    active_return: float | None
    allocation: float | None
    selection: float | None
    interaction: float | None
    sectors: list[SectorEffectOut]
    # Priced holdings left out of the attribution, with the reason (coverage < 1).
    unattributed: list[UnattributedHoldingOut] = []
    # Today's holdings held through the window, not realized attribution (metron-ops-I372).
    basis: str = attribution.BASIS_CURRENT_HOLDINGS
    # Observed TWR / benchmark return over the same window and the named residuals.
    reconciliation: AttributionReconciliationOut | None = None


class GapDriverOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    symbol: str
    classification: str
    port_weight: float
    bench_weight: float
    active_weight: float
    ret: float
    port_contribution: float
    bench_contribution: float
    active_contribution: float
    earnings: bool = False


class BenchmarkGapOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    computable: bool
    reason: str | None = None
    required_tier: str | None = None
    index: str | None = None
    index_label: str | None = None
    proxy_symbol: str | None = None
    trading_day: date | None = None
    weight_method: str | None = None
    coverage_weight_with_return: float | None = None
    coverage_members: int | None = None
    coverage_members_missing_return: int | None = None
    portfolio_return: float | None = None
    benchmark_return: float | None = None
    active_return: float | None = None
    residual: float | None = None
    within_tolerance: bool = False
    tolerance: float = benchmark_gap.DEFAULT_TOLERANCE
    missing_returns: list[str] = []
    drivers: list[GapDriverOut] = []


class DiagnosticsSectorRowOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    sector: str
    weight: float
    market_value: float
    benchmark_weight: float | None
    delta: float | None


class DiagnosticsGeoRowOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    bucket: str
    weight: float
    market_value: float


class DiagnosticsConcentrationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    n_positions: int
    hhi: float
    effective_n: float
    top5_share: float
    top10_share: float
    max_position_ticker: str
    max_position_weight: float


class TargetDriftRowOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    kind: str  # "allocation" | "max_position" | "avoid_sector"
    label: str
    target: float | None
    actual: float | None
    breach: bool | None
    detail: str | None


# Technical rating track record (metron-ops#298, Brian ruling 2026-09-14) — the producer's
# nested segment -> window -> horizon shape passes through near-verbatim (M0 contract
# discipline: the versioned artifact schema IS the coupling; see
# tests/contracts/rating_performance.schema.json). Window/horizon keys stay JSON strings of
# integers, exactly as the producer emits them.
class RatingBucketOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    n: int | None
    mean_fwd: float | None
    hit_rate: float | None
    mean_excess: float | None


class RatingHorizonStatsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    buckets: dict[str, RatingBucketOut]
    spread_strong_buy_minus_strong_sell: float | None
    ic_mean: float | None
    ic_n_dates: int | None
    noise_floor_ic: float | None


class RatingIcPointOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    date: str
    horizon: int
    ic: float | None


class RatingPerformanceOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    schema_version: int
    as_of_utc: str | None
    rating_version: int | None
    horizons: list[int]
    windows: list[int]
    segments: dict[str, dict[str, dict[str, RatingHorizonStatsOut]]]
    ic_series: list[RatingIcPointOut]


class DiagnosticsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    computable: bool
    reason: str | None
    required_tier: str | None = None
    as_of: date | None
    base_currency: str
    total_market_value: float
    benchmark: str
    benchmark_available: bool
    benchmark_reason: str | None
    benchmark_required_tier: str | None = None
    concentration: DiagnosticsConcentrationOut | None
    sectors: list[DiagnosticsSectorRowOut]
    geography: list[DiagnosticsGeoRowOut]
    # null = the user has authored no targets (the drift section doesn't render).
    target_drift: list[TargetDriftRowOut] | None
    # null = off-feed build (same gate as the rating itself) OR the producer artifact is
    # absent/unparseable — indistinguishable on the wire; the UI renders nothing either way.
    rating_performance: RatingPerformanceOut | None = None


class CalendarEventOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    event_date: date
    kind: str
    ticker: str
    label: str


class CalendarOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    as_of: date
    horizon_days: int
    n_events: int
    events: list[CalendarEventOut]
    # When the earnings dates behind ``events`` were last (re)sourced (metron-ops#149 item
    # 2) — None until a held ticker has ever been through a refresh.
    earnings_sourced_at: datetime | None = None


class WatchlistEntryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    symbol: str
    name: str | None = None
    sector: str | None = None
    country: str | None = None
    next_earnings_date: date | None = None
    held: bool = False
    note: str | None = None
    # Same Holdings-metrics fields as HoldingOut (metron-ops#121) — populated only on a
    # feed-entitled build; None off-feed or on a coverage gap, never fabricated. No
    # quantity/avg_cost/market_value/P&L fields — a watchlist entry has no position.
    market_cap: float | None = None
    pe: float | None = None
    fwd_pe: float | None = None
    eps: float | None = None
    fwd_eps: float | None = None
    pb: float | None = None
    book_value_per_share: float | None = None
    ps: float | None = None
    revenue_per_share: float | None = None
    ev_ebitda: float | None = None
    ebitda: float | None = None
    enterprise_value: float | None = None
    peg: float | None = None
    div_yield: float | None = None
    rev_growth: float | None = None
    earnings_growth: float | None = None
    gross_margin: float | None = None
    op_margin: float | None = None
    roe: float | None = None
    roa: float | None = None
    beta: float | None = None
    cash: float | None = None
    debt: float | None = None
    net_debt: float | None = None
    debt_to_equity: float | None = None
    net_debt_to_ebitda: float | None = None
    current_ratio: float | None = None
    quick_ratio: float | None = None
    fcf: float | None = None
    rsi_14: float | None = None
    macd_hist: float | None = None
    pct_to_ma_50: float | None = None
    pct_to_ma_200: float | None = None
    pct_in_52w_range: float | None = None
    mom_20d: float | None = None
    consensus_rating: str | None = None
    consensus_score: float | None = None
    price_target_mean: float | None = None
    price_target_median: float | None = None
    price_target_upside: float | None = None
    num_analysts: int | None = None
    news_sentiment: float | None = None
    news_articles: int | None = None
    attractiveness: float | None = None
    attractiveness_coverage: int | None = None
    attractiveness_quality: float | None = None
    attractiveness_value: float | None = None
    attractiveness_momentum: float | None = None
    attractiveness_growth: float | None = None
    attractiveness_stewardship: float | None = None
    attractiveness_defensiveness: float | None = None
    attractiveness_as_of: date | None = None
    # metron-ops-I334 — see analytics.Holding.attractiveness_stale / _retired.
    attractiveness_stale: bool = False
    attractiveness_retired: bool = False
    # Producer objects the enriched metrics were read from, by reader (metron-ops-I373).
    input_sources: dict[str, InputSourceOut] = {}
    # Reader name -> why its content is stale / its symbol universe collapsed (metron-ops-I373).
    stale_reasons: dict[str, str] = {}
    universe_reasons: dict[str, str] = {}


class WatchlistIn(BaseModel):
    symbol: str
    note: str | None = None


class WatchlistDeleteOut(BaseModel):
    symbol: str
    removed: bool


class SecurityLabelIn(BaseModel):
    # An empty/blank label CLEARS the alias (reverts to showing the raw symbol).
    label: str | None = None


class SecurityLabelOut(BaseModel):
    symbol: str
    label: str | None = None


class SecurityClassificationIn(BaseModel):
    # A user-set sector / country / instrument_type override (fills/corrects a holding's
    # classification). Only the fields PRESENT in the request body are changed — an omitted
    # field keeps its stored value, while an explicit null/empty CLEARS that field (and
    # clearing all deletes the override). ``model_fields_set`` distinguishes "omitted" from
    # "set to null".
    sector: str | None = None
    country: str | None = None
    instrument_type: str | None = None


class SecurityClassificationOut(BaseModel):
    symbol: str
    sector: str | None = None
    country: str | None = None
    instrument_type: str | None = None


class SkipOut(BaseModel):
    ref: str       # human locator: "line 4" (CSV) | "fitid T123" (OFX)
    reason: str


class ImportOut(BaseModel):
    source: str
    rows_parsed: int
    rows_skipped: int
    accounts_created: int
    securities_created: int
    transactions_inserted: int
    transactions_skipped: int
    # Already-stored dividend reinvestments (imported as BUY before metron-ops#335)
    # re-typed to REINVESTMENT in place by this import — neither new nor skipped.
    transactions_retyped: int = 0
    positions_imported: int = 0
    errors: list[SkipOut]
    # Ingestion schema-contract findings (metron-ops#219) — FLAG MODE: the import above
    # persisted every row regardless; these say what in the file looked wrong.
    data_quality_findings: list[str] = []


class FlexImportIn(BaseModel):
    """IBKR Flex BYO-token credentials. Stateless: used for one fetch, never stored."""

    token: str
    query_id: str


# The authenticated tenant (PH4, metron-ops#179) — bearer-JWT verification against the
# shared nousergon-auth service + the read-only demo carve-out live in
# api/services/identity.py; aliased so the router's Depends sites read naturally.
_tenant_id = identity_service.require_tenant_id


def _effective_entitlement(
    feature_key: str,
    x_preview_tier: str | None,
    x_preview_feed: str | None,
) -> dict:
    """Resolve one feature's entitlement for the request's effective tier + feed.

    The effective tier/feed is this deployment's (``default_tier`` +
    ``feed_entitled`` — the entitlement feed axis, decoupled from the S3
    ``market_data_sync_enabled`` infra toggle per metron-ops#43). When the **tier
    simulator** is on (owner-only, never on the public product) the
    ``X-Preview-Tier`` / ``X-Preview-Feed`` headers override them — mirroring
    ``GET /meta/entitlements`` so a feed toggle in the simulator is honored
    server-side too. A bad preview tier falls back to the deployment default rather
    than 500-ing the compute call.

    Returns the per-feature dict from ``entitlements.resolve`` (``available`` /
    ``reason`` / ``required_tier`` / …) so callers can short-circuit a feed-dependent
    endpoint into an honest not-computable response when the tier excludes it.
    """
    tier = settings.default_tier
    feed = settings.feed_entitled
    if settings.tier_simulator:
        if x_preview_tier is not None:
            tier = x_preview_tier
        if x_preview_feed is not None:
            feed = x_preview_feed.strip().lower() == "true"
    try:
        resolved = ent.resolve(tier, feed_enabled=feed)
    except ValueError:
        resolved = ent.resolve(settings.default_tier, feed_enabled=settings.feed_entitled)
    return next(f for f in resolved["features"] if f["key"] == feature_key)


def _external_market_data_allowed(x_preview_feed: str | None) -> bool:
    """Whether this request may read EXTERNAL market data — the S3 data-spine (whose EOD
    closes / sectors / earnings are ultimately yfinance-derived upstream) or a licensed
    feed. This is the feed-entitlement axis (``feed_entitled``), honoring the owner tier
    simulator's feed preview.

    The **beta tier makes ZERO yfinance-derived calls** (metron-ops#52): it values holdings
    from BROKER-supplied prices only (read paths use the cache + the broker fallback — no
    network), so the spine-reading REFRESH endpoints (price refresh / build-history /
    calendar refresh) are gated here and never run for a beta (feed-off) deployment. A
    licensed feed is a Pro-tier thing, not a beta cost."""
    feed = settings.feed_entitled
    if settings.tier_simulator and x_preview_feed is not None:
        feed = x_preview_feed.strip().lower() == "true"
    return feed


def _require_external_market_data(x_preview_feed: str | None) -> None:
    """Refuse a spine/feed-reading endpoint when the feed entitlement is off (the beta).
    Keeps yfinance-derived market data off every beta surface (metron-ops#52)."""
    if not _external_market_data_allowed(x_preview_feed):
        raise HTTPException(
            status_code=403,
            detail="Live market-data refresh needs the Pro feed; the beta values holdings from your broker.",
        )


@router.get("", response_model=list[PortfolioOut])
def list_portfolios(
    tenant_id: uuid.UUID = Depends(_tenant_id),
    session: Session = Depends(get_session),
) -> list[models.Portfolio]:
    if ent.current_pin() is not None:
        # External user demo (metron-ops-I310): the viewer sees the demo household only.
        household = session.get(models.Portfolio, demo_household.DEMO_HOUSEHOLD_PORTFOLIO_ID)
        return [household] if household is not None else []
    rows = list(session.scalars(select(models.Portfolio).where(models.Portfolio.tenant_id == tenant_id)).all())
    # The Showcase Portfolio and the ICP-shaped Demo household (metron-ops-I317) are both
    # visible on every real tenant's dashboard (not just the isolated demo tenant, which
    # already owns them and gets them via the query above) — lets a prospect see live
    # product behavior before linking their own accounts. Fail-soft: on a DB where the
    # seed hasn't run yet, `session.get` returns None and we just omit it.
    if tenant_id != demo.DEMO_TENANT_ID:
        reference = session.get(models.Portfolio, demo.REFERENCE_PORTFOLIO_ID)
        if reference is not None:
            rows.append(reference)
        household = session.get(models.Portfolio, demo_household.DEMO_HOUSEHOLD_PORTFOLIO_ID)
        if household is not None:
            rows.append(household)
    return rows


@router.post("", response_model=PortfolioOut, status_code=201)
def create_portfolio(
    body: PortfolioIn,
    tenant_id: uuid.UUID = Depends(_tenant_id),
    session: Session = Depends(get_session),
) -> models.Portfolio:
    # Ensure the tenant row exists (idempotent for the skeleton/dev flow).
    if session.get(models.Tenant, tenant_id) is None:
        session.add(models.Tenant(id=tenant_id, name=f"tenant-{tenant_id}"))
    portfolio = models.Portfolio(tenant_id=tenant_id, name=body.name, base_currency=body.base_currency)
    session.add(portfolio)
    session.commit()
    session.refresh(portfolio)
    return portfolio


def _owned_portfolio(
    portfolio_id: uuid.UUID,
    tenant_id: uuid.UUID = Depends(_tenant_id),
    session: Session = Depends(get_session),
) -> models.Portfolio:
    """Resolve a portfolio the caller's tenant owns, or 404 (never leak cross-tenant
    existence — a portfolio of another tenant is indistinguishable from a missing one).

    TWO explicit exceptions: the fixed Showcase Portfolio (demo.REFERENCE_PORTFOLIO_ID)
    and the fixed Demo household (demo_household.DEMO_HOUSEHOLD_PORTFOLIO_ID,
    metron-ops-I317) resolve for ANY caller tenant, read-only — both are designed to be
    visible on every real user's dashboard (see list_portfolios). This is a
    named-constant carve-out over exactly those two ids, not a general cross-tenant
    widening; writes to either are still refused regardless of the caller's tenant by
    the `_demo_read_only` middleware's path-based check (api/main.py)."""
    if portfolio_id == demo.REFERENCE_PORTFOLIO_ID:
        portfolio = session.get(models.Portfolio, demo.REFERENCE_PORTFOLIO_ID)
    elif portfolio_id == demo_household.DEMO_HOUSEHOLD_PORTFOLIO_ID:
        portfolio = session.get(models.Portfolio, demo_household.DEMO_HOUSEHOLD_PORTFOLIO_ID)
    else:
        portfolio = session.scalars(
            select(models.Portfolio).where(
                models.Portfolio.id == portfolio_id,
                models.Portfolio.tenant_id == tenant_id,
            )
        ).first()
    if portfolio is None:
        raise HTTPException(status_code=404, detail="Portfolio not found")
    # The app is being actively used — touch the data-spine UI heartbeat (throttled,
    # fail-soft, flag-gated) so the intraday quote producer runs only while someone
    # is actually looking AND has the intraday overlay enabled. Every authenticated
    # portfolio request flows through this dependency, making it the one natural
    # chokepoint for "Metron is open". Keyed by the portfolio's OWN tenant_id (not the
    # caller's) — for the Showcase Portfolio carve-out above those differ, and every other
    # tenant-scoped lookup in this file (preferences, snaptrade exclusions, ...) already
    # keys off portfolio.tenant_id for exactly this reason.
    data_spine.touch_ui_heartbeat(session=session, tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id)
    return portfolio


@router.get("/{portfolio_id}", response_model=PortfolioOut)
def get_portfolio(portfolio: models.Portfolio = Depends(_owned_portfolio)) -> models.Portfolio:
    """Fetch one portfolio the caller's tenant owns (404 otherwise)."""
    return portfolio


@router.patch("/{portfolio_id}", response_model=PortfolioOut)
def update_portfolio(
    body: PortfolioRename,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> models.Portfolio:
    """Update a portfolio's name and/or base (reporting) currency. Trims whitespace; an
    empty name or no-op body is rejected (422). Base currency is upper-cased ISO-4217."""
    if body.name is None and body.base_currency is None:
        raise HTTPException(status_code=422, detail="Nothing to update")
    if body.name is not None:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=422, detail="Portfolio name cannot be empty")
        portfolio.name = name
    if body.base_currency is not None:
        ccy = body.base_currency.strip().upper()
        if len(ccy) != 3:
            raise HTTPException(status_code=422, detail="Base currency must be a 3-letter ISO-4217 code")
        portfolio.base_currency = ccy
    session.commit()
    session.refresh(portfolio)
    return portfolio


@router.get("/{portfolio_id}/preferences", response_model=PreferencesOut)
def get_preferences(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> models.InvestorPreferences | PreferencesOut:
    """The portfolio's saved investor preferences (defaults when none saved yet)."""
    pref = session.scalars(
        select(models.InvestorPreferences).where(
            models.InvestorPreferences.tenant_id == portfolio.tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio.id,
        )
    ).first()
    return pref or PreferencesOut()


@router.put("/{portfolio_id}/preferences", response_model=PreferencesOut)
def put_preferences(
    body: PreferencesIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> models.InvestorPreferences:
    """Create or update the portfolio's investor preferences (one row per portfolio)."""
    pref = session.scalars(
        select(models.InvestorPreferences).where(
            models.InvestorPreferences.tenant_id == portfolio.tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio.id,
        )
    ).first()
    if pref is None:
        pref = models.InvestorPreferences(tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id)
        session.add(pref)
    pref.risk_tolerance = (body.risk_tolerance or "").strip() or None
    pref.objective = (body.objective or "").strip() or None
    pref.notes = (body.notes or "").strip() or None
    if body.intraday_enabled is not None:
        pref.intraday_enabled = body.intraday_enabled
    session.commit()
    session.refresh(pref)
    return pref


def _owned_account(
    account_id: uuid.UUID,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> models.Account:
    """Resolve an account within a portfolio the caller's tenant owns, or 404.

    Layers on ``_owned_portfolio`` so a cross-tenant or cross-portfolio account id is
    indistinguishable from a missing one (never leak existence)."""
    account = session.scalars(
        select(models.Account).where(
            models.Account.id == account_id,
            models.Account.portfolio_id == portfolio.id,
        )
    ).first()
    if account is None:
        raise HTTPException(status_code=404, detail="Account not found")
    return account


def _selected_account_ids(
    account_id: list[uuid.UUID] = Query(default=[]),
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> set[uuid.UUID] | None:
    """Resolve the ``?account_id=`` selection (repeatable) into a validated set, or None.

    Absent OR empty → None (whole portfolio; we never pass ``IN ()`` to SQL). Every
    requested id must belong to this portfolio — any unknown/cross-portfolio id 404s as a
    set (never leak which ids exist), mirroring ``_owned_account`` for the single-id path."""
    if not account_id:
        return None
    requested = set(account_id)
    found = set(
        session.scalars(
            select(models.Account.id).where(
                models.Account.portfolio_id == portfolio.id,
                models.Account.id.in_(requested),
            )
        ).all()
    )
    if found != requested:
        raise HTTPException(status_code=404, detail="Account not found")
    return requested


_TAX_TREATMENTS = {"taxable", "tax_deferred", "tax_exempt"}


@router.patch("/{portfolio_id}/accounts/{account_id}", response_model=AccountOut)
def update_account_tags(
    body: AccountTagsIn,
    account: models.Account = Depends(_owned_account),
    session: Session = Depends(get_session),
) -> analytics.AccountInfo:
    """Edit an account's tags (nickname / institution / type / 3-way tax treatment) from
    Settings.

    Only fields present in the request body are changed (omitted = leave as-is). Setting
    ``tax_treatment`` (taxable | tax_deferred | tax_exempt, or null for Auto) is the
    single 3-way control: it **clears any binary ``taxable_override``** so the two can't
    disagree. ``taxable_override`` may still be set directly (kept for back-compat).
    Returns the account with its recomputed ``taxable`` status."""
    fields = body.model_fields_set
    if "nickname" in fields:
        account.nickname = (body.nickname or "").strip() or None
    if "institution" in fields:
        account.institution = (body.institution or "").strip() or None
    if "account_type" in fields:
        account.account_type = (body.account_type or "").strip() or None
    if "tax_treatment" in fields:
        treatment = (body.tax_treatment or "").strip().lower() or None
        if treatment is not None and treatment not in _TAX_TREATMENTS:
            raise HTTPException(
                status_code=422,
                detail="tax_treatment must be one of taxable, tax_deferred, tax_exempt (or null)",
            )
        account.tax_treatment = treatment
        # The 3-way is authoritative — drop any stale binary override so is_taxable reads
        # straight from tax_treatment (taxable → True, tax_deferred/tax_exempt → False).
        account.taxable_override = None
    if "taxable_override" in fields:
        account.taxable_override = body.taxable_override
    session.commit()
    session.refresh(account)
    return analytics.AccountInfo(
        account_id=account.id,
        broker=account.broker,
        external_id=account.external_id,
        name=account.name or "",
        currency=account.currency,
        nickname=account.nickname,
        institution=account.institution,
        account_type=account.account_type,
        tax_treatment=account.tax_treatment,
        taxable=account_meta.is_taxable(account),
    )


class AccountDeleteOut(BaseModel):
    account_id: uuid.UUID
    # The broker:external_id exclusion key now blocking re-import (restore in Settings).
    excluded_key: str


@router.delete("/{portfolio_id}/accounts/{account_id}", response_model=AccountDeleteOut)
def delete_account(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account: models.Account = Depends(_owned_account),
    session: Session = Depends(get_session),
) -> AccountDeleteOut:
    """Delete a connected account and all its data (transactions, positions, NAV
    snapshots), and record its ``broker:external_id`` on the portfolio's exclusion
    list so no future import resurrects it — a broker connection often carries
    accounts the user doesn't track (e.g. emptied siblings), and without the
    exclusion the very next sync would silently re-create the row. Reversible:
    restore the key from Settings, then re-sync.

    Also prunes the id from the saved accounts-panel selection so a stale saved
    filter can't reference a gone account."""
    account_id = account.id
    key = persistence.account_key(account.broker, account.external_id)
    # AccountNavSnapshot has no ORM cascade from Account (and SQLite FK enforcement is
    # off), so its rows are deleted explicitly; transactions/positions cascade via ORM.
    session.execute(
        sa_delete(models.AccountNavSnapshot).where(models.AccountNavSnapshot.account_id == account_id)
    )
    pref = _get_or_create_preferences(session, portfolio)
    keys = {s.strip() for s in (pref.excluded_account_keys or "").split(",") if s.strip()}
    keys.add(key)
    pref.excluded_account_keys = ", ".join(sorted(keys))
    selected = [s.strip() for s in (pref.selected_account_ids or "").split(",") if s.strip()]
    if str(account_id) in selected:
        pref.selected_account_ids = ", ".join(s for s in selected if s != str(account_id)) or None
    session.delete(account)
    session.commit()
    return AccountDeleteOut(account_id=account_id, excluded_key=key)


class ExcludedAccountOut(BaseModel):
    key: str
    broker: str
    external_id: str


class ExcludedAccountsOut(BaseModel):
    excluded: list[ExcludedAccountOut]


@router.get("/{portfolio_id}/accounts/excluded", response_model=ExcludedAccountsOut)
def list_excluded_accounts(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ExcludedAccountsOut:
    """Broker accounts the user deleted — imports skip these keys. Shown in Settings
    so deletion is reversible (restore → next sync re-imports)."""
    keys = persistence.excluded_account_keys(session, portfolio.tenant_id, portfolio.id)
    out = []
    for key in sorted(keys):
        broker, _, external_id = key.partition(":")
        out.append(ExcludedAccountOut(key=key, broker=broker, external_id=external_id))
    return ExcludedAccountsOut(excluded=out)


class RestoreAccountIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: str


@router.post("/{portfolio_id}/accounts/excluded/restore", response_model=ExcludedAccountsOut)
def restore_excluded_account(
    body: RestoreAccountIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ExcludedAccountsOut:
    """Drop one key from the exclusion list — the next sync of its source re-imports
    the account. 404 on an unknown key (nothing to restore)."""
    pref = _get_or_create_preferences(session, portfolio)
    keys = {s.strip() for s in (pref.excluded_account_keys or "").split(",") if s.strip()}
    if body.key not in keys:
        raise HTTPException(status_code=404, detail="No such excluded account")
    keys.discard(body.key)
    pref.excluded_account_keys = ", ".join(sorted(keys)) or None
    session.commit()
    return list_excluded_accounts(portfolio, session)


class AccountSelectionOut(BaseModel):
    account_ids: list[uuid.UUID]


class AccountSelectionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_ids: list[uuid.UUID]


@router.get("/{portfolio_id}/accounts/selection", response_model=AccountSelectionOut)
def get_account_selection(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> AccountSelectionOut:
    """The saved accounts-panel selection (empty = whole portfolio). Ids that no
    longer resolve to an account (deleted since saving) are filtered out, so the
    saved filter degrades to the surviving accounts rather than 404ing pages."""
    pref = session.scalars(
        select(models.InvestorPreferences).where(
            models.InvestorPreferences.tenant_id == portfolio.tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio.id,
        )
    ).first()
    raw = [s.strip() for s in ((pref.selected_account_ids if pref else None) or "").split(",") if s.strip()]
    ids = [uuid.UUID(s) for s in raw]
    if not ids:
        return AccountSelectionOut(account_ids=[])
    alive = set(
        session.scalars(
            select(models.Account.id).where(
                models.Account.portfolio_id == portfolio.id, models.Account.id.in_(ids)
            )
        ).all()
    )
    return AccountSelectionOut(account_ids=[i for i in ids if i in alive])


@router.put("/{portfolio_id}/accounts/selection", response_model=AccountSelectionOut)
def put_account_selection(
    body: AccountSelectionIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> AccountSelectionOut:
    """Save the accounts-panel selection (empty list = whole portfolio, clears the
    saved filter). Every id must belong to this portfolio — unknown ids 404 as a set
    (mirrors ``_selected_account_ids``, never leaks which ids exist)."""
    requested = set(body.account_ids)
    if requested:
        found = set(
            session.scalars(
                select(models.Account.id).where(
                    models.Account.portfolio_id == portfolio.id,
                    models.Account.id.in_(requested),
                )
            ).all()
        )
        if found != requested:
            raise HTTPException(status_code=404, detail="Account not found")
    pref = _get_or_create_preferences(session, portfolio)
    pref.selected_account_ids = ", ".join(sorted(str(i) for i in body.account_ids)) or None
    session.commit()
    return AccountSelectionOut(account_ids=body.account_ids)


# Saved Holdings-table view (metron-ops#114). Valid grouping modes + metric bands — a saved
# value outside these sets is ignored on read (degrades to the default) and rejected on write.
_HOLDINGS_GROUPINGS = {"asset", "classification", "account"}
_HOLDINGS_BANDS = {"Attractiveness", "Valuation", "Fundamentals", "Balance Sheet", "Technicals", "Consensus"}
# Valid instrument-type override values — the set classify_security_type emits (metron-ops#115).
_INSTRUMENT_TYPES = {"cash", "treasury", "cd", "bond", "equity", "etf", "fund", "option", "other"}
# The two valuation regimes (metron-ops#153): settled EOD close vs the live intraday overlay.
_VALUATION_MODES = {"live", "settled"}


class HoldingsViewOut(BaseModel):
    grouping: str | None = None
    # DEPRECATED 2026-07-08: the web no longer hydrates or persists the column preset —
    # Holdings always lands on Overview. Field kept (accepted + returned) for contract
    # stability; the client always PUTs null, which clears any pre-2026-07-08 stored set.
    visible_bands: list[str] | None = None
    combine_by_account: bool | None = None
    hidden_types: list[str] | None = None
    valuation: str | None = None  # "live" | "settled" (metron-ops#153) — null = default


class HoldingsViewIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    grouping: str | None = None
    visible_bands: list[str] | None = None
    combine_by_account: bool | None = None
    hidden_types: list[str] | None = None
    valuation: str | None = None


@router.get("/{portfolio_id}/holdings-view", response_model=HoldingsViewOut)
def get_holdings_view(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> HoldingsViewOut:
    """The saved Holdings-table view (grouping / visible bands / combine). All-null when
    unset → the page applies its defaults. An unrecognized stored grouping/band is dropped
    rather than served, so a renamed band never breaks the page."""
    pref = session.scalars(
        select(models.InvestorPreferences).where(
            models.InvestorPreferences.tenant_id == portfolio.tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio.id,
        )
    ).first()
    if pref is None:
        return HoldingsViewOut()
    grouping = pref.holdings_grouping if pref.holdings_grouping in _HOLDINGS_GROUPINGS else None
    bands_raw = [b.strip() for b in (pref.holdings_visible_bands or "").split(",") if b.strip()]
    bands = [b for b in bands_raw if b in _HOLDINGS_BANDS] or None
    hidden_raw = [t.strip() for t in (pref.holdings_hidden_types or "").split(",") if t.strip()]
    hidden = [t for t in hidden_raw if t in _INSTRUMENT_TYPES] or None
    return HoldingsViewOut(
        grouping=grouping,
        visible_bands=bands,
        combine_by_account=pref.holdings_combine_by_account,
        hidden_types=hidden,
        valuation=pref.holdings_valuation if pref.holdings_valuation in _VALUATION_MODES else None,
    )


@router.put("/{portfolio_id}/holdings-view", response_model=HoldingsViewOut)
def put_holdings_view(
    body: HoldingsViewIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> HoldingsViewOut:
    """Save the Holdings-table view. Each field is independently nullable — null clears that
    facet back to the default. Validates the grouping mode + band names so only known view
    state is persisted."""
    if body.grouping is not None and body.grouping not in _HOLDINGS_GROUPINGS:
        raise HTTPException(status_code=422, detail="Unknown grouping")
    if body.visible_bands is not None and any(b not in _HOLDINGS_BANDS for b in body.visible_bands):
        raise HTTPException(status_code=422, detail="Unknown metric band")
    if body.valuation is not None and body.valuation not in _VALUATION_MODES:
        raise HTTPException(status_code=422, detail="Unknown valuation mode")
    # Hidden types are filtered to known values rather than rejected — an unrecognized held
    # type (a raw security_type key) simply isn't persisted, never a 422 on a best-effort save.
    hidden = [t for t in (body.hidden_types or []) if t in _INSTRUMENT_TYPES]
    pref = _get_or_create_preferences(session, portfolio)
    pref.holdings_grouping = body.grouping
    pref.holdings_visible_bands = ", ".join(body.visible_bands) if body.visible_bands else None
    pref.holdings_combine_by_account = body.combine_by_account
    pref.holdings_hidden_types = ", ".join(hidden) if hidden else None
    pref.holdings_valuation = body.valuation
    session.commit()
    return HoldingsViewOut(
        grouping=body.grouping,
        visible_bands=body.visible_bands,
        combine_by_account=body.combine_by_account,
        hidden_types=hidden or None,
        valuation=body.valuation,
    )


def _summarize(
    snapshot: ConnectorSnapshot,
    persisted: persistence.PersistResult,
    *,
    parsed: int,
    skipped: int,
    errors: Sequence[SkippedRecord],
) -> ImportOut:
    """Build the import summary from a persisted snapshot — one shape for every source."""
    return ImportOut(
        source=snapshot.source,
        rows_parsed=parsed,
        rows_skipped=skipped,
        accounts_created=persisted.accounts_created,
        securities_created=persisted.securities_created,
        transactions_inserted=persisted.transactions_inserted,
        transactions_skipped=persisted.transactions_skipped,
        transactions_retyped=persisted.transactions_retyped,
        positions_imported=persisted.positions_imported,
        errors=[SkipOut(ref=e.ref, reason=e.reason) for e in errors[:_MAX_ERROR_DETAIL]],
        data_quality_findings=[f.render() for f in persisted.data_quality_findings[:_MAX_ERROR_DETAIL]],
    )


def _persist_and_summarize(
    session: Session, portfolio: models.Portfolio, result: FileImportResult
) -> ImportOut:
    """Persist a parsed file through the shared bridge and build the import summary.

    One path for every file type — securities upsert, accounts upsert, transactions
    unioned by source_key (idempotent re-upload)."""
    persisted = persistence.persist_snapshot(
        session, tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id, snapshot=result.snapshot
    )
    return _summarize(result.snapshot, persisted, parsed=result.parsed, skipped=result.skipped, errors=result.errors)


@router.post("/{portfolio_id}/import/csv", response_model=ImportOut)
async def import_csv(
    file: UploadFile = File(...),
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ImportOut:
    """Ingest a broker transactions CSV into this portfolio.

    Parses with the header-flexible canonical importer, then persists through the
    shared bridge. Un-importable rows are reported, not fatal; a structurally invalid
    file (missing date/type column) returns 422.
    """
    raw = await file.read()
    try:
        text = raw.decode("utf-8-sig")  # tolerate a BOM from spreadsheet exports
    except UnicodeDecodeError as e:
        raise HTTPException(status_code=422, detail=f"CSV must be UTF-8 text: {e}") from e
    try:
        result = parse_transactions_csv(text)
    except FileImportError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    return _persist_and_summarize(session, portfolio, result)


@router.post("/{portfolio_id}/import/ofx", response_model=ImportOut)
async def import_ofx(
    file: UploadFile = File(...),
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ImportOut:
    """Ingest a broker OFX/QFX download into this portfolio.

    Parses the investment statement (ofxtools) into the same canonical snapshot as
    CSV and persists through the same bridge. Unsupported individual transactions are
    reported, not fatal; a file with no parseable investment statement returns 422.
    """
    raw = await file.read()
    try:
        result = parse_ofx(raw)  # ofxtools reads the OFX header's own encoding from bytes
    except FileImportError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    return _persist_and_summarize(session, portfolio, result)


class ManualPositionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ticker: str
    quantity: float
    cost_basis: float  # TOTAL cost basis for the position (not per-share)
    trade_date: date | None = None  # defaults to today when omitted
    currency: str = "USD"


@router.post("/{portfolio_id}/positions/manual", response_model=ImportOut)
def add_manual_position(
    body: ManualPositionIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ImportOut:
    """Add one manually-entered stock/ETF position — the no-brokerage,
    no-file path (metron-ops#187) alongside CSV/OFX/Flex/SnapTrade.

    Synthesizes a single-row ``ConnectorSnapshot`` (one synthetic BUY activity)
    the same shape ``import/csv`` produces for a parsed BUY row, and persists it
    through the identical ``persistence.persist_snapshot`` bridge — no parallel
    ingestion path. The backing account is created with ``broker="manual"``
    (shared across a portfolio's manual entries, like CSV's single "CSV"
    account), so it's visibly distinguishable from synced/imported accounts
    wherever account source already surfaces. Positions are ledger-derived at
    read time, same as CSV/OFX — never written to the positions table directly.

    Stocks/ETFs only (held-away assets are out of scope — see the issue). A bad
    ticker or non-positive quantity returns 422; nothing is partially persisted
    on a validation failure.
    """
    try:
        snapshot = build_manual_snapshot(
            ManualPosition(
                ticker=body.ticker,
                quantity=body.quantity,
                cost_basis=body.cost_basis,
                trade_date=body.trade_date,
                currency=body.currency,
            )
        )
    except ManualEntryError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    persisted = persistence.persist_snapshot(
        session, tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id, snapshot=snapshot
    )
    return _summarize(snapshot, persisted, parsed=1, skipped=0, errors=[])


@router.post("/{portfolio_id}/import/flex", response_model=ImportOut)
def import_flex(
    body: FlexImportIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ImportOut:
    """Sync an IBKR Activity Flex Query into this portfolio (BYO-token).

    The user supplies their own Flex token + query id; we fetch the statement once and
    persist it through the shared bridge — broker-reported **positions** land in the
    positions table, cash transactions (dividends/interest/fees) in transactions.
    Stateless by design: the token is used for this one fetch and **never stored**
    (no per-tenant credential at rest), and the raw statement is not cached to local
    disk (``persist_bronze=False``). A Flex/network failure returns 502.
    """
    return _run_flex_import(session, portfolio, body.token, body.query_id)


def _run_flex_import(session: Session, portfolio: models.Portfolio, token: str, query_id: str) -> ImportOut:
    """Fetch + persist one IBKR Flex statement — the shared body of the BYO-token import
    and the stored-credential sync. 502 on a Flex/network failure (always with a reason)."""
    connector = IbkrFlexConnector(token, query_id, persist_bronze=False)
    snapshot = connector.sync()
    if snapshot.error:
        raise HTTPException(status_code=502, detail=f"IBKR Flex fetch failed: {snapshot.error}")
    persisted = persistence.persist_snapshot(
        session, tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id, snapshot=snapshot
    )
    return _summarize(snapshot, persisted, parsed=len(snapshot.activities), skipped=0, errors=[])


@router.post("/{portfolio_id}/sync/flex", response_model=ImportOut)
def sync_flex(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ImportOut:
    """Sync IBKR Flex from the deployment's STORED token + query id (metron-ops#82) — the
    one-click counterpart to ``/import/flex`` (no paste). Mirrors the server-side SnapTrade
    sync: single-operator owner build only. 404 when no stored Flex credentials are
    configured (the UI then shows the BYO-token form instead)."""
    if not (settings.flex_token and settings.flex_query_id):
        raise HTTPException(status_code=404, detail="No stored IBKR Flex credentials on this deployment.")
    return _run_flex_import(session, portfolio, settings.flex_token, settings.flex_query_id)


def _snaptrade_reader_or_error() -> SnapTradeReader:
    """Gate + construct the personal SnapTrade reader, shared by every SnapTrade route.

    The SnapTrade connection is **server-side** — one operator SnapTrade user + linked
    brokerages from the ``SNAPTRADE_*`` env. Because that credential is shared by the
    whole process, every SnapTrade surface is gated behind ``snaptrade_personal``
    (single-operator mode) and 404s when off, so a multi-tenant deploy can never let
    one tenant reach another's brokerage data. M2's per-user connection-portal flow is
    the multi-tenant replacement, not this. 503 when env creds are missing."""
    if not settings.snaptrade_personal:
        raise HTTPException(status_code=404, detail="SnapTrade sync is not enabled on this deployment.")
    try:
        return SnapTradeReader.from_env()
    except KeyError as e:
        raise HTTPException(status_code=503, detail=f"SnapTrade not configured — missing {e}.") from e


def _get_or_create_preferences(session: Session, portfolio: models.Portfolio) -> models.InvestorPreferences:
    pref = session.scalars(
        select(models.InvestorPreferences).where(
            models.InvestorPreferences.tenant_id == portfolio.tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio.id,
        )
    ).first()
    if pref is None:
        pref = models.InvestorPreferences(tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id)
        session.add(pref)
    return pref


def _snaptrade_excluded_ids(session: Session, portfolio: models.Portfolio) -> set[str]:
    """Authorization ids of connections this portfolio's SnapTrade sync skips.

    Linked = synced by default; exclusion is the rare opt-out for a broker sourced
    elsewhere (e.g. IBKR via Flex — syncing it from SnapTrade too would double-count).
    Keyed by the connection's stable authorization id — never by institution-name
    matching, which proved fragile (SnapTrade reports "E-Trade" on accounts but
    "E*Trade" on the connection). Shared with the automated ``broker_sync`` re-sync
    via ``persistence.snaptrade_excluded_ids``."""
    return persistence.snaptrade_excluded_ids(session, portfolio.tenant_id, portfolio.id)


@router.post("/{portfolio_id}/import/snaptrade", response_model=ImportOut)
def import_snaptrade(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> ImportOut:
    """Sync the operator's linked SnapTrade brokerages into this portfolio.

    Imports every account of every linked connection, minus connections the
    portfolio has explicitly excluded (see ``_snaptrade_excluded_ids``).

    404 when personal mode is off / 503 unconfigured (see
    ``_snaptrade_reader_or_error``); 502 on a SnapTrade/network failure — always
    with a reason, never a silent blank.
    """
    reader = _snaptrade_reader_or_error()
    snapshot = SnapTradeConnector(reader).sync()
    if snapshot.error:
        raise HTTPException(status_code=502, detail=f"SnapTrade sync failed: {snapshot.error}")
    excluded_ids = _snaptrade_excluded_ids(session, portfolio)
    if excluded_ids:
        # The snapshot's accounts don't carry the authorization id, so map account
        # numbers to connections via the reader and drop the excluded ones.
        try:
            accounts = reader.get_accounts()
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"SnapTrade accounts fetch failed: {e}") from e
        excluded_numbers = {
            a.get("number") for a in accounts if a.get("brokerage_authorization") in excluded_ids
        }
        snapshot.accounts = [a for a in snapshot.accounts if a.number not in excluded_numbers]
        snapshot.holdings = [h for h in snapshot.holdings if h.account_number not in excluded_numbers]
        snapshot.activities = [a for a in snapshot.activities if a.account_number not in excluded_numbers]
    persisted = persistence.persist_snapshot(
        session, tenant_id=portfolio.tenant_id, portfolio_id=portfolio.id, snapshot=snapshot
    )
    return _summarize(snapshot, persisted, parsed=len(snapshot.activities), skipped=0, errors=[])


class SnapTradeConnectionOut(BaseModel):
    id: str
    brokerage: str
    disabled: bool = False
    n_accounts: int = 0
    # True when this portfolio's sync skips the connection (opt-out, default synced).
    excluded: bool = False


class SnapTradeConnectionsOut(BaseModel):
    connections: list[SnapTradeConnectionOut]
    # Imported SnapTrade accounts in this portfolio's DB. Zero while connections exist =
    # "linked but never synced" — the gap the UI nudges the user to close (metron-ops#21).
    n_synced_accounts: int = 0


class SnapTradeConnectIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Optional SnapTrade broker slug to deep-link the portal straight to one
    # brokerage's login (e.g. "ETRADE"); omitted = the portal's brokerage picker.
    broker: str | None = None
    # Optional existing authorization id: opens the portal straight into
    # re-authenticating that connection (repairs a disabled one, no new slot).
    reconnect: str | None = None


class SnapTradeConnectUrlOut(BaseModel):
    redirect_uri: str


@router.get("/{portfolio_id}/snaptrade/connections", response_model=SnapTradeConnectionsOut)
def list_snaptrade_connections(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> SnapTradeConnectionsOut:
    """The operator's linked SnapTrade brokerage connections, with account counts and
    whether this portfolio's sync excludes each (linked = synced by default).

    Same gating/error contract as the sync (404 flag-off / 503 unconfigured / 502
    upstream failure with a reason)."""
    reader = _snaptrade_reader_or_error()
    try:
        connections = reader.get_connections()
        accounts = reader.get_accounts()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"SnapTrade connections fetch failed: {e}") from e
    excluded_ids = _snaptrade_excluded_ids(session, portfolio)
    out = [
        SnapTradeConnectionOut(
            id=c["id"],
            brokerage=c["brokerage"],
            disabled=c["disabled"],
            n_accounts=sum(1 for a in accounts if a.get("brokerage_authorization") == c["id"]),
            excluded=c["id"] in excluded_ids,
        )
        for c in connections
    ]
    # Count SnapTrade-sourced accounts already imported into this portfolio — lets the UI
    # spot a "linked but never synced" state (metron-ops#21).
    n_synced = session.scalar(
        select(func.count())
        .select_from(models.Account)
        .where(
            models.Account.tenant_id == portfolio.tenant_id,
            models.Account.portfolio_id == portfolio.id,
            models.Account.broker.like("snaptrade%"),
        )
    )
    return SnapTradeConnectionsOut(connections=out, n_synced_accounts=int(n_synced or 0))


@router.post("/{portfolio_id}/snaptrade/connect", response_model=SnapTradeConnectUrlOut)
def snaptrade_connect_url(
    body: SnapTradeConnectIn | None = None,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
) -> SnapTradeConnectUrlOut:
    """A short-lived SnapTrade connection-portal URL for the operator user.

    Opening it is how a NEW brokerage (E*TRADE, Schwab, …) gets linked or a broken
    connection repaired (``reconnect`` = authorization id) — SnapTrade hosts the
    brokerage login; no credentials touch Metron. Connections are created read-only.
    Same gating/error contract as the sync (404 flag-off / 503 unconfigured / 502
    upstream failure with a reason)."""
    reader = _snaptrade_reader_or_error()
    try:
        url = reader.get_login_url(
            broker=(body.broker if body else None),
            reconnect=(body.reconnect if body else None),
        )
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"SnapTrade connect-link failed: {e}") from e
    return SnapTradeConnectUrlOut(redirect_uri=url)


class SnapTradeRemoveOut(BaseModel):
    removed: str


@router.delete("/{portfolio_id}/snaptrade/connections/{authorization_id}", response_model=SnapTradeRemoveOut)
def remove_snaptrade_connection(
    authorization_id: str,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> SnapTradeRemoveOut:
    """Permanently delete a brokerage connection at SnapTrade (frees a plan slot).

    Irreversible at SnapTrade's side — the connection's accounts stop refreshing and
    re-linking later creates a brand-new connection through the portal. Data already
    persisted in Metron's DB is untouched. The UI confirms before calling this.
    Same gating/error contract as the sync (404 flag-off / 503 unconfigured / 502
    upstream failure with a reason)."""
    reader = _snaptrade_reader_or_error()
    try:
        reader.remove_connection(authorization_id)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"SnapTrade connection removal failed: {e}") from e
    # A removed connection can't linger in the exclusion set (a re-link gets a new id).
    if authorization_id in _snaptrade_excluded_ids(session, portfolio):
        _set_connection_excluded(session, portfolio, authorization_id, excluded=False)
    return SnapTradeRemoveOut(removed=authorization_id)


class SnapTradeExclusionOut(BaseModel):
    id: str
    excluded: bool


def _set_connection_excluded(
    session: Session, portfolio: models.Portfolio, authorization_id: str, excluded: bool
) -> SnapTradeExclusionOut:
    """Persist a connection's sync opt-out on the portfolio's preferences row.

    Keyed by the stable authorization id — exact, no name matching. Idempotent."""
    if not settings.snaptrade_personal:
        raise HTTPException(status_code=404, detail="SnapTrade sync is not enabled on this deployment.")
    ids = _snaptrade_excluded_ids(session, portfolio)
    if excluded:
        ids.add(authorization_id)
    else:
        ids.discard(authorization_id)
    pref = _get_or_create_preferences(session, portfolio)
    pref.snaptrade_excluded_connections = ", ".join(sorted(ids)) or None
    session.commit()
    return SnapTradeExclusionOut(id=authorization_id, excluded=excluded)


@router.post(
    "/{portfolio_id}/snaptrade/connections/{authorization_id}/exclude",
    response_model=SnapTradeExclusionOut,
)
def exclude_snaptrade_connection(
    authorization_id: str,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> SnapTradeExclusionOut:
    """Opt this connection out of the portfolio's SnapTrade sync.

    For a broker sourced elsewhere (e.g. IBKR via Flex) — syncing it from SnapTrade
    too would double-count. Future syncs skip its accounts; already-imported data
    stays. No SnapTrade call is made; this is pure local preference."""
    return _set_connection_excluded(session, portfolio, authorization_id, excluded=True)


@router.post(
    "/{portfolio_id}/snaptrade/connections/{authorization_id}/include",
    response_model=SnapTradeExclusionOut,
)
def include_snaptrade_connection(
    authorization_id: str,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> SnapTradeExclusionOut:
    """Undo a connection's sync opt-out (linked connections sync by default)."""
    return _set_connection_excluded(session, portfolio, authorization_id, excluded=False)


@router.post("/{portfolio_id}/prices/refresh", response_model=PriceRefreshOut)
def refresh_prices(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
    x_preview_feed: str | None = Header(default=None),
) -> PriceRefreshOut:
    """Refresh the EOD price cache for this portfolio's currently-held tickers.

    Fetches the latest close per held ticker from the S3 data-spine (whose closes are
    yfinance-derived upstream) into the global ``price_bars`` cache, after which holdings/
    summary report market value + unrealized P&L. **Feed-gated (metron-ops#52): the beta
    tier values holdings from BROKER prices only and may not pull spine-sourced data — this
    endpoint 403s when the feed entitlement is off.** Idempotent; unpriceable tickers stay
    cost-basis-only."""
    _require_external_market_data(x_preview_feed)
    held = analytics.holdings(session, portfolio.tenant_id, portfolio.id)
    symbols = [h.ticker for h in held if h.ticker]
    ccy_by_ticker = {h.ticker: h.currency for h in held if h.ticker}
    updated = price_service.refresh_latest_prices(session, symbols, currency_by_symbol=ccy_by_ticker)
    # Refresh FX for every non-base currency held, so foreign positions convert into the
    # base-currency NAV/market value instead of being dropped from the totals.
    base = portfolio.base_currency or "USD"
    currencies = sorted({h.currency for h in held if h.currency and h.currency != base})
    if currencies:
        fx_service.refresh_fx_rates(session, currencies, base=base)
    # Backfill FX *history* over the portfolio's foreign-transaction span so realized
    # gains + dividends convert at their as-of-date rate (not today's).
    txn_ccys, earliest = analytics.foreign_transaction_currencies(session, portfolio.tenant_id, portfolio.id, base=base)
    if txn_ccys and earliest is not None:
        fx_service.backfill_fx_rates(session, txn_ccys, earliest, date.today(), base=base)
    # Record today's NAV snapshot off the freshly-cached prices (the forward-recorded
    # performance series). None when nothing could be priced. (The heavier NAV-history
    # reconstruct + Risk/Attribution backfills run in the daily job and behind the
    # Performance "Build history" / Risk+Attribution "Compute" buttons — kept off this
    # interactive path so a refresh click stays fast.)
    snap = performance.record_snapshot(session, portfolio.tenant_id, portfolio.id, today=date.today())
    # Per-account NAV snapshots too (additive; starts the per-account history). Cheap —
    # reuses the just-cached prices via one grouped valuation.
    performance.record_account_snapshots(session, portfolio.tenant_id, portfolio.id, today=date.today())
    return PriceRefreshOut(symbols_requested=len(symbols), prices_updated=updated, snapshot_recorded=snap is not None)


@router.get("/{portfolio_id}/holdings", response_model=list[HoldingOut])
def get_holdings(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    by_account: bool = False,
    valuation: str = "settled",
    session: Session = Depends(get_session),
) -> list[analytics.Holding]:
    # Valued when a cached close exists for the ticker; cost-basis-only otherwise.
    # ``?account_id=`` (repeatable) scopes to the selected accounts; absent = all.
    # ``?by_account=1`` returns the UNCOMBINED view — one row per (account, ticker), each
    # tagged with account_id/account_label (metron-ops#114); default consolidates per ticker.
    # ``?valuation=`` selects the regime (metron-ops#153): DEFAULT "settled" — official EOD
    # close, no intraday anywhere. "live" is the explicit per-request opt-in for the Holdings
    # live mode: positions revalue from the ~15-min-delayed intraday overlay (metron-ops#79),
    # still subordinate to feed entitlement + the user's intraday toggle. The conservative
    # default means a consumer that doesn't ask never gets a live-moving value.
    if valuation not in _VALUATION_MODES:
        raise HTTPException(status_code=422, detail="valuation must be 'live' or 'settled'")
    live_mode = valuation == "live"
    prices, meta = (
        intraday.for_portfolio(
            session, portfolio.tenant_id, portfolio.id, feed_entitled=settings.feed_entitled, account_ids=account_ids
        )
        if live_mode
        else (None, intraday.IntradayMeta(applied=False, reason="settled"))
    )
    held = (
        analytics.valued_holdings_by_account_flat(
            session, portfolio.tenant_id, portfolio.id, account_ids=account_ids, prices=prices
        )
        if by_account
        else analytics.valued_holdings(
            session, portfolio.tenant_id, portfolio.id, account_ids=account_ids, prices=prices
        )
    )
    # Late-striking-fund same-day ESTIMATE flag (metron-ops#112 mechanism B): a held ticker
    # whose live price was synthesized from a tracking-proxy ETF (not a real intraday quote)
    # is flagged so the UI can label it clearly, rather than silently look like a real quote.
    if meta.estimated_tickers:
        for h in held:
            if h.ticker in meta.estimated_tickers:
                h.is_estimated = True
    # Per-security Day / YTD / LTM returns for the Holdings table (metron-ops#87). Session
    # day legs are live-quote-derived → live mode only; settled mode keeps YTD/LTM (close-fed).
    held = security_perf.enrich_holdings(
        session, portfolio.tenant_id, portfolio.id, held,
        as_of=date.today(), feed_entitled=settings.feed_entitled, account_ids=account_ids,
        day_legs=live_mode,
    )
    # GICS sector + country of domicile for the table columns + the performers/geo
    # section. Both are cached reference data from the data spine; ensure_* only sources
    # the still-NULL gaps (idempotent — no network once a symbol is classified).
    tickers = [h.ticker for h in held]
    sectors_service.ensure_sectors(session, tickers)
    countries_service.ensure_countries(session, tickers)
    sector_of = sectors_service.sectors_by_symbol(session, tickers)
    country_of = countries_service.countries_by_symbol(session, tickers)
    # Tenant-set overrides win over the spine-resolved value — they fill the gaps the source
    # couldn't classify (and correct any it got wrong) without mutating the shared securities
    # reference row.
    overrides = classifications_service.overrides_by_symbol(session, portfolio.tenant_id, tickers)
    for h in held:
        ov = overrides.get(h.ticker)
        h.sector = (ov.sector if ov and ov.sector else None) or sector_of.get(h.ticker)
        h.country = (ov.country if ov and ov.country else None) or country_of.get(h.ticker)
        # Type override (metron-ops#115) — corrects a misclassified instrument type; falls
        # back to the classify_security_type result already stamped on the holding.
        if ov and ov.instrument_type:
            h.security_type = ov.instrument_type
    # Valuation / fundamentals / technicals columns (Holdings metrics) — feed-gated, same as
    # the Day legs above: yfinance-derived spine artifacts (licensed) populate only on a
    # feed-entitled build; off-feed each metric stays None and the table shows "—".
    if settings.feed_entitled:
        metrics_enrichment.enrich_metrics(session, held)
    holding_period.stamp(session, portfolio.tenant_id, portfolio.id, held, account_ids=account_ids)
    return held


@router.get("/{portfolio_id}/deploy-cash", response_model=DeployCashPlanOut)
def get_deploy_cash(
    amount: float = Query(..., gt=0, description="Cash to deploy, in the portfolio's base currency."),
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> deploy_cash.DeployCashPlan:
    """"If I have $x to spend today, what should I spend it on?" — a ranking of the
    portfolio's holdings-union-watchlist candidates under the declared position/sector/line
    limits (metron-ops#300, Brian ruling 2026-09-14).

    Owner (feed-entitled) build only. The no-feed beta gets a **404**, not an empty plan:
    the whole surface is yfinance-derived (the technical rating and the intraday overlay),
    so the beta must not learn the panel exists, exactly like every other spine-fed surface
    (metron-ops#52). 404 rather than 403 because the beta's answer is "there is no such
    page here", which is also what the web nav renders.

    Whole-portfolio by design — no ``?account_id=`` scoping. A position-weight limit means
    nothing against a subset of the book, and deploying cash is a whole-book decision.
    """
    if not settings.feed_entitled:
        raise HTTPException(status_code=404, detail="Not found")
    return deploy_cash.recommend(
        session, portfolio.tenant_id, portfolio.id, amount,
        as_of=date.today(), feed_entitled=settings.feed_entitled,
    )


@router.get("/{portfolio_id}/valuation-medians", response_model=ValuationMediansOut)
def get_valuation_medians(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> ValuationMediansOut:
    """SP1500-broad sector & country median multiples, restricted to the sectors/countries
    the portfolio actually holds — the peer benchmark for the Holdings "by sector → country"
    median bands. Feed-gated (yfinance-derived spine): empty off a feed-entitled build."""
    if not settings.feed_entitled:
        return ValuationMediansOut()
    held = analytics.valued_holdings(session, portfolio.tenant_id, portfolio.id, account_ids=account_ids)
    tickers = [h.ticker for h in held]
    # Resolve each holding's sector/country exactly as get_holdings does (overrides win), so
    # the band keys match the rows' grouping.
    sectors_service.ensure_sectors(session, tickers)
    countries_service.ensure_countries(session, tickers)
    sector_of = sectors_service.sectors_by_symbol(session, tickers)
    country_of = countries_service.countries_by_symbol(session, tickers)
    overrides = classifications_service.overrides_by_symbol(session, portfolio.tenant_id, tickers)
    present_sectors, present_countries = set(), set()
    for h in held:
        ov = overrides.get(h.ticker)
        s = (ov.sector if ov and ov.sector else None) or sector_of.get(h.ticker)
        c = (ov.country if ov and ov.country else None) or country_of.get(h.ticker)
        if s:
            present_sectors.add(s)
        if c:
            present_countries.add(c)
    snap = valuation_medians_service.load_valuation_medians()
    return ValuationMediansOut(
        as_of=snap.as_of,
        by_sector={k: v for k, v in snap.by_sector.items() if k in present_sectors},
        by_country={k: v for k, v in snap.by_country.items() if k in present_countries},
        input_source=lineage(snap.input_source),
        stale_reason=snap.stale_reason,
        universe_reason=snap.universe_reason,
    )


def _taxable_scoped(
    session: Session, portfolio: models.Portfolio, account_ids: set[uuid.UUID] | None, taxable_only: bool
) -> set[uuid.UUID] | None:
    """Narrow the account scope to TAXABLE accounts when ``taxable_only`` (metron-ops#48).
    Tax-advantaged accounts (IRA / 401(k) / Roth) generate no taxable income or gains, so
    the Tax/Activity views default to taxable accounts. Intersects the current selection
    with the taxable set (or returns the full taxable set when nothing is selected)."""
    if not taxable_only:
        return account_ids
    taxable = account_meta.taxable_account_ids(session, portfolio.tenant_id, portfolio.id)
    return (account_ids & taxable) if account_ids is not None else taxable


@router.get("/{portfolio_id}/transactions", response_model=list[TransactionOut])
def get_transactions(
    taxable_only: bool = False,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> list[analytics.TransactionRow]:
    """Transaction ledger. ``taxable_only`` restricts to taxable accounts (the Activity
    view's default — most users only care about taxable events)."""
    account_ids = _taxable_scoped(session, portfolio, account_ids, taxable_only)
    return analytics.transactions(session, portfolio.tenant_id, portfolio.id, account_ids=account_ids)


@router.get("/{portfolio_id}/realized", response_model=list[RealizedOut])
def get_realized(
    taxable_only: bool = False,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> list[analytics.RealizedLot]:
    """Closed lots. ``taxable_only`` restricts to taxable accounts (a realized gain in an
    IRA/401(k)/Roth is never taxed)."""
    account_ids = _taxable_scoped(session, portfolio, account_ids, taxable_only)
    return analytics.realized(session, portfolio.tenant_id, portfolio.id, account_ids=account_ids)


@router.get("/{portfolio_id}/realized-lots-export")
def get_realized_lots_export(
    year: int,
    response: Response,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> dict:
    """Realized-lots export for ``year`` conforming to the telos ``realized_lots`` contract
    v1.0.0 (metron-ops#127) — one Form 8949 row per closed lot, TAXABLE accounts only, for
    the given calendar year. Payload: ``{schema_version: "1.0.0", lots: [...]}``, the shape
    telos ``engine.reconcile_lots`` (telos#6) consumes. Always taxable-only (a gain in a
    tax-advantaged account is never a taxable disposal), so no ``taxable_only`` toggle. See
    ``analytics.realized_lots_export`` — a pure projection of the existing Realized-YTD lots,
    not a re-computation.

    The contract cannot express an unknown cost basis or term, so a closed lot whose basis or
    original acquisition date is unknown (shares received in kind) is NOT in ``lots``; the
    count is in the ``X-Unmeasurable-Lots`` header (0 when every lot is exported)."""
    payload, unmeasurable = analytics.realized_lots_export_with_unknown(
        session, portfolio.tenant_id, portfolio.id, year
    )
    response.headers["X-Unmeasurable-Lots"] = str(len(unmeasurable))
    return payload


@router.get("/{portfolio_id}/income", response_model=list[IncomeOut])
def get_income(
    taxable_only: bool = False,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> list:
    """Per-year realized income (cap gains ST/LT + dividends + interest + tax-deferred
    distributions), newest first. ``taxable_only`` restricts the gains/dividends/interest
    to taxable accounts (the Tax view's default); tax-deferred WITHDRAWALS within scope
    are surfaced as their own taxable **distributions** column regardless (metron-ops#62 —
    "Trad IRA is still taxable for retirees")."""
    scoped = _taxable_scoped(session, portfolio, account_ids, taxable_only)
    # Distributions are sourced from tax-deferred accounts (which taxable_only excludes),
    # intersected with the panel selection so the scope still honors what's selected.
    deferred = account_meta.tax_deferred_account_ids(session, portfolio.tenant_id, portfolio.id)
    if account_ids is not None:
        deferred &= account_ids
    return analytics.income(
        session, portfolio.tenant_id, portfolio.id, account_ids=scoped, distribution_account_ids=deferred
    )


@router.get("/{portfolio_id}/accounts", response_model=list[AccountOut])
def get_accounts(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> list[analytics.AccountInfo]:
    # Always lists ALL accounts (this is the selector itself) with per-account valuation.
    # Every account valued ONCE; the panel rows, the YTD/LTM series and the Day legs all read
    # it (each used to value the whole portfolio again).
    held = analytics.valued_holdings_by_account(session, portfolio.tenant_id, portfolio.id)
    accts = analytics.accounts(session, portfolio.tenant_id, portfolio.id, held_by_account=held)
    # Per-account Day / YTD / LTM rollups (metron-ops#87) — YTD/LTM from each account's
    # reconstructed NAV series, Day legs from the intraday spine (owner build).
    returns = performance.account_period_returns(
        session, portfolio.tenant_id, portfolio.id, today=date.today(), feed_entitled=settings.feed_entitled,
        held_by_account=held,
    )
    for a in accts:
        r = returns.get(a.account_id)
        if r is None:
            continue
        a.overnight_pct, a.intraday_pct, a.day_pct = r.overnight_pct, r.intraday_pct, r.day_pct
        a.day_band_pct = r.day_band_pct
        a.ytd_pct, a.ltm_pct = r.ytd_pct, r.ltm_pct
    return accts


@router.get("/{portfolio_id}/accounts/meta", response_model=list[AccountMetaOut])
def get_accounts_meta(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> list[analytics.AccountMeta]:
    """Cacheable selector metadata only — account_id/broker/name/nickname/tax flags,
    no live valuation (metron-ops#91 Part 2, operator decision 2026-07-08). Callers that
    need per-account market_value/day_pct must use `GET /accounts` (still no-store);
    this endpoint is the slim, short-TTL-cacheable read for consumers (e.g. the Settings
    account-tag table) that only need the metadata.

    Registered BEFORE the dynamic `/accounts/{account_id}` route below so "meta" is
    never captured as an account_id path param."""
    return analytics.accounts_meta(session, portfolio.tenant_id, portfolio.id)


@router.get("/{portfolio_id}/performance", response_model=PerformanceOut)
def get_performance(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    basis: Literal["holdings_sleeve", "account"] = Query(default="holdings_sleeve"),
) -> PerformanceOut:
    """Time-weighted + cumulative return over the recorded NAV snapshot series.

    History builds forward as prices are refreshed; metrics are null until ≥2
    snapshots exist (never a fabricated number). A non-empty ``account_id`` selection
    scopes the series to those accounts' own forward-recorded NAV history (metron-ops#9 —
    per-account NAV can't be reconstructed, so it accrues forward only).

    The top-level fields are the holdings sleeve, unchanged. ``?basis=account`` adds the
    opt-in ``account_basis`` block (metron-ops#371): ``account_performance.v1`` per account
    in the selection and for the selection as one book, with its declared conventions. The
    two bases are never blended."""
    result = performance.performance(session, portfolio.tenant_id, portfolio.id, account_ids=account_ids)
    # Layer-2 invariant checks (metron-ops#217) — run against every served
    # response; violations log at WARNING for CloudWatch observability.
    if result.points:
        _inv.run_invariants(checks=[
            ("nav_continuity", _inv.check_nav_continuity(nav_points=result.points)),
            ("twr_chain_link", _inv.check_twr_chain_link(
                cumulative_return=result.cumulative_return, twr=result.twr,
            )),
        ])
    out = PerformanceOut.model_validate(result)
    if basis == "account":
        out.account_basis = AccountBasisOut.model_validate(
            account_basis.account_basis_performance(
                session, portfolio.tenant_id, portfolio.id, account_ids=account_ids
            )
        )
    return out


@router.post("/{portfolio_id}/performance/reconstruct", response_model=PerformanceOut)
def reconstruct_performance(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
    x_preview_feed: str | None = Header(default=None),
) -> performance.PerformanceSummary:
    """Seed NAV history from past prices — backfill daily closes (S3 data-spine, yfinance-
    derived upstream) over the ledger span and value the portfolio at each valuation date.
    **Feed-gated (metron-ops#52): 403s for the beta tier (broker-only); NAV history accrues
    forward from broker valuations instead.** Returns the now-populated performance summary."""
    _require_external_market_data(x_preview_feed)
    performance.reconstruct_snapshots(session, portfolio.tenant_id, portfolio.id, today=date.today())
    return performance.performance(session, portfolio.tenant_id, portfolio.id)


class BenchmarkReturnOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    symbol: str
    label: str
    ret: float | None
    alpha: float | None
    start_close: float | None = None
    end_close: float | None = None


class TileDayOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    when: date
    prev_nav: float
    nav: float
    flow: float
    ret: float


class TileBasisOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    start_nav: float
    end_nav: float
    net_flows: float
    steps: int
    estimated_points: int
    largest_days: list[TileDayOut] = []
    suspect_days: list[TileDayOut] = []


class PeriodTileOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    period: str
    label: str
    start_date: date | None
    end_date: date | None
    gain: float | None
    twr: float | None
    mwr: float | None = None
    benchmarks: list[BenchmarkReturnOut] = []
    note: str | None = None  # honest empty-state reason (e.g. TODAY "as of <prior date>")
    basis: TileBasisOut | None = None  # the inputs behind the figures (Brian 2026-11-04)


class PeriodTilesOut(BaseModel):
    tiles: list[PeriodTileOut] = []
    benchmarks_available: bool = False  # benchmark comparison is feed-gated (Pro)
    last_date: date | None = None


@router.get("/{portfolio_id}/performance/tiles", response_model=PeriodTilesOut)
def get_performance_tiles(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_feed: str | None = Header(default=None),
) -> performance.PeriodTilesResult:
    """Overview hero tiles (metron-ops#83): aggregate holdings performance over Today / YTD
    / LTM as $ gain + %TWR, plus per-benchmark return and alpha.

    SETTLED BY CONSTRUCTION (metron-ops#154): every tile — TODAY included — is a
    snapshot-to-snapshot close window. The live-intraday TODAY variant (metron-ops#95) was
    retired: it mixed a covered-only numerator with a full-portfolio denominator, silently
    diluting the shown %TWR under partial quote coverage. Live session detail lives in the
    Holdings live valuation mode (metron-ops#153). The date-guarded snapshot path
    (metron#119) labels a pre-open/prior-session TODAY "as of <date>".

    Benchmark comparison is **feed-gated** (metron-ops#44/#83): the no-feed beta gets
    portfolio-only tiles (``with_benchmarks=False`` — no yfinance-derived index data, per
    metron-ops#52); the owner/Pro feed build gets the SPY/QQQ/IWM columns. Account-scoped
    to the same ``?account_id=`` selection as the rest of the Overview. TODAY's benchmark
    comparison is sourced from the live index-strip quotes (metron-ops#131) — the
    multi-day-tolerant `price_bars` benchmark cache (correct for YTD/LTM) is fresh enough
    for QQQ/IWM only within a several-day slack, since they're pure comparison proxies
    never held as a position."""
    with_benchmarks = _external_market_data_allowed(x_preview_feed)
    # A benchmark quote only carries a real "today" move when it's dated for the live NYSE
    # session (indices.load_indices already suppresses change_pct off-session), so the
    # settled-snapshot TODAY tile never reads a stale/off-session index quote as today's.
    today_bench: dict[str, tuple[float | None, float | None]] = {}
    if with_benchmarks:
        idx_snap = indices.load_indices()
        if idx_snap.available:
            today_bench = {
                q.symbol: (q.last, q.prev_close) for q in idx_snap.indices if q.change_pct is not None
            }
    return performance.period_tiles(
        session,
        portfolio.tenant_id,
        portfolio.id,
        today=date.today(),
        account_ids=account_ids,
        with_benchmarks=with_benchmarks,
        today_bench=today_bench,
        now=datetime.now(UTC),
    )


class SeriesPointOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    when: date
    g: float


class AccountSeriesOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    account_id: uuid.UUID
    name: str
    points: list[SeriesPointOut] = []
    # "reconstructed" (deep, from lots/ledger) or "forward" (accrues from tracking start).
    coverage: str = "forward"


class BenchmarkSeriesOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    symbol: str
    label: str
    points: list[SeriesPointOut] = []


class HoldingsPerfSeriesOut(BaseModel):
    accounts: list[AccountSeriesOut] = []
    benchmarks: list[BenchmarkSeriesOut] = []
    benchmarks_available: bool = False  # benchmark overlays are feed-gated (Pro)


@router.get("/{portfolio_id}/holdings/performance-series", response_model=HoldingsPerfSeriesOut)
def get_holdings_performance_series(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_feed: str | None = Header(default=None),
) -> performance.HoldingsPerfSeries:
    """Per-account performance lines for the Holdings chart (metron-ops#78): one cumulative
    growth index per selected account (all accounts when no ``?account_id=`` selection),
    plus the SPY/QQQ/IWM benchmark overlays.

    Each series is normalized to 1.0 at its first point — the client re-ranges (1M/3M/…/All)
    and re-bases to 100 without a refetch. Benchmark overlays are **feed-gated**
    (metron-ops#52/#78): the no-feed beta gets account lines only (no index overlays)."""
    return performance.account_performance_series(
        session,
        portfolio.tenant_id,
        portfolio.id,
        today=date.today(),
        account_ids=account_ids,
        with_benchmarks=_external_market_data_allowed(x_preview_feed),
    )


class IntradayLegDayOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    when: date
    overnight_pct: float | None = None
    intraday_pct: float | None = None
    day_pct: float | None = None


class IntradayLegHistoryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    days: list[IntradayLegDayOut] = []
    cum_overnight_pct: float | None = None
    cum_intraday_pct: float | None = None
    cum_day_pct: float | None = None
    n_days: int = 0


@router.get("/{portfolio_id}/intraday-legs", response_model=IntradayLegHistoryOut)
def get_intraday_legs(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> performance.IntradayLegHistory:
    """The recorded overnight/intraday/day decomposition history + the cumulative
    (compounded) split — how much of the portfolio's drift arrives overnight vs intraday
    (metron-ops#87). Accrues forward from when recording began (the spine keeps only the
    latest snapshot, so it can't be reconstructed); empty until the first daily record."""
    return performance.intraday_leg_history(session, portfolio.tenant_id, portfolio.id)


@router.get("/{portfolio_id}/tax", response_model=TaxOut)
def get_tax(
    taxable_only: bool = True,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> tax.TaxSummary:
    """Per-lot tax view — holding-period term, unrealized P&L (in the base currency) at
    the latest cached close, and harvestable losses. Defaults to **taxable accounts
    only** (gains in an IRA/401(k)/Roth are never taxed); pass ``taxable_only=false`` to
    include tax-advantaged accounts. A ``?account_id=`` selection is intersected with the
    taxable set (taxable-only always wins). Unrealized totals are null until prices are
    cached (refresh prices first); cost basis + term show regardless."""
    return tax.tax_lots(
        session, portfolio.tenant_id, portfolio.id, today=date.today(),
        taxable_only=taxable_only, selected_account_ids=account_ids,
    )


class IfSoldOpenLotOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    lot_index: int
    open_date: date
    quantity: float
    cost_per_share: float | None   # null when the basis is unknown
    cost_basis: float | None       # null when the basis is unknown
    holding_days: int | None       # null when the acquisition date is unknown
    term: str                      # "Unknown" when the acquisition date is unknown
    basis_known: bool = True
    holding_start_known: bool = True


class IfSoldSoldLotOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    lot_index: int
    open_date: date
    quantity: float
    cost_per_share: float | None
    proceeds: float
    cost_basis: float | None
    gain: float | None
    holding_days: int | None
    term: str
    basis_known: bool = True
    holding_start_known: bool = True


class IfSoldSaleOut(BaseModel):
    """Every figure that depends on an unknown lot basis or acquisition date is null (see
    ``tax.HypotheticalSale``); ``basis_known`` / ``holding_start_known`` say which kind."""

    model_config = ConfigDict(from_attributes=True)

    method: str
    quantity: float
    price: float
    proceeds: float
    cost_basis: float | None
    gain_st: float | None
    gain_lt: float | None
    gain_total: float | None
    taxable_st: float | None
    taxable_lt: float | None
    est_tax_st: float | None
    est_tax_lt: float | None
    est_tax_state: float | None
    est_tax_total: float | None
    lots: list[IfSoldSoldLotOut]
    basis_known: bool = True
    holding_start_known: bool = True


class IfSoldDeltaOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    cost_basis: float | None
    gain_st: float | None
    gain_lt: float | None
    gain_total: float | None
    est_tax_total: float | None


class IfSoldRatesOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    short_term: float
    long_term: float
    state: float


class IfSoldOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    as_of: date
    ticker: str
    currency: str
    price: float
    price_source: str
    price_as_of: date | None
    quantity_held: float
    rates: IfSoldRatesOut
    rates_placeholder: list[str]
    open_lots: list[IfSoldOpenLotOut]
    sale: IfSoldSaleOut
    fifo: IfSoldSaleOut
    delta_vs_fifo: IfSoldDeltaOut | None
    n_accounts_excluded: int = 0
    history_incomplete: bool = False


def _parse_lot_picks(raw: list[str]) -> list[LotPick]:
    """``?lot=<index>:<quantity>`` (repeatable) → specific-lot picks; 422 on a bad shape."""
    picks: list[LotPick] = []
    for item in raw:
        index, sep, qty = item.partition(":")
        try:
            if not sep:
                raise ValueError
            picks.append(LotPick(lot_index=int(index), quantity=float(qty)))
        except ValueError:
            raise HTTPException(status_code=422, detail=f"lot must be '<index>:<quantity>', got {item!r}") from None
    return picks


@router.get("/{portfolio_id}/tax/if-sold", response_model=IfSoldOut)
def get_tax_if_sold(
    ticker: str = Query(min_length=1, max_length=32),
    quantity: float | None = Query(default=None, gt=0),
    price: float | None = Query(default=None, ge=0),
    method: LotMethod = LotMethod.FIFO,
    lot: list[str] = Query(default=[]),
    st_rate: float | None = Query(default=None, ge=0, le=1),
    lt_rate: float | None = Query(default=None, ge=0, le=1),
    state_rate: float | None = Query(default=None, ge=0, le=1),
    taxable_only: bool = True,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> tax.IfSoldPreview:
    """"If sold" tax math on a hypothetical the USER authors (metron-ops#208): the
    ticker, quantity (default: the full position), price (default: the latest cached
    close) and lot method (``fifo``, or ``specific`` with ``?lot=<index>:<quantity>``
    picks from ``open_lots``). Returns proceeds, cost basis, the short-/long-term gain
    split, a per-lot breakdown, and an estimated tax at flat rates — the caller's, or
    the labelled placeholders named in ``rates_placeholder``. A specific-lot request also
    carries the FIFO baseline and the delta against it.

    Read-only — it builds the ledger in memory and writes nothing. Taxable accounts only
    by default, the same scope as ``GET /tax``."""
    feat = _effective_entitlement("tax", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        raise HTTPException(status_code=404, detail="This view isn't available on your plan.")
    picks = _parse_lot_picks(lot)
    try:
        rates, placeholder = tax.resolve_rates(st_rate, lt_rate, state_rate)
        return tax.if_sold_preview(
            session, portfolio.tenant_id, portfolio.id, ticker, today=date.today(),
            rates=rates, rates_placeholder=placeholder, quantity=quantity, price=price,
            method=method, picks=picks, taxable_only=taxable_only, selected_account_ids=account_ids,
        )
    except tax.IfSoldError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None


class TearsheetAccountPositionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    account_id: uuid.UUID
    account_label: str
    account_type: str | None = None
    quantity: float
    avg_cost: float
    cost_basis: float | None
    market_value: float | None
    unrealized_gain: float | None
    unrealized_pct: float | None
    share_pct: float | None


class TearsheetPositionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    currency: str = "USD"
    quantity: float
    avg_cost: float
    cost_basis: float | None
    market_value: float | None
    unrealized_gain: float | None
    unrealized_pct: float | None
    weight_pct: float | None
    accounts: list[str] = []
    by_account: list[TearsheetAccountPositionOut] = []


class TearsheetPerformanceOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    return_vs_cost: float | None
    period_returns: dict[str, float] = {}
    volatility: float | None = None
    sharpe: float | None = None
    sortino: float | None = None
    max_drawdown: float | None = None
    beta_vs_spy: float | None = None
    vs_spy: float | None = None
    vs_spy_1y: float | None = None
    n_bars: int = 0
    history_from: date | None = None


class RatingTrackRecordOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    label: str
    window: int
    horizon: int
    n: int | None
    mean_excess: float | None
    hit_rate: float | None
    as_of_utc: str | None


class TearsheetTechnicalOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    rsi_14: float | None = None
    pct_from_52wk_high: float | None = None
    forward_div_yield: float | None = None
    # Technical rating (metron-ops#294) — see analytics.Holding.tech_rating_* for the field
    # contract; feed-gated, None off-feed or on a coverage gap.
    tech_rating_score: float | None = None
    tech_rating_label: str | None = None
    tech_rating_basis: str | None = None
    tech_rating_as_of: str | None = None
    tech_rating_ma_score: float | None = None
    tech_rating_osc_score: float | None = None
    tech_rating_n_buy: int | None = None
    tech_rating_n_neutral: int | None = None
    tech_rating_n_sell: int | None = None
    tech_rating_n_votes: int | None = None
    # Track record (metron-ops#298) — None off-feed, no resolved rating, or the producer
    # cell isn't published yet.
    rating_track_record: RatingTrackRecordOut | None = None


class TickerFundamentalsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    yf_symbol: str
    sector: str | None
    industry: str | None
    market_cap: float | None
    beta: float | None
    trailing_pe: float | None
    forward_pe: float | None
    peg: float | None
    ev_ebitda: float | None
    earnings_growth: float | None
    revenue_growth: float | None
    debt_to_equity: float | None
    current_ratio: float | None
    quick_ratio: float | None
    roe: float | None
    roa: float | None
    gross_margins: float | None
    operating_margins: float | None
    dividend_yield: float | None


class CompOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    sector: str | None
    trailing_pe: float | None
    forward_pe: float | None
    ev_ebitda: float | None
    debt_to_equity: float | None
    dividend_yield: float | None
    is_self: bool = False


class TearsheetConsensusOut(BaseModel):
    """Consensus research + news sentiment tearsheet panel (metron-ops#105). Free-source
    spine, feed-gated; the paid forward-estimate columns resolve N/A until metron-ops#107."""
    model_config = ConfigDict(from_attributes=True)

    consensus_rating: str | None = None
    consensus_score: float | None = None
    price_target_mean: float | None = None
    price_target_median: float | None = None
    price_target_upside: float | None = None
    num_analysts: int | None = None
    news_sentiment: float | None = None
    news_articles: int | None = None
    news_as_of: date | None = None
    estimates_available: bool = False
    estimates_reason: str = ""
    forward_eps: float | None = None
    forward_revenue: float | None = None
    forward_pe_consensus: float | None = None
    peg_consensus: float | None = None
    estimate_revision_trend: float | None = None


class TearsheetAttractivenessComponentOut(BaseModel):
    """One inspectable pillar line of the attractiveness breakdown."""
    model_config = ConfigDict(from_attributes=True)

    key: str
    weight: float
    score: float
    contribution: float | None = None


class TearsheetAttractivenessOut(BaseModel):
    """SOTA 6-pillar attractiveness gauge — cross-sectional percentile + pillar breakdown."""
    model_config = ConfigDict(from_attributes=True)

    available: bool = False
    score: float | None = None
    coverage: int | None = None
    as_of: date | None = None
    components: list[TearsheetAttractivenessComponentOut] = []
    stale: bool = False    # metron-ops-I334 — factor profiles past STALE_AFTER_DAYS
    retired: bool = False  # metron-ops-I334 — settings.retired_v1_surfaces is on


class TearsheetOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    ticker: str
    base_currency: str = "USD"
    as_of: date
    position: TearsheetPositionOut
    performance: TearsheetPerformanceOut
    technical: TearsheetTechnicalOut
    fundamentals_available: bool = False
    fundamentals_reason: str = ""
    fundamentals: TickerFundamentalsOut | None = None
    fundamentals_as_of: date | None = None
    comps: list[CompOut] = []
    consensus_available: bool = False
    consensus_as_of: date | None = None
    consensus: TearsheetConsensusOut = TearsheetConsensusOut()
    attractiveness: TearsheetAttractivenessOut = TearsheetAttractivenessOut()
    # Producer objects the served values were read from, by reader (metron-ops-I373).
    input_sources: dict[str, InputSourceOut] = {}
    stale_reasons: dict[str, str] = {}
    universe_reasons: dict[str, str] = {}


@router.get("/{portfolio_id}/tearsheet/{ticker}", response_model=TearsheetOut)
def get_tearsheet(
    ticker: str,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
    x_preview_feed: str | None = Header(default=None),
) -> tearsheet_service.Tearsheet:
    """IB-style per-holding tearsheet (metron-ops#22): Position + Performance + Technical
    from data Metron already has; the valuation-multiples / balance-sheet / comps blocks
    come from the feed-gated fundamentals spine artifact (yfinance-derived → Pro) and
    populate only on a feed-entitled build. 404 if the portfolio doesn't hold the ticker."""
    sheet = tearsheet_service.tearsheet(
        session, portfolio.tenant_id, portfolio.id, ticker.upper(),
        feed_enabled=_external_market_data_allowed(x_preview_feed),
    )
    if sheet is None:
        raise HTTPException(status_code=404, detail=f"{ticker.upper()} is not a current holding.")
    return sheet


@router.get("/{portfolio_id}/risk", response_model=RiskOut)
def get_risk(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> risk.RiskSummary:
    """Factor risk decomposition + tracking error vs SPY, from already-cached price
    history. Marked not-computable (with a reason) when the cache lacks enough
    history — POST .../risk/compute to backfill it. ``?account_id=`` scopes the holdings.

    Feed-dependent: when the active tier / data feed excludes it the matrix is enforced
    here — returns ``computable=false`` with the entitlement ``reason`` + ``required_tier``
    instead of computing (Risk needs a licensed price feed)."""
    feat = _effective_entitlement("risk", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        return risk.RiskSummary(computable=False, reason=feat["reason"], required_tier=feat["required_tier"])
    return risk.compute_risk(
        session, portfolio.tenant_id, portfolio.id, today=date.today(), do_backfill=False, account_ids=account_ids
    )


@router.post("/{portfolio_id}/risk/compute", response_model=RiskOut)
def compute_risk(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> risk.RiskSummary:
    """Backfill the held + factor-ETF price history over the risk window, then compute
    the factor risk decomposition. The heavier (network) path behind the GET.
    ``?account_id=`` scopes the holdings. Feed-dependent — gated by the entitlement
    matrix (see GET .../risk)."""
    feat = _effective_entitlement("risk", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        return risk.RiskSummary(computable=False, reason=feat["reason"], required_tier=feat["required_tier"])
    return risk.compute_risk(
        session, portfolio.tenant_id, portfolio.id, today=date.today(), do_backfill=True, account_ids=account_ids
    )


@router.get("/{portfolio_id}/attribution", response_model=AttributionOut)
def get_attribution(
    benchmark: Literal["SPY", "QQQ"] = Query(default="SPY"),
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> attribution.AttributionSummary:
    """Brinson-Fachler sector attribution vs ``?benchmark=`` (SPY — the default, S&P 500 —
    or QQQ, Nasdaq-100; metron-ops-I346), from already-cached prices + sectors. Marked
    not-computable (with a reason) when the cache lacks history or holding sectors —
    POST .../attribution/compute to source them. ``?account_id=`` scopes the holdings.
    Feed-dependent — gated by the entitlement matrix (returns ``computable=false`` +
    ``required_tier`` when the active tier / feed excludes it)."""
    feat = _effective_entitlement("attribution", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        return attribution.AttributionSummary(
            computable=False, benchmark=benchmark, reason=feat["reason"], required_tier=feat["required_tier"]
        )
    result = attribution.compute_attribution(
        session, portfolio.tenant_id, portfolio.id, today=date.today(), do_backfill=False,
        account_ids=account_ids, benchmark=benchmark,
    )
    # Layer-2 invariant checks (metron-ops#217) — Brinson effects sum
    if result.computable and result.allocation is not None:
        _inv.run_invariants(checks=[
            ("brinson_effects", _inv.check_brinson_effects(
                allocation=result.allocation,
                selection=result.selection,
                interaction=result.interaction,
                active_return=result.active_return,
            )),
        ])
    return result


@router.post("/{portfolio_id}/attribution/compute", response_model=AttributionOut)
def compute_attribution(
    benchmark: Literal["SPY", "QQQ"] = Query(default="SPY"),
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> attribution.AttributionSummary:
    """Resolve holding sectors + backfill held and SPDR-ETF history over the window,
    then run the attribution vs ``?benchmark=`` (SPY or QQQ; metron-ops-I346). The
    heavier (network) path behind the GET. ``?account_id=`` scopes the holdings.
    Feed-dependent — gated by the entitlement matrix (see GET .../attribution)."""
    feat = _effective_entitlement("attribution", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        return attribution.AttributionSummary(
            computable=False, benchmark=benchmark, reason=feat["reason"], required_tier=feat["required_tier"]
        )
    return attribution.compute_attribution(
        session, portfolio.tenant_id, portfolio.id, today=date.today(), do_backfill=True,
        account_ids=account_ids, benchmark=benchmark,
    )


@router.get("/{portfolio_id}/benchmark-gap/{index}", response_model=BenchmarkGapOut)
def get_benchmark_gap(
    index: Literal["SPX", "NDX"],
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> benchmark_gap.BenchmarkGapSummary:
    """Name-level drivers explaining today's holdings-vs-``index`` return gap
    (metron-ops-I346) — "you +1.8%, Nasdaq-100 +2.0%, because AppLovin (in the index,
    not held) beat and jumped 28.8%." ``index`` is "SPX" (S&P 500, proxy SPY) or "NDX"
    (Nasdaq-100, proxy QQQ). Reconciles against the SAME alpha the Overview tile already
    shows (``performance.period_tiles``'s TODAY ``BenchmarkReturn``, built the identical
    way — live index-strip quote when the session is settled, else the price-bars cache);
    a decomposition that doesn't tie within tolerance REFUSES rather than showing
    plausible-looking drivers (the correctness gate — see ``benchmark_gap`` module doc).

    Behind the same feed gate as ``GET /indices/intraday`` — owner-only (Stage A, ruling
    R5) until metron-ops-I24. ``?account_id=`` scoping is not yet supported (whole-portfolio
    only) and degrades honestly rather than mixing composition legs across accounts."""
    feat = _effective_entitlement("benchmark_gap", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        return benchmark_gap.BenchmarkGapSummary(
            computable=False, reason=feat["reason"], required_tier=feat["required_tier"]
        )
    today_bench: dict[str, tuple[float | None, float | None]] = {}
    idx_snap = indices.load_indices()
    if idx_snap.available:
        today_bench = {
            q.symbol: (q.last, q.prev_close) for q in idx_snap.indices if q.change_pct is not None
        }
    tiles = performance.period_tiles(
        session,
        portfolio.tenant_id,
        portfolio.id,
        today=date.today(),
        account_ids=account_ids,
        with_benchmarks=True,
        today_bench=today_bench,
        now=datetime.now(UTC),
    )
    tile = next((t for t in tiles.tiles if t.period == "today"), None)
    return benchmark_gap.compute_benchmark_gap(
        session, portfolio.tenant_id, portfolio.id, index=index, tile=tile, account_ids=account_ids,
    )


class MarketNoteOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    available: bool
    session_date: date | None = None
    sentences: list[str] = []
    missing: list[str] = []
    portfolio_return: float | None = None
    lead_return: float | None = None
    gap: float | None = None


@router.get("/{portfolio_id}/market-note", response_model=MarketNoteOut)
def get_market_note(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> market_note.MarketNote:
    """The Holdings market note (Brian 2026-11-04): two or three sentences on why
    the portfolio moved differently from the indexes over the settled TODAY session.
    Computed only when the page asks for it and cached per portfolio per session, so a
    day nobody opens Holdings costs nothing. Built from the same TODAY tile the strip
    shows, sector attribution over that session, and the name-level benchmark gap; a
    leg the tier or the data cannot supply is left out and named in ``missing``."""
    with_benchmarks = _external_market_data_allowed(x_preview_feed)
    today_bench: dict[str, tuple[float | None, float | None]] = {}
    if with_benchmarks:
        idx_snap = indices.load_indices()
        if idx_snap.available:
            today_bench = {
                q.symbol: (q.last, q.prev_close) for q in idx_snap.indices if q.change_pct is not None
            }
    tiles = performance.period_tiles(
        session,
        portfolio.tenant_id,
        portfolio.id,
        today=date.today(),
        account_ids=account_ids,
        with_benchmarks=with_benchmarks,
        today_bench=today_bench,
        now=datetime.now(UTC),
    )
    tile = next((t for t in tiles.tiles if t.period == "today"), None)
    return market_note.market_note(
        session, portfolio.tenant_id, portfolio.id, tile=tile, account_ids=account_ids,
        attr_enabled=_effective_entitlement("attribution", x_preview_tier, x_preview_feed)["available"],
        gap_enabled=_effective_entitlement("benchmark_gap", x_preview_tier, x_preview_feed)["available"],
    )


@router.get("/{portfolio_id}/diagnostics", response_model=DiagnosticsOut)
def get_diagnostics(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
    x_preview_tier: str | None = Header(default=None),
    x_preview_feed: str | None = Header(default=None),
) -> diagnostics_service.DiagnosticsSummary:
    """Concentration & diversification diagnostics (metron-ops-I167) — deterministic
    portfolio-structure FACTS on the SETTLED context: sector weights vs the benchmark,
    the US/International geography split, HHI / top-N concentration, and a mechanical
    evaluation of the user's own stated targets (rendered only when authored).
    ``?account_id=`` scopes the holdings. Core analytics (the ``concentration``
    feature — free/beta tier); ONLY the benchmark-weight columns ride the licensed
    ``benchmark`` source, so they degrade honestly (with the upsell tier) on a
    deployment that excludes it rather than locking the whole card."""
    feat = _effective_entitlement("concentration", x_preview_tier, x_preview_feed)
    if not feat["available"]:
        return diagnostics_service.DiagnosticsSummary(
            computable=False, reason=feat["reason"], required_tier=feat["required_tier"]
        )
    bench_feat = _effective_entitlement("benchmark", x_preview_tier, x_preview_feed)
    summary = diagnostics_service.compute_portfolio_diagnostics(
        session,
        portfolio.tenant_id,
        portfolio.id,
        base_currency=portfolio.base_currency or "USD",
        account_ids=account_ids,
        include_benchmark=bench_feat["available"],
        # Technical rating track record (metron-ops#298) — owner (feed-entitled) build
        # only, the SAME gate as the rating itself (tearsheet/Holdings), never the
        # `concentration` tier gate this endpoint otherwise uses.
        include_rating_performance=_external_market_data_allowed(x_preview_feed),
    )
    if not bench_feat["available"]:
        summary.benchmark_reason = bench_feat["reason"]
        summary.benchmark_required_tier = bench_feat["required_tier"]
    return summary


@router.get("/{portfolio_id}/calendar", response_model=CalendarOut)
def get_calendar(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> calendar.CalendarSummary:
    """Upcoming held-ticker earnings within the horizon, from cached dates. POST
    .../calendar/refresh to populate/refresh the cache (the network path)."""
    return calendar.upcoming_events(session, portfolio.tenant_id, portfolio.id, today=date.today())


@router.post("/{portfolio_id}/calendar/refresh", response_model=CalendarOut)
def refresh_calendar(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
    x_preview_feed: str | None = Header(default=None),
) -> calendar.CalendarSummary:
    """Refresh each held ticker's next earnings date (S3 data-spine, yfinance-derived
    upstream), then return the upcoming-events calendar. The heavier (network) path behind
    the GET. **Feed-gated (metron-ops#52): 403s for the beta tier (broker-only)."""
    _require_external_market_data(x_preview_feed)
    tickers = [h.ticker for h in analytics.holdings(session, portfolio.tenant_id, portfolio.id)]
    calendar.refresh_earnings(session, tickers)
    return calendar.upcoming_events(session, portfolio.tenant_id, portfolio.id, today=date.today())


@router.put("/{portfolio_id}/securities/{symbol}/label", response_model=SecurityLabelOut)
def set_security_label(
    symbol: str,
    body: SecurityLabelIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> SecurityLabelOut:
    """Set (or clear, with an empty label) a user alias for a symbol so a numeric-CUSIP
    bond is legible (metron-ops#47). Tenant-scoped; the alias survives re-imports."""
    sym = (symbol or "").strip().upper()
    if not sym:
        raise HTTPException(status_code=422, detail="symbol is required")
    stored = labels.set_label(session, portfolio.tenant_id, sym, body.label)
    return SecurityLabelOut(symbol=sym, label=stored)


@router.put(
    "/{portfolio_id}/securities/{symbol}/classification",
    response_model=SecurityClassificationOut,
)
def set_security_classification(
    symbol: str,
    body: SecurityClassificationIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> SecurityClassificationOut:
    """Set (or clear) a tenant's GICS-sector / country-of-domicile override for a symbol so
    an Unclassified holding can be placed in the Allocation breakdown. Only the fields
    present in the body are changed; an explicit null/empty clears that field, and clearing
    both removes the override (reverting to the spine-resolved value). Tenant-scoped — never
    mutates the shared securities reference row."""
    sym = (symbol or "").strip().upper()
    if not sym:
        raise HTTPException(status_code=422, detail="symbol is required")
    fields = body.model_fields_set
    if "instrument_type" in fields and body.instrument_type and body.instrument_type not in _INSTRUMENT_TYPES:
        raise HTTPException(status_code=422, detail="Unknown instrument type")
    stored = classifications_service.set_classification(
        session,
        portfolio.tenant_id,
        sym,
        sector=body.sector if "sector" in fields else classifications_service.UNSET,
        country=body.country if "country" in fields else classifications_service.UNSET,
        instrument_type=body.instrument_type if "instrument_type" in fields else classifications_service.UNSET,
    )
    return SecurityClassificationOut(
        symbol=sym,
        sector=stored.sector if stored else None,
        country=stored.country if stored else None,
        instrument_type=stored.instrument_type if stored else None,
    )


@router.get("/{portfolio_id}/watchlist", response_model=list[WatchlistEntryOut])
def get_watchlist(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> list[watchlist.WatchlistEntry]:
    """The portfolio's watchlist — tracked tickers (held or not) with reference data
    (name / sector / country / next earnings) + a held flag, plus — on a feed-entitled
    build — the same Holdings metrics (valuation/fundamentals/technicals/consensus/
    attractiveness) for side-by-side comparison against real holdings (metron-ops#42,
    metron-ops#121). No live price: un-held tickers have no price source until the
    licensed Pro feed lands."""
    return watchlist.list_watchlist(
        session, portfolio.tenant_id, portfolio.id, feed_entitled=settings.feed_entitled
    )


@router.post("/{portfolio_id}/watchlist", response_model=WatchlistEntryOut, status_code=201)
def add_watchlist(
    body: WatchlistIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> WatchlistEntryOut:
    """Add a symbol to the watchlist (idempotent; re-add updates the note). Caches a
    Security row so reference data can resolve."""
    symbol = (body.symbol or "").strip().upper()
    if not symbol:
        raise HTTPException(status_code=422, detail="symbol is required")
    watchlist.add_to_watchlist(session, portfolio.tenant_id, portfolio.id, symbol, note=body.note)
    # Return the enriched entry (held flag + reference data + metrics), not the bare row.
    entry = next(
        (
            e
            for e in watchlist.list_watchlist(
                session, portfolio.tenant_id, portfolio.id, feed_entitled=settings.feed_entitled
            )
            if e.symbol == symbol
        ),
        None,
    )
    if entry is None:  # pragma: no cover - just-added row must be present
        raise HTTPException(status_code=500, detail="watchlist add did not persist")
    return WatchlistEntryOut.model_validate(entry)


@router.delete("/{portfolio_id}/watchlist/{symbol}", response_model=WatchlistDeleteOut)
def remove_watchlist(
    symbol: str,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> WatchlistDeleteOut:
    """Remove a symbol from the watchlist (404 if it isn't on it)."""
    removed = watchlist.remove_from_watchlist(session, portfolio.tenant_id, portfolio.id, symbol)
    if not removed:
        raise HTTPException(status_code=404, detail="Symbol not on the watchlist")
    return WatchlistDeleteOut(symbol=symbol.strip().upper(), removed=True)


# ── Crypto (standalone wallet-address tracking; metron-ops#111) ──────────────────────────


class CryptoAddressIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chain: str            # "BTC" | "ETH"
    address: str
    label: str | None = None


class CryptoPositionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    chain: str
    address: str
    label: str | None = None
    symbol: str | None = None
    balance: float | None = None
    price_usd: float | None = None
    value_usd: float | None = None
    synced: bool


class CryptoSummaryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    available: bool
    as_of_utc: str | None = None
    stale: bool = False
    total_usd: float | None = None
    n_pending: int = 0
    positions: list[CryptoPositionOut] = []
    reason: str | None = None


class CryptoAddressDeleteOut(BaseModel):
    id: uuid.UUID
    removed: bool


@router.get("/{portfolio_id}/crypto", response_model=CryptoSummaryOut)
def get_crypto(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> crypto.CryptoSummary:
    """The portfolio's tracked crypto wallets joined with the producer's synced balances
    (metron-ops#111). Standalone — decoupled from the EOD-close holdings/NAV. Addresses
    awaiting a first sync render as ``synced=False`` (never zeroed). Forward-records today's
    total value (idempotent) when a fresh total is present."""
    summary = crypto.for_portfolio(session, portfolio.tenant_id, portfolio.id)
    crypto.record_snapshot(session, portfolio.tenant_id, portfolio.id, summary)
    return summary


@router.post("/{portfolio_id}/crypto/addresses", response_model=CryptoPositionOut, status_code=201)
def add_crypto_address(
    body: CryptoAddressIn,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> CryptoPositionOut:
    """Add a wallet to track (idempotent on chain+address; re-add updates the label). The
    address is format-validated for its chain (422 on a bad address). Publishes the updated
    fetch universe so the producer picks the wallet up on its next cycle."""
    try:
        row = crypto.add_address(
            session, portfolio.tenant_id, portfolio.id, body.chain, body.address, label=body.label
        )
    except crypto.InvalidAddress as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    # The freshly added address has no synced balance yet — return it as a pending position.
    return CryptoPositionOut(
        id=row.id, chain=row.chain, address=row.address, label=row.label,
        symbol=None, balance=None, price_usd=None, value_usd=None, synced=False,
    )


@router.delete("/{portfolio_id}/crypto/addresses/{address_id}", response_model=CryptoAddressDeleteOut)
def delete_crypto_address(
    address_id: uuid.UUID,
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    session: Session = Depends(get_session),
) -> CryptoAddressDeleteOut:
    """Stop tracking a wallet (404 if it isn't this portfolio's). Re-publishes the fetch
    universe so the producer drops it."""
    removed = crypto.delete_address(session, portfolio.tenant_id, portfolio.id, address_id)
    if not removed:
        raise HTTPException(status_code=404, detail="Wallet address not found")
    return CryptoAddressDeleteOut(id=address_id, removed=True)


@router.get("/{portfolio_id}/accounts/{account_id}", response_model=AccountDetailOut)
def get_account_detail(
    account: models.Account = Depends(_owned_account),
    valuation: str = "settled",
    session: Session = Depends(get_session),
) -> AccountDetailOut:
    """One account's holdings + realized lots + transactions, all scoped to that account.

    The per-account drill-down for a multi-account portfolio. Holdings are valued from
    the cached close when available (cost-basis-only otherwise — never fabricated).
    ``?valuation=`` selects the regime (metron-ops#153/#149 item 1), same contract as
    ``get_holdings``: DEFAULT "settled" — official EOD close. "live" revalues this
    account's holdings from the intraday overlay, scoped to just this account, so the
    account-detail page's live markers agree with the Holdings page's."""
    if valuation not in _VALUATION_MODES:
        raise HTTPException(status_code=422, detail="valuation must be 'live' or 'settled'")
    prices = None
    if valuation == "live":
        prices, _ = intraday.for_portfolio(
            session, account.tenant_id, account.portfolio_id,
            feed_entitled=settings.feed_entitled, account_ids={account.id},
        )
    return AccountDetailOut(
        account=AccountOut(
            account_id=account.id,
            broker=account.broker,
            external_id=account.external_id,
            name=account.name or "",
            currency=account.currency,
            nickname=account.nickname,
            institution=account.institution,
            account_type=account.account_type,
            tax_treatment=account.tax_treatment,
            taxable=account_meta.is_taxable(account),
        ),
        holdings=security_perf.enrich_holdings(
            session, account.tenant_id, account.portfolio_id,
            analytics.valued_holdings(session, account.tenant_id, account.portfolio_id, account.id, prices=prices),
            as_of=date.today(), feed_entitled=settings.feed_entitled, account_ids={account.id},
        ),
        realized=analytics.realized(session, account.tenant_id, account.portfolio_id, account.id),
        transactions=analytics.transactions(session, account.tenant_id, account.portfolio_id, account.id),
    )


@router.get("/{portfolio_id}/summary", response_model=SummaryOut)
def get_summary(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    valuation: str = "settled",
    session: Session = Depends(get_session),
) -> analytics.PortfolioSummary:
    """Portfolio home totals — cost basis, realized, income, plus market value /
    unrealized when prices are cached. ``?account_id=`` scopes every total to the
    selected accounts (absent = whole portfolio). ``?valuation=`` selects the regime
    (metron-ops#153): DEFAULT "settled" — the official EOD-close NAV, so Overview and every
    other consumer that doesn't ask never shows a live-moving value. "live" (the Holdings
    live mode) revalues from the intraday overlay (metron-ops#79)."""
    if valuation not in _VALUATION_MODES:
        raise HTTPException(status_code=422, detail="valuation must be 'live' or 'settled'")
    prices = None
    if valuation == "live":
        prices, _ = intraday.for_portfolio(
            session, portfolio.tenant_id, portfolio.id, feed_entitled=settings.feed_entitled, account_ids=account_ids
        )
    result = analytics.summary(
        session, portfolio.tenant_id, portfolio.id, account_ids=account_ids, prices=prices
    )
    # Layer-2 invariant checks (metron-ops#217)
    _inv.run_invariants(checks=[
        ("realized_unrealized_total", _inv.check_realized_unrealized_total(
            realized_total=result.realized_total,
            unrealized_gain=result.unrealized_gain,
        )),
        ("position_nav_consistency", _inv.check_position_nav_consistency(
            holdings=analytics.holdings(session, portfolio.tenant_id, portfolio.id),
            nav=result.market_value or 0.0,
            cash=result.cash or 0.0,
        )),
    ])
    return result


@router.get("/{portfolio_id}/intraday", response_model=IntradayStatusOut)
def get_intraday_status(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> IntradayStatusOut:
    """Live-valuation status for the portfolio (metron-ops#79): whether the intraday
    overlay is currently applied, its freshness (``as_of_utc`` / ``stale``), and how many
    held positions got a fresh quote. Drives the "intraday · ~15-min delayed · as of HH:MM"
    label and the client poll. The poll hits ``_owned_portfolio``, which touches the
    data-spine UI heartbeat — so an open Metron keeps the intraday producer publishing."""
    prices, m = intraday.for_portfolio(
        session, portfolio.tenant_id, portfolio.id, feed_entitled=settings.feed_entitled, account_ids=account_ids
    )
    if m.applied and prices is not None:
        # NAV-weighted coverage (metron-ops#152): value the holdings off the SAME merged
        # price map the live NAV uses, so covered/total are in live-NAV terms.
        held = analytics.valued_holdings(
            session, portfolio.tenant_id, portfolio.id, account_ids=account_ids, prices=prices
        )
        intraday.weigh_coverage(m, held)
    return IntradayStatusOut(
        applied=m.applied, as_of_utc=m.as_of_utc, stale=m.stale, n_priced=m.n_priced,
        n_total=m.n_total, n_estimated=len(m.estimated_tickers), reason=m.reason,
        covered_nav=m.covered_nav, total_nav=m.total_nav, sources=dict(m.source_by_ticker),
        session_state=intraday.session_state(m),
    )


@router.get("/{portfolio_id}/today", response_model=TodayOut)
def get_today(
    portfolio: models.Portfolio = Depends(_owned_portfolio),
    account_ids: set[uuid.UUID] | None = Depends(_selected_account_ids),
    session: Session = Depends(get_session),
) -> intraday.TodaySummary:
    """The Today view (metron-ops#23): per-holding prior-close / open / latest with the
    overnight·intraday·day P&L decomposition + portfolio totals, from the intraday spine
    quotes. Feed-gated; outside market hours the snapshot is ``stale`` and the rows read
    "as of close". ``?account_id=`` scopes the holdings like every other page. The request
    touches the data-spine UI heartbeat (via ``_owned_portfolio``) so the producer keeps
    publishing while the page is open."""
    today = intraday.today_view(
        session, portfolio.tenant_id, portfolio.id,
        feed_entitled=settings.feed_entitled, account_ids=account_ids,
    )
    if today.available and today.day_pct is not None and not today.stale:
        vol = performance.scope_vol(session, portfolio.tenant_id, portfolio.id, account_ids)
        today.delay_band_pct = performance.delay_band(vol, today.as_of_utc)
    return today
