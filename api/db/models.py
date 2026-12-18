"""Multi-tenant portfolio schema.

Every tenant-owned row carries ``tenant_id`` so production can enforce per-tenant
isolation with Postgres Row-Level Security (one policy per table:
``USING (tenant_id = current_setting('app.tenant_id')::uuid)``). Reference data that
is identical for everyone — ``securities`` and ``price_bars`` — is global and
deliberately NOT tenant-scoped, so one EOD price fetch serves all tenants (the
cost-is-per-universe-not-per-user property the plan's §3 cache note depends on).

Column semantics mirror the ``portfolio_analytics`` engine types
(``domain.ledger.TxnType``, ``Transaction``, ``Lot``) so service code can hydrate
engine objects from these rows without translation.

UUID primary keys map to native ``uuid`` on Postgres and ``CHAR(32)`` on SQLite via
``sqlalchemy.Uuid`` — the same models run on both backends unchanged.
"""

from __future__ import annotations

import uuid
from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import (
    JSON,
    ForeignKey,
    Numeric,
    String,
    UniqueConstraint,
    event,
    func,
    select,
)
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.orm import Session as OrmSession
from sqlalchemy.types import Uuid

from api.db.session import Base


def _uuid_pk() -> Mapped[uuid.UUID]:
    return mapped_column(Uuid, primary_key=True, default=uuid.uuid4)


class Tenant(Base):
    __tablename__ = "tenants"

    id: Mapped[uuid.UUID] = _uuid_pk()
    name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())

    users: Mapped[list[User]] = relationship(back_populates="tenant", cascade="all, delete-orphan")
    portfolios: Mapped[list[Portfolio]] = relationship(back_populates="tenant", cascade="all, delete-orphan")


class User(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("email", name="uq_users_email"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    email: Mapped[str] = mapped_column(String(320))
    # The shared nousergon-auth identity service's stable user.id (metron-ops#179) —
    # the verified JWT `sub` claim resolves through this column (see
    # api/services/identity.py). Nullable: rows can predate the shared service until
    # linked (by email, once) or JIT-provisioned. `_sync_additive_columns` adds both
    # the column and its unique index to an existing SQLite DB (metron-ops#182); fresh
    # DBs get it from create_all.
    identity_user_id: Mapped[str | None] = mapped_column(String(64), nullable=True, unique=True, index=True)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())
    # Beta-tester ToS/privacy acceptance record (metron-ops#203): set once, at
    # JIT-provisioning time (api/services/identity.py), the moment "by continuing you
    # agree" applies — see the consent copy on the sign-in form. Nullable so
    # `_sync_additive_columns` can back-fill it onto an existing SQLite DB; pre-existing
    # rows simply have no recorded acceptance.
    tos_accepted_at: Mapped[datetime | None] = mapped_column(nullable=True)

    tenant: Mapped[Tenant] = relationship(back_populates="users")


class Portfolio(Base):
    __tablename__ = "portfolios"

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(200))
    base_currency: Mapped[str] = mapped_column(String(3), default="USD")
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())

    tenant: Mapped[Tenant] = relationship(back_populates="portfolios")
    accounts: Mapped[list[Account]] = relationship(back_populates="portfolio", cascade="all, delete-orphan")


# Account identity scope (metron-ops#383). A brokerage-assigned account number names one
# real account across the whole tenant, so those sources are unique per tenant and a
# re-sync into another portfolio moves the row. CSV and manual entry carry a free-text
# label the user types per import ("CSV", "Roth"), which names nothing outside the
# portfolio it was imported into, so those are unique per portfolio: two portfolios that
# both import a default "CSV" account get two accounts, not one shared row.
TENANT_SCOPE = "tenant"
PORTFOLIO_SCOPED_SOURCES = frozenset({"csv", "manual"})


def account_identity_scope(broker: str, portfolio_id: uuid.UUID) -> str:
    """The ``Account.identity_scope`` value for an account of ``broker`` created under
    ``portfolio_id``: the portfolio id's 32-hex form for label sources, ``"tenant"``
    otherwise. The hex form is what both SQLite's UUID storage and the Postgres backfill
    (``replace(portfolio_id::text, '-', '')``) produce, so all three agree."""
    if broker in PORTFOLIO_SCOPED_SOURCES:
        return portfolio_id.hex
    return TENANT_SCOPE


def _default_identity_scope(context) -> str:  # noqa: ANN001
    params = context.get_current_parameters()
    portfolio_id = params["portfolio_id"]
    if not isinstance(portfolio_id, uuid.UUID):
        portfolio_id = uuid.UUID(str(portfolio_id))
    return account_identity_scope(params["broker"], portfolio_id)


class Account(Base):
    """A connected brokerage account (the FDX ``CanonicalAccount`` grain)."""

    __tablename__ = "accounts"
    __table_args__ = (
        UniqueConstraint("tenant_id", "broker", "external_id", "identity_scope", name="uq_account_identity"),
    )

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    broker: Mapped[str] = mapped_column(String(50))         # "ibkr_flex" | "snaptrade" | "csv" | "ofx"
    external_id: Mapped[str] = mapped_column(String(120))   # broker-side account number
    # Where ``external_id`` is unique: ``"tenant"`` or the creating portfolio's id (hex).
    # See ``account_identity_scope``. Set at insert from broker + portfolio_id; it does
    # NOT follow a later reparent, because only tenant-scoped rows are ever reparented.
    identity_scope: Mapped[str] = mapped_column(String(64), default=_default_identity_scope)
    name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # User-set display label (Settings). Distinct from broker ``name`` so a re-sync never
    # clobbers it; persistence never writes this column. NULL = fall back to name/external_id.
    nickname: Mapped[str | None] = mapped_column(String(200), nullable=True)
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    # Tagging — persisted from the connector snapshot (was discarded pre-multicurrency).
    institution: Mapped[str | None] = mapped_column(String(120), nullable=True)  # "Fidelity", "Interactive Brokers"
    account_type: Mapped[str | None] = mapped_column(String(60), nullable=True)  # "IRA", "Roth IRA", "Brokerage", …
    tax_treatment: Mapped[str | None] = mapped_column(String(20), nullable=True)  # taxable | tax_deferred | tax_exempt
    # Manual taxable override (Settings). NULL = auto-derive from tax_treatment/account_type.
    taxable_override: Mapped[bool | None] = mapped_column(nullable=True)
    # Connector-reported cash/sweep balance (base currency), from the snapshot-sourced
    # connectors' ``CanonicalAccount.cash_usd`` (Flex/SnapTrade/reference — the
    # ``nav_usd − Σ positions_value`` reconciling plug each of those computes). Was
    # computed by every snapshot connector but discarded before reaching persistence —
    # the Accounts panel / Holdings "Balance by account" reconciliation undercounted
    # every such account's total by its cash balance (metron-ops, live case: $20.3k
    # missing from the Crucible reference-rate sleeve). Overwritten on every re-sync
    # (a live balance, not a sticky tag like institution/account_type above — never
    # "fill blank only"). NULL for CSV/OFX/manual accounts (no connector-reported
    # balance for those — ``analytics._cash_by_account`` derives their cash from the
    # transaction ledger instead) and for a snapshot-sourced account that hasn't synced
    # since this column shipped. Nullable so it auto-ALTERs onto an existing SQLite DB
    # (api/db/session._sync_additive_columns).
    cash_balance_usd: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    # Last successful snapshot that stated this account's holdings / open lots in full
    # (metron-ops#382), stamped whether the stated set was populated or EMPTY. Before
    # these, ``Position.as_of`` was the only sync stamp, so an account that sold
    # everything had no freshness signal at all. NULL = never stated since this shipped.
    holdings_synced_on: Mapped[date | None] = mapped_column(nullable=True)
    open_lots_synced_on: Mapped[date | None] = mapped_column(nullable=True)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())

    portfolio: Mapped[Portfolio] = relationship(back_populates="accounts")
    transactions: Mapped[list[Transaction]] = relationship(back_populates="account", cascade="all, delete-orphan")
    positions: Mapped[list[Position]] = relationship(back_populates="account", cascade="all, delete-orphan")


class Security(Base):
    """Global reference data — NOT tenant-scoped (shared across all tenants)."""

    __tablename__ = "securities"
    __table_args__ = (UniqueConstraint("symbol", "currency", name="uq_security_symbol_ccy"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    symbol: Mapped[str] = mapped_column(String(40), index=True)
    name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    exchange: Mapped[str | None] = mapped_column(String(20), nullable=True)  # broker listing exchange (e.g. SEHK)
    # Symbol yfinance prices this under (foreign listings need an exchange suffix, e.g.
    # 1299 → 1299.HK). Resolved at ingestion via prices.symbology; overridable from Settings.
    yf_symbol: Mapped[str | None] = mapped_column(String(40), nullable=True)
    # No public listing any market-data provider can price — e.g. a 401(k) plan-level
    # CIT (PCKM, the TRP Retirement Blend trust): the broker snapshot is the price
    # authority. Excluded from the published holdings universe so the data spine never
    # asks yfinance for it (config#1029 Flow Doctor storm). Nullable so the column
    # auto-ALTERs onto an existing SQLite DB; NULL/False both mean "listed". NULL is
    # undecided: the universe publish sets True on a held security no vendor ever priced
    # (alpha-engine-config-I16363). False is the operator's ``mark-unlisted --undo``,
    # which that auto-flag never overrides.
    yf_unlisted: Mapped[bool | None] = mapped_column(nullable=True, default=None)
    # First market date the holdings-universe publish found this HELD security with no
    # cached close at all (alpha-engine-config-I16363). The evidence clock for
    # ``data_spine._flag_never_priced``: a security the data spine has still never
    # priced UNPRICED_FLAG_AFTER_SESSIONS later is set ``yf_unlisted`` there. Cleared
    # once any close is cached and by ``mark_unlisted``. NULL = priced, or not yet seen.
    unpriced_since: Mapped[date | None] = mapped_column(nullable=True, default=None)
    asset_class: Mapped[str | None] = mapped_column(String(40), nullable=True)  # equity | etf | cash | …
    sector: Mapped[str | None] = mapped_column(String(60), nullable=True)  # canonical GICS label; resolved lazily
    # Country of domicile (yfinance ``Ticker.info['country']``, Title-Case, e.g.
    # "United States"). Reference data like sector — resolved lazily from the data spine,
    # drives the holdings US-vs-international split. Nullable so the column auto-ALTERs
    # onto an existing SQLite DB; NULL = unclassified coverage gap, never guessed.
    country: Mapped[str | None] = mapped_column(String(60), nullable=True)
    next_earnings_date: Mapped[date | None] = mapped_column(nullable=True)  # cached next earnings; refreshed on demand
    # UTC stamp of the last successful refresh_earnings write for this row (metron-ops#149
    # item 2 — the Calendar tab's "sourced <date>" provenance line). Nullable so it
    # auto-ALTERs onto an existing SQLite DB; NULL until the first post-deploy refresh, same
    # as every other lazily-backfilled reference column on this model.
    next_earnings_sourced_at: Mapped[datetime | None] = mapped_column(nullable=True)


class Transaction(Base):
    """One ledger event — mirrors ``portfolio_analytics.domain.ledger.Transaction``."""

    __tablename__ = "transactions"
    __table_args__ = (UniqueConstraint("tenant_id", "account_id", "source_key", name="uq_txn_source_key"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    account_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    security_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("securities.id"), nullable=True, index=True
    )  # null for pure-cash events (deposit/withdrawal/fee)
    txn_type: Mapped[str] = mapped_column(String(20))  # TxnType.value: BUY/SELL/DIVIDEND/DEPOSIT/…
    quantity: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    price: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    fees: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    amount: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    trade_date: Mapped[date] = mapped_column(index=True)
    source_key: Mapped[str] = mapped_column(String(200))  # idempotency key from the connector (activity_key)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())

    account: Mapped[Account] = relationship(back_populates="transactions")


class Position(Base):
    """Current holding snapshot — mirrors the broker's reported position."""

    __tablename__ = "positions"
    __table_args__ = (UniqueConstraint("account_id", "security_id", name="uq_position_account_security"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    account_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    security_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("securities.id"), index=True)
    quantity: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    avg_cost: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    # Broker-reported native price / market value (IBKR Flex markPrice / positionValue).
    # The valuation fallback when yfinance can't resolve a foreign listing. NULL = none reported.
    market_price: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    market_value_local: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    as_of: Mapped[date] = mapped_column(index=True)

    account: Mapped[Account] = relationship(back_populates="positions")


class ReconciliationBreak(Base):
    """A detected divergence between Metron's persisted state and a fresh broker
    read — the layer-1 custodian-reconciliation record (metron-ops#216).

    One row per distinct break IDENTITY (``break_key`` — an account/type/security
    composite, see ``api.services.reconciliation._break_key``), not per day: the
    nightly job upserts on that key, so a break that reproduces every night updates
    the same row (``break_date`` = first detected, ``updated_at`` = last seen) rather
    than accumulating a new row per day. ``break_key`` is a plain string rather than a
    composite UNIQUE(account_id, break_type, security_id) because ``security_id`` is
    NULL for account-level (cash) breaks, and SQLite/Postgres both treat NULL as
    distinct-from-NULL in a UNIQUE index — a composite constraint would silently admit
    duplicate cash-break rows for the same account. ``resolved_at`` is stamped (never
    deleted) the first run after the break stops reproducing, so this table is a
    durable audit trail, not a live-only view."""

    __tablename__ = "reconciliation_breaks"
    __table_args__ = (UniqueConstraint("break_key", name="uq_reconciliation_break_key"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    account_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    # NULL for an account-level break (cash); set for a per-security break
    # (quantity/cost-basis mismatch, or a position missing on one side).
    security_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("securities.id"), nullable=True, index=True)
    # "quantity" | "cost_basis" | "cash" | "missing_in_metron" | "missing_at_broker"
    break_type: Mapped[str] = mapped_column(String(30))
    break_key: Mapped[str] = mapped_column(String(140), index=True)
    break_date: Mapped[date] = mapped_column(index=True)  # first-detected date; not updated on re-detect
    metron_value: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    broker_value: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    # The tolerance threshold this break exceeded, recorded alongside the values so a
    # later tolerance-tuning change doesn't strand un-reproducible context on old rows.
    tolerance: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    alerted_at: Mapped[datetime | None] = mapped_column(nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(nullable=True)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())

    account: Mapped[Account] = relationship()


class ReconciliationFetchStatus(Base):
    """Per (portfolio, broker) record that a custodian-reconciliation fetch happened —
    the thing layer-1 reconciliation did not keep (metron-ops#274).

    Before this table, reconciliation persisted only its *breaks*. A run that could not
    reach a broker at all left no durable trace, so "this broker has not been reconciled
    since Tuesday" was not a question the system could answer — and the CLI, having no
    way to tell a one-night blip from a week of silence, exited non-zero on both. That
    made a busy upstream and a dead detector produce the identical CRITICAL page
    (2026-08-16 read timeout, 2026-08-20 "statement could not be generated"; both
    recovered unaided on the next nightly run).

    Deliberately keyed on (portfolio, broker) rather than per-run: what the severity
    decision needs is the AGE of the last good fetch, not a run log. ``first_seen_at``
    is the fallback clock so a broker that has never once succeeded still becomes stale
    on the same schedule as one that used to work — without it, a never-successful
    broker has a NULL age and reads as "not stale" forever, which is the failure this
    table exists to prevent, inverted."""

    __tablename__ = "reconciliation_fetch_status"
    __table_args__ = (UniqueConstraint("portfolio_id", "broker", name="uq_reconciliation_fetch_portfolio_broker"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    broker: Mapped[str] = mapped_column(String(30))  # "ibkr_flex" | "snaptrade"
    # Last fetch that actually returned a snapshot we could diff. NULL until the first
    # success ever — see first_seen_at.
    last_success_at: Mapped[datetime | None] = mapped_column(nullable=True)
    last_failure_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # Truncated; the full text is already logged and alerted at failure time. Kept so a
    # stale row says WHY without a journal dig on a box that may have rotated its logs.
    last_error: Mapped[str | None] = mapped_column(String(500), nullable=True)
    consecutive_failures: Mapped[int] = mapped_column(default=0)
    # Row birth = the first time this (portfolio, broker) pair was attempted. The
    # staleness clock falls back to it when last_success_at is NULL.
    first_seen_at: Mapped[datetime] = mapped_column(server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())


class ShadowRecomputeBreak(Base):
    """A detected divergence between the shadow NAV/returns/realized-P&L recompute
    and what production actually served — the layer-3 dashboard-accuracy-verification
    record (metron-ops#218).

    Deliberately a SIBLING of ``ReconciliationBreak`` (layer 1, metron-ops#216), not a
    row in that table: layer-1 breaks are account/security-grained (a broker position
    diverges from Metron's own DB), which is why that table's ``account_id`` is
    NOT NULL with a security-scoped FK — but a shadow-recompute break is
    PORTFOLIO-grained (the shadow engine's independently-aggregated NAV/TWR/realized
    for a whole portfolio on a day diverges from the production-served figure), with
    no natural single account or security to hang it on. Forcing a portfolio-level
    break into the account-shaped table would mean either a sentinel account_id or
    loosening its NOT NULL — both worse than this sibling table, which deliberately
    MIRRORS layer 1's conventions instead: same break-lifecycle shape (``break_key``
    upsert, ``alerted_at``/``resolved_at``, never-deleted audit trail), same
    ``api.services.alerting`` channel, same nightly-job-CLI posture. This is the
    schema-coordination point the epic (metron-ops#210) asks for — one alerting/audit
    convention, two tables shaped for what each layer actually diverges on, rather
    than two ad hoc parallel stores with incompatible shapes."""

    __tablename__ = "shadow_recompute_breaks"
    __table_args__ = (UniqueConstraint("break_key", name="uq_shadow_recompute_break_key"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    # "nav" | "twr" | "realized_pnl"
    break_type: Mapped[str] = mapped_column(String(30))
    break_key: Mapped[str] = mapped_column(String(140), index=True)
    break_date: Mapped[date] = mapped_column(index=True)  # first-detected date; not updated on re-detect
    as_of_date: Mapped[date] = mapped_column(index=True)  # the snapshot/session date being diffed
    production_value: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    shadow_value: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    tolerance: Mapped[float] = mapped_column(Numeric(28, 10), default=0)
    alerted_at: Mapped[datetime | None] = mapped_column(nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(nullable=True)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())

    portfolio: Mapped[Portfolio] = relationship()


class PriceBar(Base):
    """Global EOD price cache — NOT tenant-scoped. One fetch serves all tenants."""

    __tablename__ = "price_bars"
    __table_args__ = (UniqueConstraint("security_id", "bar_date", name="uq_pricebar_security_date"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    security_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("securities.id", ondelete="CASCADE"), index=True)
    bar_date: Mapped[date] = mapped_column(index=True)
    # active_history: the superseded close is loaded before an ORM write replaces it, so
    # ``_record_input_revisions`` can preserve it (metron-ops-I370).
    close: Mapped[float] = mapped_column(Numeric(28, 10), active_history=True)
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    # Lineage of the stored close (metron-ops-I370 / I373), all nullable so they
    # auto-ALTER onto an existing SQLite DB and NULL on every bar cached before them.
    # ``source_ref``: the producer object version it was read from (``InputSource.ref``);
    # ``adjustment_basis``: the price basis that object declared; ``recorded_at``: when
    # Metron stored THIS close. Rewritten together with ``close``, and preserved with the
    # superseded close in ``market_input_revisions`` (hence active_history).
    source_ref: Mapped[str | None] = mapped_column(String(512), nullable=True, active_history=True)
    adjustment_basis: Mapped[str | None] = mapped_column(String(32), nullable=True, active_history=True)
    recorded_at: Mapped[datetime | None] = mapped_column(nullable=True, active_history=True)


class NavSnapshot(Base):
    """A dated portfolio NAV snapshot — the forward-recorded performance series.

    Like robodashboard's snapshot model: market value can't be reconstructed for the
    past from cost basis alone, so NAV history accumulates one day at a time as the
    user refreshes prices (idempotent per day). ``external_flow`` is that day's net
    deposit/withdrawal (portfolio perspective: + in, − out) so time-weighted return can
    neutralize cash-flow timing; ``spy_close`` is captured for the eventual NAV-vs-SPY
    benchmark. Tenant-scoped."""

    __tablename__ = "nav_snapshots"
    __table_args__ = (UniqueConstraint("tenant_id", "portfolio_id", "snap_date", name="uq_navsnapshot_day"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    snap_date: Mapped[date] = mapped_column(index=True)
    nav: Mapped[float] = mapped_column(Numeric(28, 10), active_history=True)
    cost_basis: Mapped[float] = mapped_column(Numeric(28, 10), default=0, active_history=True)
    external_flow: Mapped[float] = mapped_column(Numeric(28, 10), default=0, active_history=True)
    spy_close: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True, active_history=True)
    # Provisional = recorded while ≥1 held FUND leg still carried a pre-snap_date (stale)
    # NAV — its true NAV strikes hours after the EOD run. NULL/False = final/struck. The
    # reconcile pass flips it to False once every fund leg's struck NAV is captured. Nullable
    # so it auto-ALTERs onto the existing SQLite DB (api/db/session._sync_additive_columns).
    provisional: Mapped[bool | None] = mapped_column(nullable=True, default=None, active_history=True)
    # Priced per-holding composition AS OF snap_date — the exact legs that summed to ``nav``,
    # so a restatement swaps one stale leg's price WITHOUT re-deriving composition (which is
    # impossible for snapshot-only SnapTrade accounts with no trade ledger). JSON; see
    # performance._composition for the shape. Nullable → auto-ALTER.
    composition: Mapped[dict | None] = mapped_column(JSON, nullable=True, default=None, active_history=True)
    # The legs of ``nav`` that were NOT valued from inputs dated on/before ``snap_date``
    # (metron-ops-I370): a list of ``{"ticker", "input": "price"|"fx", "reason"}``. NULL or
    # empty = every leg used an as-of close and an as-of FX rate, i.e. an EXACT historical
    # valuation. Non-empty = an ESTIMATE (a current price carried back, a later FX rate, or
    # an unconvertible leg excluded) — never presented as exact. Nullable → auto-ALTER.
    estimated_inputs: Mapped[list[dict[str, object]] | None] = mapped_column(
        JSON(none_as_null=True), nullable=True, default=None, active_history=True
    )
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class AccountNavSnapshot(Base):
    """A dated per-ACCOUNT NAV snapshot — the account-grain sibling of ``NavSnapshot``.

    Forward-recorded daily (additive; it does NOT replace the portfolio snapshot). Per-account
    NAV history can't be reconstructed for snapshot-sourced accounts (IBKR Flex / SnapTrade
    report current positions, not a per-account activity feed), so account-level performance
    can only accrue going forward — this table starts that accrual. Summing the rows for a
    selected set of accounts on a given day gives that subset's NAV. Tenant-scoped."""

    __tablename__ = "account_nav_snapshots"
    __table_args__ = (
        UniqueConstraint("tenant_id", "account_id", "snap_date", name="uq_account_navsnapshot_day"),
    )

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    account_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    snap_date: Mapped[date] = mapped_column(index=True)
    nav: Mapped[float] = mapped_column(Numeric(28, 10), active_history=True)
    cost_basis: Mapped[float] = mapped_column(Numeric(28, 10), default=0, active_history=True)
    external_flow: Mapped[float] = mapped_column(Numeric(28, 10), default=0, active_history=True)
    spy_close: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True, active_history=True)
    # See NavSnapshot — same provisional/composition semantics at account grain.
    provisional: Mapped[bool | None] = mapped_column(nullable=True, default=None, active_history=True)
    composition: Mapped[dict | None] = mapped_column(JSON, nullable=True, default=None, active_history=True)
    # Account-basis inputs (metron-ops#371, MET-03 slice 3). ``nav`` above is priced holdings
    # only; the account basis needs the cash the same day and where it came from, and that
    # history can only accrue forward. NULL = not observed (a row from before this column, or
    # a snapshot-sourced account that has not synced a balance). Never read NULL as zero.
    cash_usd: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True, default=None)
    cash_source: Mapped[str | None] = mapped_column(String(16), nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class NavSnapshotRevision(Base):
    """The append-only record of every dated valuation a NAV snapshot row ever SERVED
    (metron-ops-I370).

    ``nav_snapshots`` / ``account_nav_snapshots`` hold one row per day, and several writers
    rewrite that row in place: nightly reconstruction re-upserts month-end and flow dates,
    the provisional pass restates a fund leg, the repair pass deletes an outlier, maintenance
    scripts re-price a gap. Before this table each of those erased the value that had been
    served for that date — there was no way to say what a user saw yesterday or to replay
    it. Now the prior values are appended here, in the same flush, every time a tracked
    field changes or the row is deleted (``api.db.models._record_nav_revisions``, a
    ``before_flush`` hook, so no writer can bypass it). The live row is the CURRENT revision;
    this table is every superseded one, numbered per (kind, scope, snap_date).

    Never updated or deleted by application code. ``snapshot_id`` deliberately carries no FK,
    so a revision outlives a deleted snapshot row; tenant/portfolio deletion still cascades.
    """

    __tablename__ = "nav_snapshot_revisions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    # NULL for a portfolio-grain snapshot; the account for an account-grain one.
    account_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    kind: Mapped[str] = mapped_column(String(16))  # "portfolio" | "account"
    snapshot_id: Mapped[uuid.UUID] = mapped_column(Uuid, index=True)
    snap_date: Mapped[date] = mapped_column(index=True)
    # 1 = the first value this date ever served, 2 = the one after that, ...
    revision: Mapped[int] = mapped_column()
    change: Mapped[str] = mapped_column(String(16))  # "update" | "delete"
    nav: Mapped[float] = mapped_column(Numeric(28, 10))
    cost_basis: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    external_flow: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    spy_close: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    provisional: Mapped[bool | None] = mapped_column(nullable=True)
    composition: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    estimated_inputs: Mapped[list | None] = mapped_column(JSON(none_as_null=True), nullable=True)
    # When the superseded value was first written, and when it stopped being served.
    recorded_at: Mapped[datetime | None] = mapped_column(nullable=True)
    superseded_at: Mapped[datetime] = mapped_column(server_default=func.now())


#: The fields whose change makes a served valuation a different valuation.
_NAV_REVISION_FIELDS = (
    "nav", "cost_basis", "external_flow", "spy_close", "provisional", "composition", "estimated_inputs",
)
_NAV_QUANTUM = Decimal("1e-10")  # Numeric(28, 10): compare at the precision actually stored


def _same(field: str, old, new) -> bool:  # noqa: ANN001
    if old is None or new is None:
        return old is None and new is None
    if field in ("nav", "cost_basis", "external_flow", "spy_close"):
        return Decimal(str(old)).quantize(_NAV_QUANTUM) == Decimal(str(new)).quantize(_NAV_QUANTUM)
    return old == new


def same_stored_input(old: object, new: object) -> bool:
    """Whether two closes/rates are the same value at the stored Numeric(28, 10)
    precision — the comparison the revision hook makes, for writers deciding whether an
    incoming value replaces the stored one (and so whether its lineage does too)."""
    return _same("nav", old, new)


def _prior_values(obj) -> dict | None:  # noqa: ANN001
    """The committed values of ``obj``'s tracked fields, or None when none changed."""
    state = sa_inspect(obj)
    prior: dict = {}
    changed = False
    for field in _NAV_REVISION_FIELDS:
        if field not in state.attrs:
            continue
        hist = state.attrs[field].history
        current = getattr(obj, field)
        if hist.deleted:
            old = hist.deleted[0]
            # The estimate stamp is carried on the revision but does not by itself make a
            # different valuation: re-stamping an unchanged value is not a restatement.
            if field != "estimated_inputs" and not _same(field, old, current):
                changed = True
            prior[field] = old
        else:
            prior[field] = current
    return prior if changed else None


def _committed_values(obj) -> dict:  # noqa: ANN001
    state = sa_inspect(obj)
    out: dict = {}
    for field in _NAV_REVISION_FIELDS:
        if field not in state.attrs:
            continue
        hist = state.attrs[field].history
        out[field] = hist.deleted[0] if hist.deleted else getattr(obj, field)
    return out


def _record_nav_revisions(session, flush_context, instances) -> None:  # noqa: ANN001
    """Append the superseded valuation of every changed/deleted NAV snapshot row."""
    # The tracked columns are mapped with ``active_history=True``, so an attribute that was
    # expired (e.g. after a commit) still loads its old value before being overwritten —
    # without that, ``history.deleted`` would be empty and the change would go unrecorded.
    pending: list[tuple[object, str, dict]] = []
    for obj in session.dirty:
        if isinstance(obj, (NavSnapshot, AccountNavSnapshot)) and sa_inspect(obj).has_identity:
            prior = _prior_values(obj)
            if prior is not None:
                pending.append((obj, "update", prior))
    for obj in session.deleted:
        if isinstance(obj, (NavSnapshot, AccountNavSnapshot)):
            pending.append((obj, "delete", _committed_values(obj)))
    if not pending:
        return
    next_rev: dict[tuple, int] = {}
    with session.no_autoflush:
        for obj, change, values in pending:
            account_id = getattr(obj, "account_id", None)
            kind = "account" if isinstance(obj, AccountNavSnapshot) else "portfolio"
            scope = (kind, obj.tenant_id, obj.portfolio_id, account_id, obj.snap_date)
            if scope not in next_rev:
                current_max = session.execute(
                    select(func.max(NavSnapshotRevision.revision)).where(
                        NavSnapshotRevision.tenant_id == obj.tenant_id,
                        NavSnapshotRevision.portfolio_id == obj.portfolio_id,
                        NavSnapshotRevision.kind == kind,
                        (NavSnapshotRevision.account_id == account_id)
                        if account_id is not None
                        else NavSnapshotRevision.account_id.is_(None),
                        NavSnapshotRevision.snap_date == obj.snap_date,
                    )
                ).scalar()
                next_rev[scope] = (current_max or 0) + 1
            session.add(
                NavSnapshotRevision(
                    tenant_id=obj.tenant_id,
                    portfolio_id=obj.portfolio_id,
                    account_id=account_id,
                    kind=kind,
                    snapshot_id=obj.id,
                    snap_date=obj.snap_date,
                    revision=next_rev[scope],
                    change=change,
                    recorded_at=getattr(obj, "created_at", None),
                    **values,
                )
            )
            next_rev[scope] += 1


event.listen(OrmSession, "before_flush", _record_nav_revisions)


class IntradayLegSnapshot(Base):
    """A dated portfolio overnight/intraday/day P&L decomposition (metron-ops#87).

    Forward-recorded once per trading day from the intraday spine (Day = Overnight
    [open vs prior close] + Intraday [last vs open]), so the history of how much of the
    portfolio's return arrives overnight vs during the session accrues over time — it can't
    be reconstructed (the spine keeps only the latest snapshot). Skipped (never fabricated)
    when the feed is unavailable. Tenant-scoped; one row per (portfolio, snap_date)."""

    __tablename__ = "intraday_leg_snapshots"
    __table_args__ = (
        UniqueConstraint("tenant_id", "portfolio_id", "snap_date", name="uq_intraday_leg_day"),
    )

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    snap_date: Mapped[date] = mapped_column(index=True)
    # Fractions (e.g. 0.004 = +0.4%); base-currency gains; prev-close market value (the base
    # the % are over). Nullable — a leg without a usable quote is excluded, not zeroed.
    overnight_pct: Mapped[float | None] = mapped_column(Numeric(18, 10), nullable=True)
    intraday_pct: Mapped[float | None] = mapped_column(Numeric(18, 10), nullable=True)
    day_pct: Mapped[float | None] = mapped_column(Numeric(18, 10), nullable=True)
    overnight_gain: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    intraday_gain: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    day_gain: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    prev_mv: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    n_priced: Mapped[int] = mapped_column(default=0)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class RealizedLot(Base):
    """A broker-reported closed lot — authoritative realized capital gain.

    Some brokers (IBKR) emit FIFO-computed realized P&L per closed lot (the Flex query's
    Closed Lots / ``fifoPnlRealized``) but NO replayable trade activity feed, and IBKR
    computes the gain using the FULL lot history — so a sale this year of a lot bought
    years ago carries its correct realized gain regardless of how far back the import
    window reaches. We persist these lots verbatim and surface them in the realized /
    Tax views ALONGSIDE the FIFO-from-transactions reconstruction used for activity-feed
    brokers — never both for the same account (an account with stored lots is excluded
    from the transaction replay). Synthesized closes instead have NULL proceeds and
    preserve historical holdings only; they do not participate in gain reporting or
    suppress transaction replay. Idempotent on ``lot_key`` (metron-ops#81). Tenant-scoped."""

    __tablename__ = "realized_lots"
    __table_args__ = (UniqueConstraint("tenant_id", "lot_key", name="uq_realized_lot"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    account_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    ticker: Mapped[str] = mapped_column(index=True)
    open_date: Mapped[date]
    close_date: Mapped[date] = mapped_column(index=True)
    quantity: Mapped[float] = mapped_column(Numeric(28, 10))
    # Synthesized closes preserve holding history but have no known sale proceeds.
    proceeds: Mapped[float | None] = mapped_column(Numeric(28, 10), nullable=True)
    cost_basis: Mapped[float] = mapped_column(Numeric(28, 10))  # native currency
    currency: Mapped[str] = mapped_column(default="USD")
    source: Mapped[str] = mapped_column(default="")  # connector source (e.g. ibkr_flex)
    lot_key: Mapped[str] = mapped_column(index=True)  # stable identity for idempotent union
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class OpenLot(Base):
    """A still-open tax lot of a holding, from broker lot-level Open Positions.

    Carries the lot's ``open_date`` so the historical position timeline — and thus a real
    NAV/TWR history — can be reconstructed for snapshot-sourced accounts (IBKR/SnapTrade)
    that have no replayable trade feed (metron-ops#74). Replaced per account each sync
    (point-in-time snapshot, like ``positions``). Tenant-scoped."""

    __tablename__ = "open_lots"

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    account_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    ticker: Mapped[str] = mapped_column(index=True)
    quantity: Mapped[float] = mapped_column(Numeric(28, 10))
    open_date: Mapped[date] = mapped_column(index=True)
    cost_basis: Mapped[float] = mapped_column(Numeric(28, 10))  # total native cost of this lot
    currency: Mapped[str] = mapped_column(default="USD")
    source: Mapped[str] = mapped_column(default="")
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class FxRate(Base):
    """Global FX rate cache — ``rate`` is USD (the canonical base) per 1 unit of
    ``currency`` for ``rate_date`` (e.g. HKD → 0.128). NOT tenant-scoped: one fetch of
    ``HKDUSD=X`` serves every tenant, mirroring ``price_bars``. USD itself is never
    stored (its rate is the identity 1.0)."""

    __tablename__ = "fx_rates"
    __table_args__ = (UniqueConstraint("currency", "rate_date", name="uq_fxrate_ccy_date"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    currency: Mapped[str] = mapped_column(String(3), index=True)  # ISO-4217 quote currency
    base: Mapped[str] = mapped_column(String(3), default="USD")   # rate is `base` per 1 `currency`
    rate_date: Mapped[date] = mapped_column(index=True)
    rate: Mapped[float] = mapped_column(Numeric(28, 10), active_history=True)  # see PriceBar.close
    # Lineage of the stored rate; see PriceBar.source_ref / recorded_at.
    source_ref: Mapped[str | None] = mapped_column(String(512), nullable=True, active_history=True)
    recorded_at: Mapped[datetime | None] = mapped_column(nullable=True, active_history=True)


class MarketInputRevision(Base):
    """The append-only record of every cached close or FX rate that was REPLACED
    (metron-ops-I370).

    ``price_bars`` and ``fx_rates`` hold one row per (security|currency, day) and are
    rewritten in place when a source revises a value: the backfill upsert overwrites a
    close that differs, the latest refresh overwrites a same-day close or rate. A dated NAV
    valuation preserved in ``nav_snapshot_revisions`` was computed from those inputs, so
    without this table the value it used was lost on the next revision and the served
    number could not be replayed from stored inputs. The live row is the CURRENT value;
    this table is every superseded one, with when it stopped being current.

    Written by ``prices._upsert_price_bars`` (the Core upsert, which no ORM hook sees) and
    by the ``before_flush`` hook ``_record_input_revisions`` (every ORM update or delete).
    Never updated or deleted by application code. No FK to ``securities``, so a revision
    outlives the row it describes."""

    __tablename__ = "market_input_revisions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    kind: Mapped[str] = mapped_column(String(8))  # "price" | "fx"
    # The security for a close; NULL for an FX rate.
    security_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    # The close's currency, or the FX quote currency (``base`` per 1 ``currency``).
    currency: Mapped[str | None] = mapped_column(String(3), nullable=True, index=True)
    base: Mapped[str | None] = mapped_column(String(3), nullable=True)
    obs_date: Mapped[date] = mapped_column(index=True)  # bar_date / rate_date
    value: Mapped[float] = mapped_column(Numeric(28, 10))  # the superseded close / rate
    change: Mapped[str] = mapped_column(String(16))  # "update" | "delete"
    superseded_at: Mapped[datetime] = mapped_column(server_default=func.now())
    # The superseded value's own lineage, copied from the live row it was replaced in:
    # the producer object version it was read from, its price basis (closes only), and
    # when Metron had recorded it. NULL for a value cached before lineage was kept.
    source_ref: Mapped[str | None] = mapped_column(String(512), nullable=True)
    adjustment_basis: Mapped[str | None] = mapped_column(String(32), nullable=True)
    recorded_at: Mapped[datetime | None] = mapped_column(nullable=True)


def _prior(obj: PriceBar | FxRate, attr: str) -> object:
    """The value ``attr`` held before this flush: the superseded one when the same flush
    rewrites it alongside the close, else the (unchanged) current one."""
    hist = sa_inspect(obj).attrs[attr].history
    return hist.deleted[0] if hist.deleted else getattr(obj, attr)


def _input_revision(obj: PriceBar | FxRate, value: object, change: str) -> MarketInputRevision:
    if isinstance(obj, PriceBar):
        return MarketInputRevision(
            kind="price", security_id=obj.security_id, currency=obj.currency, obs_date=obj.bar_date,
            value=value, change=change, source_ref=_prior(obj, "source_ref"),
            adjustment_basis=_prior(obj, "adjustment_basis"), recorded_at=_prior(obj, "recorded_at"),
        )
    return MarketInputRevision(
        kind="fx", currency=obj.currency, base=obj.base, obs_date=obj.rate_date, value=value, change=change,
        source_ref=_prior(obj, "source_ref"), recorded_at=_prior(obj, "recorded_at"),
    )


def _record_input_revisions(session, flush_context, instances) -> None:  # noqa: ANN001
    """Append the superseded close/rate of every ORM-changed or -deleted cached input."""
    pending: list[MarketInputRevision] = []
    for obj in session.dirty:
        if isinstance(obj, (PriceBar, FxRate)) and sa_inspect(obj).has_identity:
            field = "close" if isinstance(obj, PriceBar) else "rate"
            hist = sa_inspect(obj).attrs[field].history
            # Compared at the stored Numeric(28, 10) precision, as ``_same`` compares a NAV.
            if hist.deleted and hist.deleted[0] is not None and not _same("nav", hist.deleted[0], getattr(obj, field)):
                pending.append(_input_revision(obj, hist.deleted[0], "update"))
    for obj in session.deleted:
        if isinstance(obj, (PriceBar, FxRate)):
            field = "close" if isinstance(obj, PriceBar) else "rate"
            hist = sa_inspect(obj).attrs[field].history
            pending.append(_input_revision(obj, hist.deleted[0] if hist.deleted else getattr(obj, field), "delete"))
    if pending:
        session.add_all(pending)


event.listen(OrmSession, "before_flush", _record_input_revisions)


class InvestorPreferences(Base):
    """Per-portfolio investor preferences set from the public Settings page. One row
    per portfolio (tenant-scoped). All fields nullable so a portfolio without a saved
    preference simply uses defaults — the row is created lazily on first PUT."""

    __tablename__ = "investor_preferences"
    __table_args__ = (UniqueConstraint("tenant_id", "portfolio_id", name="uq_investorpref_portfolio"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    # risk_tolerance / objective: UI inputs retired pre-registration (metron-ops-I174,
    # 2026-07-09) — suitability-style fields aren't collected while unregistered.
    # Columns + stored values kept (no destructive migration); the API contract still
    # round-trips them so the inputs can return with the registered tier.
    risk_tolerance: Mapped[str | None] = mapped_column(String(20), nullable=True)  # conservative | moderate | aggressive
    objective: Mapped[str | None] = mapped_column(String(20), nullable=True)  # income | growth | balanced
    notes: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    # Comma-separated SnapTrade authorization ids this portfolio's sync SKIPS
    # (linked = synced by default; exclusion = the opt-out for a broker sourced
    # elsewhere, e.g. IBKR via Flex). Keyed by stable connection id, never by
    # institution-name matching. (The legacy snaptrade_institutions column may
    # still exist physically in older SQLite files; it is unmapped and unread.)
    snaptrade_excluded_connections: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    # Comma-separated ``broker:external_id`` keys of broker accounts the user DELETED.
    # Enforced at the persist_snapshot chokepoint so no future import (SnapTrade, Flex,
    # CSV/OFX re-upload) silently resurrects a deleted account. The account-level
    # sibling of snaptrade_excluded_connections; restore via the Settings page.
    excluded_account_keys: Mapped[str | None] = mapped_column(String(4000), nullable=True)
    # Comma-separated account UUIDs — the saved accounts-panel selection. Pages landing
    # without an explicit ``?account_id=`` apply this, so the selection survives
    # reloads/devices. NULL/empty = whole portfolio.
    selected_account_ids: Mapped[str | None] = mapped_column(String(4000), nullable=True)
    # The SINGLE user-facing switch for the live intraday price overlay (Settings). NULL/True
    # = ON — the default since 2026-11-05 — overlay the ~15-min-delayed intraday last-price on
    # held positions while the app is open; False = opt out, values come from the EOD close. Subordinate to feed entitlement (a no-feed tier
    # never offers it: overlay applies iff feed_entitled AND intraday_enabled). Nullable so the
    # column auto-ALTERs onto an existing SQLite DB; NULL reads as ON.
    intraday_enabled: Mapped[bool | None] = mapped_column(nullable=True, default=None)
    # Saved Holdings-table view (metron-ops#114): grouping mode (asset/classification/account),
    # the visible metric-band set (comma-separated), and the combine-across-accounts toggle.
    # All nullable → auto-ALTER onto the existing SQLite DB; NULL = the page default.
    holdings_grouping: Mapped[str | None] = mapped_column(String(20), nullable=True)
    holdings_visible_bands: Mapped[str | None] = mapped_column(String(120), nullable=True)
    holdings_combine_by_account: Mapped[bool | None] = mapped_column(nullable=True, default=None)
    # Hidden instrument types — the faceted type-filter chips (metron-ops#115), comma-separated
    # security_type keys. NULL/empty = nothing hidden (all types shown).
    holdings_hidden_types: Mapped[str | None] = mapped_column(String(120), nullable=True)
    # Holdings valuation regime (metron-ops#153): "live" | "settled". NULL = the page default
    # (live when the feed + intraday toggle allow it, settled otherwise). Nullable → auto-ALTER.
    holdings_valuation: Mapped[str | None] = mapped_column(String(12), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())


class WatchlistItem(Base):
    """A ticker the user is tracking but doesn't necessarily hold (metron-ops#42).

    Positions-optional: lets the product be useful with zero account data. In the
    no-feed beta the watchlist is read-only/illustrative — symbol + reference data
    (name / sector / next earnings, from the Security master) but NO live price (the
    licensed feed is a Pro cost). Tenant + portfolio scoped."""

    __tablename__ = "watchlist_items"
    __table_args__ = (UniqueConstraint("tenant_id", "portfolio_id", "symbol", name="uq_watchlist_symbol"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    symbol: Mapped[str] = mapped_column(String(40))
    note: Mapped[str | None] = mapped_column(String(200), nullable=True)  # optional user label/thesis
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class SecurityLabel(Base):
    """A user-set display label/alias for a symbol (metron-ops#47).

    Bonds / CDs surface as an opaque numeric CUSIP; this lets the user attach a readable
    name so they can tell what a holding is. Tenant-scoped (keyed by symbol, matching how
    holdings are addressed) so it never leaks across tenants and a re-import never
    clobbers it. New table → auto-created on the personal SQLite (no migration)."""

    __tablename__ = "security_labels"
    __table_args__ = (UniqueConstraint("tenant_id", "symbol", name="uq_security_label_symbol"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    symbol: Mapped[str] = mapped_column(String(40))
    label: Mapped[str] = mapped_column(String(120))
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())


class SecurityClassification(Base):
    """A user-set GICS-sector / country-of-domicile override for a symbol.

    Sector + country are reference data sourced from the data spine (yfinance), but the
    source can't classify everything — a numeric-CUSIP bond, an illiquid foreign listing,
    a fund — leaving the holding in the honest "Unclassified" bucket of the Allocation
    breakdown. This lets the user fill (or correct) that gap so their geo/sector mix is
    complete. TENANT-SCOPED (keyed by symbol, like ``security_labels``): it overlays the
    user's own view without mutating the global ``securities`` reference row that every
    tenant shares. ``sector`` / ``country`` / ``instrument_type`` are independently nullable
    — setting one leaves the others untouched; clearing all deletes the row. New table →
    auto-created on the personal SQLite (no migration)."""

    __tablename__ = "security_classifications"
    __table_args__ = (UniqueConstraint("tenant_id", "symbol", name="uq_security_classification_symbol"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    symbol: Mapped[str] = mapped_column(String(40))
    sector: Mapped[str | None] = mapped_column(String(80), nullable=True)
    country: Mapped[str | None] = mapped_column(String(80), nullable=True)
    # The asset-class override (metron-ops#115) — corrects a misclassified instrument type
    # (e.g. a brokered CD the source booked as a generic bond). Nullable → auto-ALTERs onto
    # the existing SQLite DB; one of classify_security_type's values.
    instrument_type: Mapped[str | None] = mapped_column(String(20), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())


class WalletAddress(Base):
    """A crypto wallet address this portfolio tracks (metron-ops#111).

    The standalone crypto page is decoupled from the broker/EOD holdings axis (crypto is
    24/7, no market close). The user manages addresses here; Metron PUBLISHES the deduped
    set to S3 (``metron/crypto/wallet_addresses.json``) and the ``nousergon-data`` producer
    reads it, queries the chain for balances, and writes ``crypto/holdings.json`` back — so
    Metron itself makes NO chain calls (the data-spine invariant). Balances join back to
    these rows by ``(chain, address)``. Tenant + portfolio scoped; new table → auto-created
    on the personal SQLite (no migration)."""

    __tablename__ = "wallet_addresses"
    __table_args__ = (
        UniqueConstraint("tenant_id", "portfolio_id", "chain", "address", name="uq_wallet_address"),
    )

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    chain: Mapped[str] = mapped_column(String(10))     # "BTC" | "ETH"
    address: Mapped[str] = mapped_column(String(120))  # on-chain address (native format per chain)
    label: Mapped[str | None] = mapped_column(String(120), nullable=True)  # optional user label
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class CryptoValueSnapshot(Base):
    """A dated total-crypto-value snapshot for one portfolio (metron-ops#111).

    Forward-recorded once per UTC day from the synced ``crypto/holdings.json`` total, like
    ``NavSnapshot`` for equities — crypto value can't be reconstructed for the past from the
    current chain balance alone, so history accrues one day at a time. Recorded idempotently
    when the crypto page is viewed with a fresh artifact; never fabricated when the feed is
    absent. Tenant + portfolio scoped; one row per (portfolio, snap_date)."""

    __tablename__ = "crypto_value_snapshots"
    __table_args__ = (
        UniqueConstraint("tenant_id", "portfolio_id", "snap_date", name="uq_crypto_value_snapshot_day"),
    )

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    snap_date: Mapped[date] = mapped_column(index=True)
    value_usd: Mapped[float] = mapped_column(Numeric(28, 10))
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class Event(Base):
    """A single self-hosted analytics event — the generic funnel event sink (metron-ops#34).

    Brian's "self-hosted analytics" = event-level instrumentation with NO third-party
    tracker (Cloudflare Web Analytics already covers page-views). This is the FOUNDATION
    the later product surfaces call: a new event type is just a new ``event_name`` value +
    a ``props`` payload, so #30/#32 extend the funnel with ZERO schema migration.

    Deliberately NOT tenant-scoped, and ``user_id`` is nullable: the events this table is
    built for fire in the PRE-AUTH funnel (waitlist → signup → activation), before a tenant
    or user exists. ``session_id`` is the anonymous funnel key that stitches a visitor's
    events together across that boundary; once a user is known, ``user_id`` is attached so
    a completed signup can be tied back to its earlier anonymous ``session_id``. This is
    operator-level product analytics (one funnel across all visitors), the same "global,
    not per-tenant" property ``securities`` / ``price_bars`` have — so it never sits behind
    Postgres RLS and no tenant can read another's (there is no tenant on the row).

    New table → auto-created on the personal SQLite via ``create_all`` (no migration); on
    Postgres it is added by Alembic like every other table."""

    __tablename__ = "events"

    id: Mapped[uuid.UUID] = _uuid_pk()
    # When the event occurred (server receipt time). Indexed — the funnel read filters and
    # groups by a [start, end) window over this column.
    ts: Mapped[datetime] = mapped_column(server_default=func.now(), index=True)
    # Anonymous funnel key: the visitor's session, stitching pre-auth events together. Set
    # by the caller (a cookie/opaque id from the web tier); never a secret, never PII.
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    # The authenticated user once known (post-signup); NULL for the pre-auth funnel. Kept as
    # a plain nullable id (NOT a FK) so an event survives independently of the users table —
    # funnel history must not be cascade-deleted when a user row is removed, and the pre-auth
    # events reference no user row at all.
    user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    # The event type, e.g. "signup_submitted" / "demo_viewed". New event types are just new
    # values here — that is the whole point of the generic sink (no per-event migration).
    event_name: Mapped[str] = mapped_column(String(80), index=True)
    # Arbitrary structured payload (referrer, wedge, step, …). JSON so any surface can attach
    # its own context without a schema change; never holds secrets/PII by contract.
    props: Mapped[dict] = mapped_column(JSON, default=dict)


class PlanTarget(Base):
    """User-authored per-security plan targets (metron-ops-I311) — "the user types the
    number; Metron does the arithmetic" (intelligence-doctrine layer 2 exemption).

    Deliberately NOT the same object as ``metron_ext``'s advisor-profile
    ``target_allocation`` (a private, coarse us_equity/international allocation used for
    suitability-flavored guidance): this table is PUBLIC, per-security, and mechanical —
    no suitability field reaches it, and nothing here is ever pre-filled or suggested by
    Metron (a test asserts the empty state carries no default). One row per portfolio.
    """

    __tablename__ = "plan_targets"
    __table_args__ = (UniqueConstraint("tenant_id", "portfolio_id", name="uq_plantarget_portfolio"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    # [{"symbol": "AAPL", "weight": 0.10}, ...] — the user's own list, in the order they
    # entered it (rows in every downstream view are ordered by THIS list, never by score).
    # Weights sum to <= 1 (enforced at the API boundary, not here — the DB stores whatever
    # was last validated-and-saved).
    targets: Mapped[list] = mapped_column(JSON, default=list)
    # Fraction cap on any one position's post-purchase weight, user-set. NULL = no cap.
    max_single_position: Mapped[float | None] = mapped_column(nullable=True)
    # A line smaller than this is dropped rather than shrunk, user-set. NULL = no minimum.
    min_line_usd: Mapped[float | None] = mapped_column(nullable=True)
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())


class RetirementGoal(Base):
    """One user-authored retirement goal per portfolio (metron-ops-I316).

    Every column is user-typed and nullable — no defaults, no pre-fill. This is the
    doctrine layer-2 exemption (``docs/intelligence-doctrine.md``, positioning §3c.2):
    a user-authored target is not a suitability input, so ``api.services.goal``
    evaluating the portfolio against these numbers is arithmetic, not advice. Metron
    never suggests the target amount, the date, or the withdrawal rate — the row
    exists only after the user has typed at least one value in via ``PUT
    /portfolios/{id}/goal``."""

    __tablename__ = "retirement_goal"
    __table_args__ = (UniqueConstraint("tenant_id", "portfolio_id", name="uq_retirement_goal_portfolio"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tenants.id", ondelete="CASCADE"), index=True)
    portfolio_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("portfolios.id", ondelete="CASCADE"), index=True)
    target_amount_usd: Mapped[float | None] = mapped_column(Numeric(28, 2), nullable=True)
    target_date: Mapped[date | None] = mapped_column(nullable=True)
    annual_contribution_usd: Mapped[float | None] = mapped_column(Numeric(28, 2), nullable=True)
    # A fraction, e.g. 0.04 for "the 4% rule" — never pre-filled with 0.04 or any other
    # value; the user types their own planned withdrawal rate.
    withdrawal_rate: Mapped[float | None] = mapped_column(Numeric(6, 4), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=func.now())


class ExternalDemoInvite(Base):
    """A single-use invite to the external user demo (metron-ops-I310).

    Operator-level, NOT tenant-scoped (like ``events``): an invite grants a read-only,
    entitlement-pinned view of the shared demo household, never access to any tenant's
    data. Only a SHA-256 digest of the code is stored; the plaintext is returned once, at
    creation. No email or other PII is recorded — the invite is a bearer capability."""

    __tablename__ = "external_demo_invites"

    id: Mapped[uuid.UUID] = _uuid_pk()
    code_digest: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = mapped_column()
    expires_at: Mapped[datetime] = mapped_column()
    # Set exactly once, by a conditional UPDATE, when the code is redeemed (single use).
    redeemed_at: Mapped[datetime | None] = mapped_column(nullable=True)


class ExternalDemoSession(Base):
    """A server-side external-demo session minted by redeeming an invite (metron-ops-I310).

    Opaque bearer token; only its SHA-256 digest is stored, so a database read cannot be
    replayed as a session. Revocable by deleting the row, and dead for every row whenever
    ``EXTERNAL_DEMO_RELEASED`` is off."""

    __tablename__ = "external_demo_sessions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    token_digest: Mapped[str] = mapped_column(String(64), unique=True)
    invite_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("external_demo_invites.id", ondelete="CASCADE"), index=True
    )
    created_at: Mapped[datetime] = mapped_column()
    expires_at: Mapped[datetime] = mapped_column()


class GlanceLatencyDaily(Base):
    """One row per trading day: the glance aggregate endpoint's server-side p95 latency
    (metron-ops-I327, Stage A exit gate O2 — ``GET /portfolios/{id}/glance`` p95 <= 1.0 s
    over a trading day). NOT per-request — the per-request record is the router's
    ``glance composed`` / ``glance failed`` log line; this table is the durably queryable
    RESULT of running ``scripts/glance_p95.py`` against that log for one trading day, so
    ``/meta/status`` can surface the number without anyone running an ad-hoc query.
    Operator-level (not tenant-scoped): the figure is deployment-wide, like every other
    ``/meta/status`` field. Upserted by the script (one row per ``trading_day``); its
    absence is the "not-measured" state — never rendered as zero or green."""

    __tablename__ = "glance_latency_daily"

    id: Mapped[uuid.UUID] = _uuid_pk()
    trading_day: Mapped[date] = mapped_column(unique=True, index=True)
    p95_ms: Mapped[float] = mapped_column(Numeric(10, 2))
    n: Mapped[int] = mapped_column()
    computed_at: Mapped[datetime] = mapped_column(server_default=func.now())


class GlanceP95RunLog(Base):
    """One row per ``scripts/glance_p95.py --record`` invocation (metron-ops-I341) —
    the EXECUTION record, distinct from ``GlanceLatencyDaily``'s DATA record.

    ``GlanceLatencyDaily`` only ever gains a row when a day is genuinely measured
    (``glance_latency.record`` refuses to persist a not-measured day by design), so a
    missing ``GlanceLatencyDaily`` row is ambiguous on its own: it reads identically
    whether the scheduled timer never fired, or it fired and found zero glance traffic
    that day. This table removes that ambiguity — every invocation appends a row here
    regardless of outcome (``measured`` / ``not-measured`` / ``error``), so "the timer
    didn't run" (no row at all, or the newest row older than the schedule's period) is
    distinguishable from "it ran and there was nothing to measure" (a fresh
    ``not-measured`` row). Append-only, never upserted — each invocation is its own
    fact."""

    __tablename__ = "glance_p95_run_log"

    id: Mapped[uuid.UUID] = _uuid_pk()
    ran_at: Mapped[datetime] = mapped_column(server_default=func.now(), index=True)
    target_day: Mapped[date] = mapped_column()
    status: Mapped[str] = mapped_column(String(16))  # "measured" | "not-measured" | "error"
    n: Mapped[int | None] = mapped_column(nullable=True)
    p95_ms: Mapped[float | None] = mapped_column(Numeric(10, 2), nullable=True)
    error: Mapped[str | None] = mapped_column(String(2000), nullable=True)
