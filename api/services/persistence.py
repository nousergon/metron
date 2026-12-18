"""Persist a connector's canonical snapshot into the multi-tenant store.

The single bridge between the engine's source-agnostic ``ConnectorSnapshot``
(``portfolio_analytics.ingestion``) and the API's relational schema
(``api.db.models``). Every connector — CSV today, IBKR Flex / SnapTrade next — lands
through this one function, so the merge rules live in exactly one place.

Merge semantics mirror the engine's silver store (``ingestion.store``), re-expressed
per-tenant in SQL:

  * **securities** — global, identity-based **upsert** by ``(symbol, currency)``. One
    instrument master shared across all tenants (the cost-is-per-universe property).
  * **accounts** — **upsert** by ``(tenant_id, broker, external_id, identity_scope)``
    under the target portfolio; a re-import updates the label, never duplicates the
    account. For sources with a brokerage-assigned stable external id (IBKR Flex,
    SnapTrade, OFX), the scope is the tenant and a match under a different portfolio
    reparents the row to the one being synced, so re-syncing the same real account
    elsewhere moves it rather than orphaning it (metron-ops#192). CSV/manual entry's
    external id is a free-text label, so its scope is the portfolio: the same label in
    another portfolio is another account (metron-ops#383).
  * **transactions** — immutable **events**, unioned by ``source_key`` so a re-upload
    of an overlapping CSV is idempotent (already-seen rows are skipped, not doubled).

Positions are deliberately NOT written here for transaction-sourced snapshots — they
are derived from the ledger at read time (``api.services.analytics``). A connector
that reports broker positions directly (Flex/SnapTrade) will populate ``positions``
through a sibling path; that is out of scope for CSV ingestion.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import date

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from api.db import models
from portfolio_analytics.ingestion.base import SNAPSHOT_SOURCES, SYNC_FULL_REFRESH, ConnectorSnapshot
from portfolio_analytics.ingestion.quality import Finding
from portfolio_analytics.ingestion.schema import CanonicalActivity, activity_key, legacy_activity_key, lot_key
from portfolio_analytics.prices import to_yf_symbol


@dataclass
class PersistResult:
    """What one persist call changed — surfaced in the import endpoint response."""

    accounts_created: int = 0
    securities_created: int = 0
    transactions_inserted: int = 0
    transactions_skipped: int = 0  # already present (idempotent re-import)
    transactions_retyped: int = 0  # stored BUY re-typed to REINVESTMENT on re-import (metron-ops#335)
    positions_imported: int = 0    # broker-reported holdings written (snapshot sources)
    accounts_excluded: int = 0     # snapshot accounts skipped — user-deleted (excluded keys)
    realized_lots_inserted: int = 0  # broker closed-lot realized gains unioned (metron-ops#81)
    open_lots_imported: int = 0      # lot-level open positions written (metron-ops#74)
    # Replacement scope actually applied (metron-ops#382): accounts whose positions /
    # open lots were replaced, including ones replaced with an authoritative empty set.
    positions_accounts_replaced: int = 0
    open_lots_accounts_replaced: int = 0
    # Snapshot-source account numbers whose stored holdings were KEPT because this
    # snapshot did not state them in full (a failed per-account fetch, say). Last-good
    # is preserved, and this list is the explicit degraded state.
    holdings_not_stated: list[str] = field(default_factory=list)
    # The connector's fetch error when the snapshot failed outright: nothing is replaced.
    degraded: str | None = None
    # Schema-contract findings for this snapshot (metron-ops#219) — flag mode: reported,
    # never acted on. Empty for a clean snapshot.
    data_quality_findings: list[Finding] = field(default_factory=list)


def account_key(broker: str, external_id: str) -> str:
    """The stable exclusion key for a broker account — ``broker:external_id``, the
    same identity the accounts upsert dedupes on (never institution-name matching)."""
    return f"{broker}:{external_id}"


def excluded_account_keys(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID
) -> set[str]:
    """The portfolio's user-deleted broker-account keys (see ``account_key``).
    Imports skip these so a deleted account stays deleted across re-syncs."""
    raw = session.scalars(
        select(models.InvestorPreferences.excluded_account_keys).where(
            models.InvestorPreferences.tenant_id == tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio_id,
        )
    ).first()
    return {s.strip() for s in (raw or "").split(",") if s.strip()}


def snaptrade_excluded_ids(
    session: Session, tenant_id: uuid.UUID, portfolio_id: uuid.UUID
) -> set[str]:
    """Authorization ids of SnapTrade connections this portfolio's sync skips (the
    rare opt-out for a broker sourced elsewhere, e.g. IBKR via Flex — syncing it from
    SnapTrade too would double-count). Shared by the interactive sync route and the
    automated ``broker_sync`` re-sync so the opt-out is honored identically either way."""
    pref = session.scalars(
        select(models.InvestorPreferences).where(
            models.InvestorPreferences.tenant_id == tenant_id,
            models.InvestorPreferences.portfolio_id == portfolio_id,
        )
    ).first()
    raw = pref.snaptrade_excluded_connections if pref is not None else None
    return {s.strip() for s in (raw or "").split(",") if s.strip()}


def _upsert_securities(
    session: Session, snapshot: ConnectorSnapshot, result: PersistResult
) -> dict[str, models.Security]:
    """Upsert the snapshot's securities into the global master, keyed by the
    canonical ``security_id`` so activities can resolve their FK."""
    wanted = {s.security_id: s for s in snapshot.securities}
    if not wanted:
        return {}
    tickers = {s.ticker for s in wanted.values()}
    existing = {
        (row.symbol, row.currency): row
        for row in session.scalars(select(models.Security).where(models.Security.symbol.in_(tickers))).all()
    }
    out: dict[str, models.Security] = {}
    for security_id, sec in wanted.items():
        row = existing.get((sec.ticker, sec.currency))
        if row is None:
            row = models.Security(
                symbol=sec.ticker,
                name=sec.name or sec.ticker,
                currency=sec.currency,
                exchange=sec.exchange or None,
                yf_symbol=to_yf_symbol(sec.ticker, sec.currency, sec.exchange),
                asset_class=(sec.asset_type or "").lower() or None,
            )
            session.add(row)
            session.flush()  # assign PK for the activity FK below
            existing[(sec.ticker, sec.currency)] = row
            result.securities_created += 1
        else:
            # Backfill symbology on a pre-existing row (e.g. created before this feature,
            # or first seen via a source that carried no exchange). Never clobber a value
            # already set — a Settings override of yf_symbol must survive re-imports.
            if row.exchange is None and sec.exchange:
                row.exchange = sec.exchange
            if not row.yf_symbol:
                row.yf_symbol = to_yf_symbol(sec.ticker, sec.currency, sec.exchange or (row.exchange or ""))
        out[security_id] = row
    return out


# Sources whose ``external_id`` (``acct.number``) is a stable identifier the
# brokerage itself assigns — a real account number, valid tenant-wide regardless
# of which portfolio it's synced into. Only these should REPARENT on a
# cross-portfolio match (metron-ops#192's actual reported incident: an IBKR
# Flex account going missing on re-sync). CSV and manual entry's ``number`` is
# instead a free-text label the user types per import (the CSV "account"
# column, or a manual-entry account name) with no cross-portfolio identity
# guarantee — two unrelated portfolios both importing a CSV with an "account"
# column value of "Roth" are not the same real account. Those labels are unique per
# portfolio (``models.account_identity_scope``, metron-ops#383), so a label in
# another portfolio never matches here and there is nothing to reparent.
_STABLE_EXTERNAL_ID_SOURCES = {"ibkr_flex", "snaptrade", "ofx"}


def _upsert_accounts(
    session: Session,
    snapshot: ConnectorSnapshot,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    result: PersistResult,
) -> dict[str, models.Account]:
    """Upsert the snapshot's accounts under the target portfolio, keyed by the
    canonical account ``number`` so activities can resolve their FK."""
    broker = snapshot.source
    reparentable = broker in _STABLE_EXTERNAL_ID_SOURCES
    scope = models.account_identity_scope(broker, portfolio_id)
    out: dict[str, models.Account] = {}
    for acct in snapshot.accounts:
        row = session.scalars(
            select(models.Account).where(
                models.Account.tenant_id == tenant_id,
                models.Account.broker == broker,
                models.Account.external_id == acct.number,
                models.Account.identity_scope == scope,
            )
        ).first()
        institution = acct.institution or None
        account_type = acct.account_type or None
        tax_treatment = acct.tax_treatment or None
        if row is None:
            row = models.Account(
                tenant_id=tenant_id,
                portfolio_id=portfolio_id,
                broker=broker,
                external_id=acct.number,
                identity_scope=scope,
                name=acct.label or acct.name or None,
                currency=acct.currency or "USD",
                institution=institution,
                account_type=account_type,
                tax_treatment=tax_treatment,
                cash_balance_usd=acct.cash_usd,
            )
            session.add(row)
            session.flush()
            result.accounts_created += 1
        else:
            # Re-sync: fill blanks from the connector, but never clobber a value already
            # set (a Settings edit of institution/type/taxable must survive re-imports).
            if row.institution is None and institution:
                row.institution = institution
            if row.account_type is None and account_type:
                row.account_type = account_type
            if row.tax_treatment is None and tax_treatment:
                row.tax_treatment = tax_treatment
            # Cash is a LIVE balance, not a sticky tag — unlike institution/type/tax
            # above, always overwrite from the connector's latest snapshot (same
            # last-write-wins convention as ``_replace_positions``). CSV/OFX/manual
            # accounts never set ``cash_usd`` (it defaults to 0.0 — see
            # ``CanonicalAccount``), so this is a no-op for those; their cash is
            # derived from the ledger instead at the analytics layer.
            row.cash_balance_usd = acct.cash_usd
            # Reparent: a given broker account can only meaningfully live in one
            # portfolio's connector snapshot at a time under the app's per-portfolio
            # connector model, so a re-sync under a different portfolio must move the
            # row rather than silently leave it parented to the stale portfolio
            # (metron-ops#192). Only sound for sources with a tenant-wide-stable
            # external_id — see _STABLE_EXTERNAL_ID_SOURCES.
            if reparentable and row.portfolio_id != portfolio_id:
                row.portfolio_id = portfolio_id
        out[acct.number] = row
    return out


def _insert_activities(
    session: Session,
    snapshot: ConnectorSnapshot,
    tenant_id: uuid.UUID,
    accounts: dict[str, models.Account],
    securities: dict[str, models.Security],
    result: PersistResult,
) -> None:
    """Union the snapshot's activities into ``transactions`` by ``source_key``."""
    by_account: dict[uuid.UUID, list[CanonicalActivity]] = {}
    for act in snapshot.activities:
        account = accounts.get(act.account_number)
        if account is None:  # pragma: no cover — connector emits an account per activity
            continue
        by_account.setdefault(account.id, []).append(act)

    for account_id, acts in by_account.items():
        seen = set(
            session.scalars(
                select(models.Transaction.source_key).where(models.Transaction.account_id == account_id)
            ).all()
        )
        for act in acts:
            key = activity_key(act)
            if key in seen:
                result.transactions_skipped += 1
                continue
            legacy = legacy_activity_key(act)
            if legacy is not None and legacy in seen:
                # This dividend reinvestment is already stored as a BUY under its
                # pre-REINVESTMENT key (metron-ops#335). Re-type that row in place
                # rather than insert a second copy of the same shares; the numbers are
                # untouched, only the type (and the key that embeds it) change.
                _retype_legacy_reinvestment(session, account_id, legacy, key, act.type.value)
                seen.discard(legacy)
                seen.add(key)
                result.transactions_retyped += 1
                continue
            seen.add(key)
            security = securities.get(act.security_id) if act.security_id else None
            session.add(
                models.Transaction(
                    tenant_id=tenant_id,
                    account_id=account_id,
                    security_id=security.id if security is not None else None,
                    txn_type=act.type.value,
                    quantity=act.quantity,
                    price=act.price,
                    fees=act.fees,
                    amount=act.amount,
                    currency=act.currency,
                    trade_date=act.when,
                    source_key=key,
                )
            )
            result.transactions_inserted += 1


def _retype_legacy_reinvestment(
    session: Session, account_id: uuid.UUID, legacy_key: str, key: str, txn_type: str
) -> None:
    """Re-type the stored row keyed ``legacy_key`` to ``txn_type`` under its new ``key``.

    ``created_at`` is refreshed too: ``compute_cache.portfolio_fingerprint`` signs the
    transactions table by ``(count, max(created_at))`` on the assumption it is append-
    only, so an in-place re-type that moved neither would keep serving the cached BUY."""
    row = session.scalars(
        select(models.Transaction).where(
            models.Transaction.account_id == account_id, models.Transaction.source_key == legacy_key
        )
    ).first()
    if row is None:  # pragma: no cover — ``seen`` was read from this same account's keys
        return
    row.txn_type = txn_type
    row.source_key = key
    row.created_at = func.now()


def _declared(snapshot: ConnectorSnapshot, scope: frozenset[str] | None) -> frozenset[str]:
    """A connector's declared replacement scope, honored only for a successful full
    refresh: an errored or incremental snapshot never states anything in full."""
    if snapshot.error or snapshot.sync_mode != SYNC_FULL_REFRESH or scope is None:
        return frozenset()
    return scope


def _holdings_scope(snapshot: ConnectorSnapshot, accounts: dict[str, models.Account]) -> set[str]:
    """Account numbers whose positions this snapshot replaces: every account that carries
    a holding row, plus every account the connector declared complete, including the
    ones it declared complete and EMPTY (metron-ops#382)."""
    present = {h.account_number for h in snapshot.holdings}
    return (present | _declared(snapshot, snapshot.holdings_complete_for)) & accounts.keys()


def _open_lots_scope(snapshot: ConnectorSnapshot, accounts: dict[str, models.Account]) -> set[str]:
    """Account numbers whose open lots this snapshot replaces.

    Accounts that carry lot rows, plus accounts declared lot-complete, plus accounts whose
    holdings were declared complete and are empty: an account with no open position has
    no open lot, so that set is known empty without any lot detail. An account that holds
    positions but has no lot rows and no lot declaration is left alone, because a feed
    without lot detail looks exactly like that (metron-ops#382)."""
    present = {lot.account_number for lot in snapshot.open_lots}
    holding = {h.account_number for h in snapshot.holdings}
    emptied = _declared(snapshot, snapshot.holdings_complete_for) - holding
    return (present | _declared(snapshot, snapshot.open_lots_complete_for) | emptied) & accounts.keys()


def _stamp_date(snapshot: ConnectorSnapshot, number: str) -> date:
    """The as-of date for a stated account: the connector's report date when it gave
    one, today otherwise (the same fallback ``Position.as_of`` uses)."""
    for acct in snapshot.accounts:
        if acct.number == number and acct.as_of is not None:
            return acct.as_of.date()
    return date.today()


def _replace_positions(
    session: Session,
    snapshot: ConnectorSnapshot,
    tenant_id: uuid.UUID,
    accounts: dict[str, models.Account],
    securities: dict[str, models.Security],
    result: PersistResult,
) -> None:
    """Replace broker-reported positions per account (point-in-time snapshot truth).

    Holdings are a snapshot, not events: each sync carries the *current* full position
    set for an account, so a closed-out position must vanish. We therefore delete the
    account's existing positions and re-insert — last-write-wins, no ghosts. (Only
    snapshot sources like Flex/SnapTrade populate ``holdings``; CSV/OFX derive
    positions from the transaction ledger instead and never reach here.)

    Scope is per account (``_holdings_scope``), not per row: an account the connector
    stated complete with no holdings is cleared, and stamped, rather than skipped because
    no row named it (metron-ops#382). An account it did not state keeps its last-good rows
    and is reported on ``holdings_not_stated``."""
    scope = _holdings_scope(snapshot, accounts)
    for number in sorted(scope):
        account = accounts[number]
        session.execute(delete(models.Position).where(models.Position.account_id == account.id))
        account.holdings_synced_on = _stamp_date(snapshot, number)
    result.positions_accounts_replaced = len(scope)
    if snapshot.source in SNAPSHOT_SOURCES and not snapshot.error:
        result.holdings_not_stated = sorted(accounts.keys() - scope)

    for h in snapshot.holdings:
        account = accounts.get(h.account_number)
        security = securities.get(h.security_id)
        if account is None or security is None:  # pragma: no cover — connector pairs holding↔security
            continue
        # Broker-native price/value (IBKR Flex markPrice / positionValue) — the
        # valuation fallback when yfinance can't resolve a foreign listing. Derive a
        # per-share price from the native market value when quantity is non-zero.
        mv_local = h.market_value_local or None
        market_price = (mv_local / h.quantity) if (mv_local and h.quantity) else None
        session.add(
            models.Position(
                tenant_id=tenant_id,
                account_id=account.id,
                security_id=security.id,
                quantity=h.quantity,
                avg_cost=h.avg_cost,
                currency=h.currency,
                market_price=market_price,
                market_value_local=mv_local,
                as_of=(h.as_of.date() if h.as_of is not None else date.today()),
            )
        )
        result.positions_imported += 1


def persist_snapshot(
    session: Session,
    *,
    tenant_id: uuid.UUID,
    portfolio_id: uuid.UUID,
    snapshot: ConnectorSnapshot,
) -> PersistResult:
    """Persist a canonical snapshot for one tenant/portfolio and commit.

    Order matters: securities (global) → accounts (tenant) → activities + positions
    (FK both). Idempotent on re-run — securities/accounts upsert, transactions union
    by ``source_key``, positions replaced per account (snapshot semantics).
    """
    result = PersistResult(degraded=snapshot.error)
    # Layer-5 schema contract (metron-ops#219), FLAG MODE: checked against the snapshot
    # exactly as the connector produced it (before the exclusion filter below, so a
    # user-deleted account's rows aren't misread as dangling references). Read-only —
    # findings are logged and reported on the result; nothing is dropped or altered.
    from api.services import data_quality

    result.data_quality_findings = data_quality.gate_snapshot(snapshot)
    # User-deleted accounts are dropped from the snapshot BEFORE the upsert — the one
    # chokepoint every import path (SnapTrade, Flex, CSV/OFX) flows through, so a
    # deleted account can never be silently resurrected by a later sync. Their
    # activities/positions then skip naturally (no account row to attach to).
    excluded = excluded_account_keys(session, tenant_id, portfolio_id)
    if excluded:
        kept = [a for a in snapshot.accounts if account_key(snapshot.source, a.number) not in excluded]
        result.accounts_excluded = len(snapshot.accounts) - len(kept)
        snapshot.accounts = kept
    securities = _upsert_securities(session, snapshot, result)
    accounts = _upsert_accounts(session, snapshot, tenant_id, portfolio_id, result)
    _insert_activities(session, snapshot, tenant_id, accounts, securities, result)
    _replace_positions(session, snapshot, tenant_id, accounts, securities, result)
    _replace_open_lots(session, snapshot, tenant_id, accounts, result)
    _insert_realized_lots(session, snapshot, tenant_id, accounts, result)
    session.commit()
    return result


def _replace_open_lots(
    session: Session,
    snapshot: ConnectorSnapshot,
    tenant_id: uuid.UUID,
    accounts: dict[str, models.Account],
    result: PersistResult,
) -> None:
    """Replace lot-level open positions per account (point-in-time snapshot, like
    ``_replace_positions``). Each lot carries its ``open_date`` so historical positions —
    and thus a real NAV/TWR history — can be reconstructed for snapshot-sourced accounts
    (metron-ops#74). Scope is ``_open_lots_scope``: accounts with lot rows, accounts the
    connector declared lot-complete, and accounts whose holdings were stated empty. A
    broker that doesn't emit lot detail leaves a still-held account's lots untouched
    (metron-ops#382)."""
    scope = _open_lots_scope(snapshot, accounts)
    # Only an authoritative empty holdings statement establishes a close. Broker
    # realized lots take precedence for the entire account, as in analytics.
    emptied = set(_declared(snapshot, snapshot.holdings_complete_for))
    emptied -= {h.account_number for h in snapshot.holdings}
    emptied -= {number for number, _lot in snapshot.realized_lots}
    for number in sorted(scope):
        account = accounts[number]
        if number in emptied:
            for old in session.scalars(
                select(models.OpenLot).where(models.OpenLot.account_id == account.id)
            ).all():
                session.add(
                    models.RealizedLot(
                        tenant_id=tenant_id,
                        account_id=account.id,
                        ticker=old.ticker,
                        quantity=old.quantity,
                        cost_basis=old.cost_basis,
                        currency=old.currency,
                        open_date=old.open_date,
                        close_date=_stamp_date(snapshot, number),
                        proceeds=None,
                        source="synthesized",
                        lot_key=f"synthesized:{account.id}:{old.id}",
                    )
                )
                result.realized_lots_inserted += 1
        # Synthesis and deletion share persist_snapshot's single transaction.
        # Once deleted, a repeated empty statement has no lots to synthesize.
        session.execute(delete(models.OpenLot).where(models.OpenLot.account_id == account.id))
        account.open_lots_synced_on = _stamp_date(snapshot, number)
    result.open_lots_accounts_replaced = len(scope)
    for lot in snapshot.open_lots:
        account = accounts.get(lot.account_number)
        if account is None:
            continue
        session.add(
            models.OpenLot(
                tenant_id=tenant_id,
                account_id=account.id,
                ticker=lot.ticker,
                quantity=lot.quantity,
                open_date=lot.open_date,
                cost_basis=lot.cost_basis,
                currency=lot.currency,
                source=snapshot.source,
            )
        )
        result.open_lots_imported += 1


def _insert_realized_lots(
    session: Session,
    snapshot: ConnectorSnapshot,
    tenant_id: uuid.UUID,
    accounts: dict[str, models.Account],
    result: PersistResult,
) -> None:
    """Union broker-reported closed lots (e.g. IBKR Flex ``fifoPnlRealized``) into
    ``realized_lots`` by ``lot_key`` — idempotent across re-syncs. These are the
    authoritative realized gains the realized/Tax views surface for accounts with no
    replayable trade feed (metron-ops#81). Currency isn't carried on the parsed lot
    (IBKR closed lots are the trade currency; US equities = USD) → default USD.

    The stored key extends the canonical ``lot_key`` with ``cost_basis``: IBKR emits
    DISTINCT closed lots that share account/ticker/open/close/qty/proceeds but differ in
    cost basis (two tax lots disposed together) — they collide on the bare key and would
    violate the unique constraint. A same-batch ``seen`` guard also drops any exact
    re-emission within one snapshot."""
    seen: set[str] = set()
    for number, rg in snapshot.realized_lots:
        account = accounts.get(number)
        if account is None:
            continue
        key = f"{lot_key(number, rg)}|{rg.cost_basis}"
        if key in seen:
            continue  # exact duplicate within this snapshot
        seen.add(key)
        if session.scalar(
            select(models.RealizedLot.id).where(
                models.RealizedLot.tenant_id == tenant_id, models.RealizedLot.lot_key == key
            )
        ):
            continue  # already stored — idempotent across re-syncs
        session.add(
            models.RealizedLot(
                tenant_id=tenant_id,
                account_id=account.id,
                ticker=rg.ticker,
                open_date=rg.open_date,
                close_date=rg.close_date,
                quantity=rg.quantity,
                proceeds=rg.proceeds,
                cost_basis=rg.cost_basis,
                currency="USD",
                source=snapshot.source,
                lot_key=key,
            )
        )
        result.realized_lots_inserted += 1
