"""Operational maintenance jobs for a running Metron deploy.

``daily-refresh`` keeps every portfolio current: re-fetch EOD prices for held tickers,
record today's NAV snapshot, and pre-populate the derived analytics (Performance NAV
history, factor Risk, sector Attribution) so those pages flow data without the user
hunting for a "Compute" button. Run it once daily from a scheduler (systemd timer /
cron) so the personal setup stays a hands-off daily driver — no manual click needed.
Idempotent per day (re-running updates the same day's bars/snapshot/backfill).

The derived backfills are **best-effort**: each is wrapped so a yfinance hiccup logs a
WARN and the job moves on — it never costs the primary price refresh + NAV snapshot,
which have already committed.

    python -m api.maintenance daily-refresh

It operates directly on the database (no HTTP / auth) — it's an operator job, not a
tenant request — so it iterates every portfolio across the DB.
"""

from __future__ import annotations

import argparse
import logging
import uuid
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import TYPE_CHECKING, TypeVar

from sqlalchemy import select
from sqlalchemy.orm import Session

from api.config import settings
from api.db import models
from api.db.session import SessionLocal, create_all
from api.services import (
    alerting,
    analytics,
    attribution,
    benchmark_gap,
    broker_sync,
    data_quality,
    data_spine,
    db_read_profile,
    fx,
    performance,
    reconciliation,
    risk,
    shadow_recompute,
)
from api.services import calendar as calendar_svc
from api.services import prices as price_service
from api.services.demo import REFERENCE_PORTFOLIO_ID
from api.services.demo_namespace import is_demo_symbol
from api.services.security_perf import market_today
from portfolio_analytics.prices import PriceSource, fetch_latest_closes

if TYPE_CHECKING:
    from api.services import snapshot_gap

_T = TypeVar("_T")

logger = logging.getLogger(__name__)


def _now() -> datetime:
    """The wall clock, timezone-aware — the only clock ``daily-refresh`` reads. A seam, so a
    test can place a fire either side of UTC midnight."""
    return datetime.now(UTC)


def session_today() -> date:
    """The NYSE session date a ``daily-refresh`` fire belongs to — never the box's UTC date.

    The box runs in UTC and the snapshot is keyed by date. That was harmless while every
    fire landed between 20:45Z and 22:30Z, the same calendar date in New York. It stops
    being harmless once a fire can land after UTC midnight: the EOD data collection that
    publishes ``close_history`` runs from 18:15 ET and can finish as late as 19:50 ET
    (23:50Z in summer, 00:50Z in winter), so the post-publish fire does too. Keyed on the
    UTC date, a Monday-evening fire at 00:15Z reads "Tuesday", the freshness gate defers
    for want of Tuesday's close, and Monday never gets a snapshot; a Friday-evening fire
    reads "Saturday" and stamps Friday's close under the weekend."""
    return market_today(_now())


def _market_closes_published(today: date, *, source: PriceSource | None = None) -> bool:
    """True when the spine has published the EOD close for ``today``'s OWN session — the
    precondition for stamping a NAV snapshot under ``today`` without back-dating stale
    prices. SPY is the market-freshness proxy (always in the spine, always priceable).

    Why this gate exists: ``record_snapshot`` values holdings on whatever close is cached
    and stamps it ``today``. If a refresh runs before the spine has published today's
    close (a scheduled fire that lands ahead of the EOD pipeline, or any pre-close run),
    it would record YESTERDAY's prices under today's date — the "Today tile shows a flat /
    wrong move" failure. Deferring until the close prints keeps the tile honestly on the
    prior session ("as of <date>") until a true ``today`` value exists.

    Scope: a trading weekday only. Weekends/holidays have no new session, so the gate is a
    no-op there and the existing carry-forward snapshot behaviour is unchanged. When SPY
    can't be fetched at all, default True — never block the daily snapshot on a transient
    spine hiccup (the existing 'skipped when nothing is priceable' guard still applies)."""
    if today.weekday() >= 5:  # Sat/Sun — no new close to wait on; carry-forward unchanged.
        return True
    try:
        spy = fetch_latest_closes(["SPY"], source=source).get("SPY")
    except Exception as e:  # noqa: BLE001 — a probe failure must never block the daily snapshot
        logger.warning("close-freshness probe failed (non-fatal, recording anyway): %s", e)
        return True
    return spy is None or spy.bar_date >= today


@dataclass
class RefreshResult:
    portfolios: int
    symbols: int
    prices_updated: int
    snapshots_recorded: int
    fx_rates_updated: int = 0
    snapshots_reconstructed: int = 0
    snapshots_reconciled: int = 0  # provisional snapshots restated with struck fund NAVs
    account_snapshots_recorded: int = 0  # per-account NAV snapshots written this run
    snapshots_deferred: int = 0     # portfolios whose snapshot was deferred (today's close unpublished)
    risk_computed: int = 0          # portfolios whose factor risk backfilled + fit
    attribution_computed: int = 0   # portfolios whose sector attribution backfilled + ran
    benchmark_gap_computed: int = 0  # portfolio x index name-level benchmark-gap decompositions that reconciled
    earnings_refreshed: int = 0     # securities whose next earnings date refreshed from the spine
    universe_published: bool = False  # held-ticker universe published to the data spine
    watchlist_universe_published: bool = False  # watchlist-only-ticker universe published (metron-ops#132)
    broker_flex_synced: int = 0     # portfolios whose IBKR Flex-sourced accounts were re-synced (metron-ops#150)
    broker_snaptrade_synced: int = 0  # portfolios whose SnapTrade-sourced accounts were re-synced (metron-ops#150)
    stale_prices_flagged: int = 0   # held symbol-portfolio pairs whose close lags the calendar (metron-ops#219, flag only)
    demo_household_bars: int = 0    # DEMO- closes chained onto the real symbols' closes (demo_household.refresh_live_prices)


def daily_refresh(
    session: Session, *, today: date | None = None,
    profile: db_read_profile.ReadProfile | None = None,
) -> RefreshResult:
    """Refresh prices + record a NAV snapshot for every portfolio in the DB.

    Per portfolio: fetch the latest close for each held ticker into the global price
    cache, then snapshot today's NAV (skipped, not fabricated, when nothing is priceable).
    Returns aggregate counts for logging.

    EXCEPTION — the Showcase Portfolio (``REFERENCE_PORTFOLIO_ID``): its NAV series
    has exactly one authoritative source, the engine's published ``nav_history`` artifact
    (seeded/upserted by ``demo.sync_reference_holdings`` earlier in this function). The
    generic per-portfolio NAV writers below (``record_snapshot``, ``record_account_snapshots``,
    ``reconstruct_snapshots``, ``reconcile_snapshots``) each independently RE-DERIVE NAV from
    Metron's own price/FX cache — for every other portfolio that's the whole point, but for
    the reference portfolio it's a second, non-reconciled source of truth racing the first to
    write the identical ``NavSnapshot`` row, silently diverging by a few percent depending on
    which writer finishes last (metron-ops#141). So this portfolio is skipped in the loop
    below; its NAV/holdings pricing display (live "Total value" tiles etc., which are a
    request-time re-valuation, not a persisted series) is unaffected and intentionally still
    shows Metron's own live pricing.
    """
    today = today or session_today()
    # metron-ops-I343: measure what this command reads, never change what it reads.
    # An unsupplied profile is a live object that is simply never published, so the
    # instrumented call sites below are unconditional — a `if profile is not None`
    # at each one is where a block silently stops being measured.
    profile = profile or db_read_profile.ReadProfile("daily-refresh")

    # Refresh the Showcase Portfolio from the engine's published artifact BEFORE the
    # per-portfolio loop, so its holdings are current when today's NAV snapshot is recorded.
    # Gated on the S3 data-spine toggle (the artifact lives in that bucket) and best-effort:
    # a missing artifact / read failure WARNs and leaves the last-good showcase intact.
    if settings.demo_enabled and settings.market_data_sync_enabled:
        from api.services import demo

        try:
            synced = demo.sync_reference_holdings(session)
            logger.info("reference-rate sync: %s", "updated" if synced else "no artifact (kept last-good)")
        except Exception as e:  # noqa: BLE001 - best-effort showcase sync; never fatal
            logger.warning("reference-rate sync failed (non-fatal): %s", e)
            session.rollback()

    # The research-intel snapshot is no longer synced: its producer has been gone since
    # 2026-07-23 and the feature is retired (api.entitlements.PRODUCER_GONE_FEATURES,
    # alpha-engine-config-I11008). Reading the dead file every run only refreshed a stale
    # cache.

    # Demo household live pricing: carry each ``DEMO-<SYM>`` forward by ``<SYM>``'s real
    # daily closes past the fixture's last month (see demo_household.refresh_live_prices),
    # BEFORE the per-portfolio loop so the household's snapshot for ``today`` values at
    # today's close. Best-effort: a spine read failure WARNs and leaves the household at
    # its last written close; it never costs a real tenant's refresh.
    demo_household_bars = 0
    if settings.demo_enabled:
        from api.services import demo_household

        try:
            live = demo_household.refresh_live_prices(session, today=today)
            demo_household_bars = live.bars_written
            if live.anchor is not None:
                logger.info(
                    "demo household live pricing: %d bar(s) written, %d snapshot(s) restated, "
                    "%d symbol(s) priced, %d unpriced (anchor %s)",
                    live.bars_written, live.snapshots_restated, len(live.priced), len(live.unpriced), live.anchor,
                )
        except Exception as e:  # noqa: BLE001 - best-effort demo pricing; never fatal
            logger.warning("demo household live pricing failed (non-fatal): %s", e)
            session.rollback()

    def _best_effort(label: str, portfolio_id: uuid.UUID, fn: Callable[[], _T]) -> _T | None:
        """Run a derived backfill; on failure log a WARN and roll back its partial work
        so the next portfolio (and the already-committed price refresh) is unaffected.
        Returns the callable's result, or None if it raised.

        Timed into the run profile under ``label`` (metron-ops-I343). The block wraps
        the call rather than the body so a raising backfill still contributes the cost
        it already incurred — the expensive read happened whether or not it finished.
        """
        with profile.block(f"best_effort:{label}") as record:
            try:
                result = fn()
            except Exception as e:  # noqa: BLE001 — best-effort derived analytics, never fatal
                logger.warning("portfolio %s: %s backfill failed (non-fatal): %s", portfolio_id, label, e)
                session.rollback()
                return None
            if isinstance(result, int):
                # reconcile/reconstruct/account-snapshot writers return a row count; the
                # others return a domain object and legitimately count nothing.
                record(result)
            return result

    portfolios = session.scalars(select(models.Portfolio)).all()
    total_symbols = total_updated = total_snaps = total_fx = 0
    total_recon = total_risk = total_attr = total_acct_snaps = total_earnings = 0
    total_bench_gap = 0
    total_stale_prices = 0
    total_reconciled = 0
    total_flex_synced = total_snaptrade_synced = 0

    # Freshness gate: only stamp a ``today`` NAV snapshot once today's own close has
    # published in the spine. This lets the refresh fire SOON after the close (instead of
    # waiting hours for a safely-late single run) without ever back-dating stale prices —
    # an early fire defers the snapshot, a later fire records it. FX / reconcile /
    # reconstruct / risk / attribution / earnings are not close-of-today-dependent and run
    # regardless. Market-wide, so computed once (not per portfolio).
    closes_published = _market_closes_published(today)
    if not closes_published:
        logger.warning(
            "daily-refresh: %s close not yet published in the spine — deferring NAV "
            "snapshots this run (a later fire records them once today's close prints)",
            today,
        )

    for p in portfolios:
        is_reference_rate = p.id == REFERENCE_PORTFOLIO_ID
        # Re-sync broker-reported positions BEFORE computing holdings, so a real trade at
        # the broker (a buy/sell since the last sync) is reflected in today's price refresh
        # + NAV snapshot instead of waiting on a manual "Sync" click — the fix for
        # metron-ops#150 (a sold PLTR position still showed its pre-sale value days later).
        # Best-effort and independent per broker so a Flex outage never blocks the
        # SnapTrade sync (or vice versa) for the same portfolio; each is itself a no-op
        # (returns None, not an error) for a portfolio that never connected that broker.
        # Skipped for the reference-rate showcase, which has no real brokerage attached.
        flex_synced = None if is_reference_rate else _best_effort(
            "broker-sync-flex", p.id,
            lambda p=p: broker_sync.sync_flex_for_portfolio(session, p),
        )
        snaptrade_synced = None if is_reference_rate else _best_effort(
            "broker-sync-snaptrade", p.id,
            lambda p=p: broker_sync.sync_snaptrade_for_portfolio(session, p),
        )
        with profile.block("analytics.holdings") as record:
            held = analytics.holdings(session, p.tenant_id, p.id)
            record(len(held))
        symbols = [h.ticker for h in held if h.ticker]
        ccy_by_ticker = {h.ticker: h.currency for h in held if h.ticker}
        # Never send a reserved ``DEMO-`` symbol to a live vendor fetch, in ANY
        # portfolio. These are fixture instruments with no listing to price; their
        # closes are seeded from committed fixtures (demo._SAMPLE_SLEEVE_PRICES,
        # demo_household's closes.csv) and must stay exactly what those fixtures say,
        # or the displayed Holdings price drifts away from the constant the persisted
        # NavSnapshot series was built from. The household's closes AFTER its fixture
        # ends are written above by demo_household.refresh_live_prices, chained onto
        # the real symbols' closes — never by fetching the ``DEMO-`` symbol itself.
        #
        # Replaces the pre-metron-ops-I319 ``SAMPLE_SLEEVE_TICKERS`` carve-out, which
        # existed only because the sample sleeve shared REAL tickers with real tenants
        # and so needed a per-ticker "is the live sleeve also holding this?" check
        # before skipping. The sleeve is namespaced now, so the skip is a property of
        # the symbol itself — one rule covering both demo portfolios, no collision with
        # any real holding possible, nothing to keep in sync as a fixture changes.
        symbols = [s for s in symbols if not is_demo_symbol(s)]
        with profile.block("prices.refresh_latest_prices") as record:
            updated = (
                price_service.refresh_latest_prices(session, symbols, currency_by_symbol=ccy_by_ticker)
                if symbols
                else 0
            )
            record(len(symbols))
        # Layer-5 stale-price flags (metron-ops#219), FLAG MODE: logs each held symbol whose
        # cached close now lags the NYSE calendar. Read-only; never pages, never blocks.
        stale_prices = (
            data_quality.gate_stale_prices(session, symbols, currency_by_symbol=ccy_by_ticker, today=today)
            if symbols
            else []
        )
        # Refresh FX for every non-base currency held, so foreign positions convert into
        # the base-currency NAV instead of being dropped from the total.
        base = p.base_currency or "USD"
        currencies = sorted({h.currency for h in held if h.currency and h.currency != base})
        fx_updated = fx.refresh_fx_rates(session, currencies, base=base) if currencies else 0
        # Backfill FX history over the foreign-transaction span so realized/dividend income
        # converts at its as-of-date rate.
        txn_ccys, earliest = analytics.foreign_transaction_currencies(session, p.tenant_id, p.id, base=base)
        if txn_ccys and earliest is not None:
            # Spans `earliest` (the first foreign transaction EVER) to today, on every
            # run — one of metron-ops-I343's three named whole-history re-derivations.
            with profile.block("fx.backfill_fx_rates") as record:
                n_fx = fx.backfill_fx_rates(session, txn_ccys, earliest, today, base=base)
            record(n_fx)
            fx_updated += n_fx

        # The Showcase Portfolio's NavSnapshot series is sole-sourced from the engine's
        # artifact (demo.sync_reference_holdings, above) — see the single-source-of-truth
        # note on this function's docstring (metron-ops#141). None of the generic NAV
        # writers below may touch it, or they'd re-derive + clobber it from Metron's own
        # price/FX cache. (``is_reference_rate`` is computed at the top of this loop, before
        # the broker-position re-sync above.)

        # Reconcile provisional snapshots BEFORE recording today's — the price refresh just
        # above cached the prior session's now-struck mutual-fund NAVs, so this restates
        # yesterday's stale-fund snapshot with the real value before today's (again
        # provisional) snapshot is recorded. Best-effort; a failure never costs the snapshot.
        reconciled = None if is_reference_rate else _best_effort(
            "reconcile", p.id,
            lambda p=p: performance.reconcile_snapshots(session, p.tenant_id, p.id, today=today),
        )
        # Reconstruct the historical NAV series from the lot timeline FIRST (best-effort),
        # then record TODAY from live positions — so the authoritative live value (complete
        # even for non-lot holdings) overwrites today's reconstructed point rather than the
        # reverse (the reconstruct-clobbers-live bug, metron-ops#74).
        recon = None if is_reference_rate else _best_effort(
            "performance", p.id,
            lambda p=p: performance.reconstruct_snapshots(
                session, p.tenant_id, p.id, today=today, profile=profile),
        )
        snap = (
            performance.record_snapshot(session, p.tenant_id, p.id, today=today)
            if closes_published and not is_reference_rate
            else None
        )
        # Per-account NAV snapshots — additive, best-effort (a failure here never costs the
        # portfolio snapshot). Starts the per-account history that can't be reconstructed.
        # Gated on the same close-freshness check so per-account history doesn't back-date.
        acct_snaps = (
            _best_effort(
                "account-snapshots", p.id,
                lambda p=p: performance.record_account_snapshots(session, p.tenant_id, p.id, today=today),
            )
            if closes_published and not is_reference_rate
            else None
        )
        # Overnight/intraday/day decomposition for the day (metron-ops#87) — additive,
        # best-effort; records the split from the intraday spine so its history accrues.
        _best_effort(
            "intraday-legs", p.id,
            lambda p=p: performance.record_intraday_legs(
                session, p.tenant_id, p.id, today=today, feed_entitled=settings.feed_entitled
            ),
        )
        risk_summary = _best_effort(
            "risk", p.id,
            lambda p=p: risk.compute_risk(session, p.tenant_id, p.id, today=today, do_backfill=True),
        )
        attr_summary = _best_effort(
            "attribution", p.id,
            lambda p=p: attribution.compute_attribution(session, p.tenant_id, p.id, today=today, do_backfill=True),
        )
        # Name-level benchmark-gap drivers (metron-ops-I346) — warms the module-level
        # index-contributions artifact cache and surfaces a non-reconciling decomposition
        # here (in the operator log) rather than only on a user's first page load.
        # Idempotent per day: re-running just re-reads the same day's cached artifact.
        # Best-effort per index — a failure on SPX must never cost NDX or vice versa.
        bench_gap_ok = 0
        for _idx in ("SPX", "NDX"):
            _summary = _best_effort(
                f"benchmark-gap-{_idx}", p.id,
                lambda p=p, idx=_idx: benchmark_gap.compute_benchmark_gap(
                    session, p.tenant_id, p.id, index=idx,
                    tile=next((t for t in performance.period_tiles(
                        session, p.tenant_id, p.id, today=today, with_benchmarks=True,
                    ).tiles if t.period == "today"), None),
                ),
            )
            bench_gap_ok += 1 if (_summary is not None and _summary.computable) else 0
        # Earnings dates for the Calendar page — pulled from the data spine into
        # securities.next_earnings_date. Only the manual "Refresh earnings" button did this
        # before, so the Calendar stayed blank on an untouched deploy (metron-ops#76);
        # auto-refreshing it here populates it overnight like risk/attribution.
        earnings = _best_effort(
            "earnings", p.id,
            lambda p=p, syms=symbols: calendar_svc.refresh_earnings(session, syms),
        )

        total_symbols += len(symbols)
        total_updated += updated
        total_stale_prices += len(stale_prices)
        total_fx += fx_updated
        total_snaps += 1 if snap is not None else 0
        total_acct_snaps += acct_snaps or 0
        total_recon += recon or 0
        total_reconciled += reconciled or 0
        total_risk += 1 if (risk_summary is not None and risk_summary.computable) else 0
        total_attr += 1 if (attr_summary is not None and attr_summary.computable) else 0
        total_bench_gap += bench_gap_ok
        total_earnings += earnings or 0
        total_flex_synced += 1 if flex_synced is not None else 0
        total_snaptrade_synced += 1 if snaptrade_synced is not None else 0
        logger.info(
            "portfolio %s: %d symbols, %d prices, %d fx, snapshot=%s, reconstructed=%s, reconciled=%s, risk=%s, attribution=%s, earnings=%s, flex_synced=%s, snaptrade_synced=%s",
            p.id, len(symbols), updated, fx_updated, snap is not None,
            recon or 0, reconciled or 0,
            risk_summary.computable if risk_summary is not None else False,
            attr_summary.computable if attr_summary is not None else False,
            earnings or 0,
            flex_synced is not None,
            snaptrade_synced is not None,
        )
    # Publish the held-ticker universe to the data spine so `alpha-engine-data` knows
    # which EOD closes + FX pairs to pull. Best-effort: a failure here WARNs and never
    # costs the price refresh + NAV snapshots, which have already committed. Recording
    # surface = this WARN (+ the data-spine freshness monitor once ARTIFACT_REGISTRY
    # tracks it). Gated off by default so dev/tests never reach S3.
    universe_published = False
    watchlist_universe_published = False
    if settings.market_data_sync_enabled:
        try:
            data_spine.publish_holdings_universe(session, today=today)
            universe_published = True
        except Exception as e:  # noqa: BLE001 - best-effort secondary path; never fatal
            logger.warning("holdings-universe publish failed (non-fatal): %s", e)
        # Watchlist-only-ticker universe (metron-ops#132) — same best-effort posture, its
        # own try/except so a failure here never blocks the held-universe publish above.
        try:
            data_spine.publish_watchlist_universe(session, today=today)
            watchlist_universe_published = True
        except Exception as e:  # noqa: BLE001 - best-effort secondary path; never fatal
            logger.warning("watchlist-universe publish failed (non-fatal): %s", e)
        # Personal-portfolio returns for the console performance tracker (Brian 2026-11-03).
        # Its own try/except: a failure never costs the universe publishes above.
        try:
            data_spine.publish_personal_returns(session)
        except Exception as e:  # noqa: BLE001 - best-effort secondary path; never fatal
            logger.warning("personal-returns publish failed (non-fatal): %s", e)

    return RefreshResult(
        portfolios=len(portfolios),
        symbols=total_symbols,
        prices_updated=total_updated,
        snapshots_recorded=total_snaps,
        fx_rates_updated=total_fx,
        snapshots_reconstructed=total_recon,
        snapshots_reconciled=total_reconciled,
        account_snapshots_recorded=total_acct_snaps,
        snapshots_deferred=(len(portfolios) if not closes_published else 0),
        risk_computed=total_risk,
        attribution_computed=total_attr,
        benchmark_gap_computed=total_bench_gap,
        earnings_refreshed=total_earnings,
        universe_published=universe_published,
        watchlist_universe_published=watchlist_universe_published,
        broker_flex_synced=total_flex_synced,
        broker_snaptrade_synced=total_snaptrade_synced,
        stale_prices_flagged=total_stale_prices,
        demo_household_bars=demo_household_bars,
    )


def mark_unlisted(session: Session, symbol: str, *, unlisted: bool = True) -> int:
    """Flag every Security row for ``symbol`` as having no public listing (or undo).

    An unlisted instrument (e.g. a 401(k) plan-level CIT like PCKM) is priced from the
    broker snapshot, never yfinance — flagging it drops it from the published holdings
    universe so the data spine stops asking yfinance for it (config#1029). Matches on
    ``symbol`` OR ``yf_symbol`` (case-insensitive), idempotent, returns rows updated.

    Either way the decision is the operator's: ``--undo`` stores False, which the
    publish-time auto-flag (``data_spine._flag_never_priced``) never overrides, and the
    auto-flag's evidence clock is reset (alpha-engine-config-I16363).
    """
    sym = (symbol or "").strip().upper()
    if not sym:
        raise ValueError("symbol is required")
    rows = session.scalars(
        select(models.Security).where(
            (models.Security.symbol == sym) | (models.Security.yf_symbol == sym)
        )
    ).all()
    for row in rows:
        row.yf_unlisted = unlisted
        row.unpriced_since = None
    session.commit()
    logger.info("mark_unlisted: %s → yf_unlisted=%s (%d security row(s))", sym, unlisted, len(rows))
    return len(rows)


def backfill_tax_treatment(session: Session) -> int:
    """One-time (idempotent) re-derivation of ``tax_treatment`` for existing accounts
    from their already-stored broker ``account_type`` — metron-ops#194. Historical
    accounts synced before the connectors positively derived ``tax_treatment`` are
    stuck NULL, permanently on the ``account_meta`` keyword-inference fallback even
    though the broker-reported type needed to classify them correctly is already on
    the row. Only fills rows where ``tax_treatment IS NULL`` (never clobbers a
    connector- or Settings-set value, mirroring ``_upsert_accounts``'s never-clobber
    rule) and only where the stored ``account_type`` maps to a recognized treatment —
    an unmappable type is left NULL for the keyword-inference fallback, not guessed.
    Safe to re-run: a second pass touches zero rows.
    """
    from portfolio_analytics.ingestion.schema import tax_treatment_from_account_type

    rows = session.scalars(
        select(models.Account).where(models.Account.tax_treatment.is_(None))
    ).all()
    updated = 0
    for row in rows:
        derived = tax_treatment_from_account_type(row.account_type)
        if derived:
            row.tax_treatment = derived
            updated += 1
    session.commit()
    logger.info(
        "backfill_tax_treatment: %d/%d NULL account(s) re-derived from account_type",
        updated, len(rows),
    )
    return updated


def report_broker_staleness(session: Session, *, today: date | None = None) -> list:
    """Check every snapshot-sourced account's position freshness; ERROR-log and page the
    operator when any has stopped advancing. Returns the stale accounts (empty = healthy).

    This is the fail-loud half of the broker re-sync. The sync itself is deliberately
    best-effort per broker (a Flex outage must not cost the price refresh), and before
    this check that posture had no counterweight: on 2026-07-26 the SnapTrade credential
    path broke, ``daily-refresh`` logged ``snaptrade_synced=False`` at INFO, exited 0, and
    kept doing so for nine days while four accounts' share counts froze (metron-ops#260).
    A run that cannot keep positions current is a FAILED run, and says so — in the log, on
    the alert channels, and in the process exit code.

    Deduped over 12 hours so a persistent fault pages once a day rather than once per
    timer fire (``metron-refresh`` alone fires three times each evening).
    """
    stale = broker_sync.stale_broker_accounts(session, today=today)
    if not stale:
        logger.info("broker-staleness check: all snapshot-sourced accounts current")
        return []
    detail = "\n".join(f"  - {s}" for s in stale)
    logger.error(
        "broker positions STALE for %d account(s) — the scheduled re-sync is not "
        "working; share counts are frozen while prices keep updating:\n%s",
        len(stale), detail,
    )
    alerting.send_alert(
        f"Metron: broker positions stale for {len(stale)} account(s) — the scheduled "
        f"re-sync is not keeping share counts current:\n{detail}",
        severity="error",
        dedup_key="metron-broker-staleness",
        dedup_window_min=720,
    )
    return stale


def flex_sync_all(session: Session) -> int:
    """Re-sync IBKR Flex broker positions for every non-reference portfolio.
    A lighter pre-market variant of the daily-refresh: Flex sync only, no price
    refresh / NAV snapshot / derived analytics. Intended for a pre-market systemd
    timer so broker-adjusted positions (ADR ratio changes, stock splits, trades)
    are reflected before the trading day begins — the valuation-layer ADR scale
    cross-check in ``_apply_valuation`` then has an authoritative broker total to
    compare against. Best-effort per portfolio (WARN + rollback on failure)."""
    portfolios = list(
        session.scalars(
            select(models.Portfolio).where(models.Portfolio.id != REFERENCE_PORTFOLIO_ID)
        ).all()
    )
    synced = 0
    for p in portfolios:
        try:
            result = broker_sync.sync_flex_for_portfolio(session, p)
            if result is not None:
                synced += 1
        except Exception:  # noqa: BLE001 - best-effort per portfolio; never fatal
            logger.warning("flex-sync failed for portfolio %s — rolling back", p.id, exc_info=True)
            session.rollback()
        try:
            result = broker_sync.sync_snaptrade_for_portfolio(session, p)
            if result is not None:
                synced += 1
        except Exception:  # noqa: BLE001
            logger.warning("snaptrade-sync failed for portfolio %s — rolling back", p.id, exc_info=True)
            session.rollback()
    logger.info(
        "flex-sync done: %d portfolios, %d broker-sources synced",
        len(portfolios), synced,
    )
    return synced


def _backfill_snapshot_gap(
    start: date, end: date, *, apply: bool, undo: bool, options: snapshot_gap.Options | None = None
) -> int:
    """CLI body for ``backfill-snapshot-gap``. Prints one JSON object (ids only, no names).

    ``options`` (a ``snapshot_gap.Options``) carries the opt-in methods of metron-ops-I361;
    None, or a default ``Options()``, is the original tool exactly."""
    import json

    from api.services import demo_household, snapshot_gap

    opts = options or snapshot_gap.Options()
    if end < start or end >= session_today():
        logger.error("backfill-snapshot-gap: need --from <= --through < today (%s)", session_today())
        return 2
    if opts.explain and (apply or undo):
        logger.error("backfill-snapshot-gap: --explain is read-only; drop --apply / --undo")
        return 2
    if undo and opts.extended:
        logger.error("backfill-snapshot-gap: --undo takes only --from/--through (and --apply)")
        return 2
    create_all()
    session = SessionLocal()
    try:
        if undo:
            restored = snapshot_gap.restore_stashes(session, start=start, end=end, dry_run=not apply)
            n = snapshot_gap.undo(session, start=start, end=end, dry_run=not apply)
            out = {"mode": "undo" if apply else "undo-dry-run", "rows": n}
            if restored:
                out["restored"] = restored
            print(json.dumps(out))
            return 0
        try:
            plans = snapshot_gap.plan_gap(
                session, start=start, end=end,
                exclude_portfolios={REFERENCE_PORTFOLIO_ID, demo_household.DEMO_HOUSEHOLD_PORTFOLIO_ID},
                options=opts,
            )
        except snapshot_gap.LegPricesError as exc:
            session.rollback()
            logger.error("backfill-snapshot-gap: %s", exc)
            return 2
        updates = sum(len(p.updates()) for p in plans)
        if apply:
            written = snapshot_gap.apply_plan(session, plans, options=opts)
        else:
            written = 0
            session.rollback()  # --restate-anchors restates in memory only; a dry run keeps nothing
        out = {
            "mode": "apply" if apply else "dry-run",
            "would_write": sum(len(p.points) for p in plans if not p.skipped),
            "written": written,
        }
        if opts.extended:
            out["updates"] = updates
        out["series"] = [p.as_dict(opts.extended) for p in plans]
        print(json.dumps(out, indent=2))
        return 0
    finally:
        session.close()


def _bridge_pair(text: str) -> tuple[str, str]:
    """``TICKER=PROXY`` for ``--proxy-bridge``."""
    ticker, sep, proxy = text.partition("=")
    if not sep or not ticker.strip() or not proxy.strip():
        raise argparse.ArgumentTypeError("expected TICKER=PROXY")
    return ticker.strip(), proxy.strip()


def _leg_prices_file(path: str) -> dict[str, dict[date, float]]:
    """``--leg-prices FILE``: a CSV of ``ticker,date,price`` rows (an optional header row).
    Malformed, duplicated or non-positive rows are rejected, naming the line."""
    import csv

    out: dict[str, dict[date, float]] = {}
    try:
        with open(path, newline="") as fh:
            rows = list(csv.reader(fh))
    except OSError as exc:
        raise argparse.ArgumentTypeError(f"cannot read {path}: {exc}") from exc
    for n, row in enumerate(rows, start=1):
        if not row or not "".join(row).strip():
            continue
        cells = [c.strip() for c in row]
        if n == 1 and [c.lower() for c in cells] == ["ticker", "date", "price"]:
            continue
        try:
            ticker, day, price = cells
            day, price = date.fromisoformat(day), float(price)
        except ValueError as exc:
            raise argparse.ArgumentTypeError(f"{path} line {n}: expected ticker,YYYY-MM-DD,price") from exc
        if not ticker or not price > 0 or price == float("inf"):
            raise argparse.ArgumentTypeError(f"{path} line {n}: need a ticker and a positive price")
        if day in out.setdefault(ticker, {}):
            raise argparse.ArgumentTypeError(f"{path} line {n}: {ticker} {day.isoformat()} given twice")
        out[ticker][day] = price
    if not out:
        raise argparse.ArgumentTypeError(f"{path}: no prices")
    return out


def _gap_options(args: argparse.Namespace) -> snapshot_gap.Options:
    from api.services import snapshot_gap

    return snapshot_gap.Options(
        explain=args.explain,
        restate_anchors=args.restate_anchors,
        trade_aware=args.trade_aware,
        missing_close=args.missing_close,
        proxy_bridge=dict(args.proxy_bridge or []),
        portfolio_from_accounts=args.portfolio_from_accounts,
        only=frozenset(args.only or []),
        anchor=args.anchor,
        leg_prices=args.leg_prices or {},
        estimate_broker_legs=args.estimate_broker_legs,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m api.maintenance", description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("daily-refresh", help="refresh prices + record NAV snapshots for all portfolios")
    sub.add_parser("flex-sync", help="re-sync IBKR Flex / SnapTrade broker positions only (pre-market timer)")
    sub.add_parser(
        "reconcile",
        help="layer-1 custodian reconciliation: diff persisted positions/cash against a fresh "
        "broker read, record breaks, alert on new ones (nightly timer, metron-ops#216)",
    )
    sub.add_parser(
        "shadow-recompute",
        help="layer-3 dashboard-accuracy shadow recompute: independently re-derive NAV/TWR "
        "from raw transactions via a deliberately different aggregation order than "
        "reconstruct_snapshots, diff against what production served, record breaks, alert "
        "on new ones (nightly timer, metron-ops#218)",
    )
    sub.add_parser(
        "backfill-tax-treatment",
        help="one-time: re-derive tax_treatment for existing NULL accounts from their stored "
        "account_type (metron-ops#194); safe to re-run, never clobbers a set value",
    )
    p_gap = sub.add_parser(
        "backfill-snapshot-gap",
        help="fill missed days in the daily NAV snapshot series (portfolio + account grain) "
        "from each day's own closes, where positions are provably unchanged across the gap. "
        "Dry run unless --apply; --undo removes only rows this command wrote (metron-ops#361)",
    )
    p_gap.add_argument("--from", dest="start", required=True, type=date.fromisoformat, help="first missed day")
    p_gap.add_argument("--through", dest="end", required=True, type=date.fromisoformat, help="last missed day")
    p_gap.add_argument("--apply", action="store_true", help="write the rows (default: report only)")
    p_gap.add_argument(
        "--undo", action="store_true",
        help="delete rows this command wrote in the range, and restore any flow or anchor it changed",
    )
    # Opt-in methods (metron-ops-I361). With none of them the command is unchanged.
    p_gap.add_argument("--explain", action="store_true",
                       help="read-only: list every failing leg of each skipped series, with a cause code")
    p_gap.add_argument("--restate-anchors", action="store_true",
                       help="restate a still-provisional bracketing row from struck fund NAVs first")
    p_gap.add_argument("--trade-aware", action="store_true",
                       help="value days between trades from the ledger or lots; rebases the next row's flow")
    p_gap.add_argument("--missing-close", choices=("skip", "carry"), default="skip",
                       help="carry: a leg with no close on a missed session carries its previous close, "
                       "flagged stale, capped at 5%% of NAV (default: skip the series)")
    p_gap.add_argument("--proxy-bridge", action="append", type=_bridge_pair, metavar="TICKER=PROXY",
                       help="bridge a broker-priced leg with a listed proxy's returns, flagged estimated")
    p_gap.add_argument("--portfolio-from-accounts", action="store_true",
                       help="fill portfolio-grain missed days as the sum of every account of the cohort")
    p_gap.add_argument("--only", action="append", metavar="ACCOUNT_ID|PORTFOLIO_ID|portfolio",
                       help="restrict the run to these series (repeatable)")
    p_gap.add_argument("--anchor", choices=("none", "proportional"), default="none",
                       help="proportional: a series whose reprice misses a recorded end by 0.5-2%% is "
                       "scaled linearly in time so both ends match, flagged estimated (default: skip it)")
    p_gap.add_argument("--leg-prices", type=_leg_prices_file, metavar="FILE",
                       help="CSV of ticker,date,price used as closes for those legs (broker-priced funds); "
                       "a missing US session in the gap fails the run")
    p_gap.add_argument("--estimate-broker-legs", action="store_true",
                       help="estimate a broker-priced leg (no close history, recorded price at both ends) "
                       "log-linearly in trading-day steps between its A and B prices (days given by "
                       "--leg-prices are kept), flagged estimated; refused for a leg over 25%% of NAV "
                       "that moved over 5%%")
    p_unl = sub.add_parser(
        "mark-unlisted",
        help="flag a security as having no public listing (broker-snapshot-priced; "
        "excluded from the published holdings universe) and republish the universe",
    )
    p_unl.add_argument("symbol", help="ticker as the broker reports it (or its yf_symbol)")
    p_unl.add_argument("--undo", action="store_true", help="clear the flag instead of setting it")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    if args.cmd == "backfill-snapshot-gap":
        return _backfill_snapshot_gap(
            args.start, args.end, apply=args.apply, undo=args.undo, options=_gap_options(args)
        )
    if args.cmd == "mark-unlisted":
        create_all()  # additive auto-ALTER brings an existing SQLite DB up to the model
        session = SessionLocal()
        try:
            n = mark_unlisted(session, args.symbol, unlisted=not args.undo)
            if n == 0:
                logger.warning("mark-unlisted: no security row matched %r — nothing changed", args.symbol)
                return 1
            # Take effect immediately rather than waiting for the next daily-refresh.
            # Best-effort per the daily-refresh posture: the flag has already
            # committed (the primary deliverable); a failed publish is recorded
            # here as a WARN and the next daily-refresh republishes anyway.
            if settings.market_data_sync_enabled:
                try:
                    data_spine.publish_holdings_universe(session)
                except Exception as e:
                    logger.warning("mark-unlisted: flag saved but universe republish failed (%s) — "
                                   "next daily-refresh will republish", e)
        finally:
            session.close()
        return 0
    if args.cmd == "daily-refresh":
        create_all()  # ensure the personal/dev SQLite schema exists before operating
        session = SessionLocal()
        # metron-ops-I343. Created here rather than inside daily_refresh so the CLI —
        # the thing the systemd timer actually invokes — owns publication, and an
        # in-process caller (tests, the API) measures without writing to S3.
        profile = db_read_profile.ReadProfile("daily-refresh")
        try:
            # One session date for the whole run, so the snapshot and the staleness report
            # agree on which day they describe.
            today = session_today()
            # Driver-level SELECT counting for the whole run (metron-ops-I343), so the
            # best_effort blocks that return domain objects are measured too.
            with profile.watch(session.get_bind()):
                r = daily_refresh(session, today=today, profile=profile)
                stale = report_broker_staleness(session, today=today)
        finally:
            session.close()
            db_read_profile.publish(profile, bucket=settings.market_data_bucket)
        logger.info(
            "daily-refresh done: %d portfolios, %d symbols, %d prices, %d snapshots, "
            "%d deferred, %d account-snapshots, %d reconstructed, %d risk, %d attribution, "
            "%d benchmark-gap, universe_published=%s, %d flex-synced, %d snaptrade-synced, "
            "%d stale-price flags",
            r.portfolios,
            r.symbols,
            r.prices_updated,
            r.snapshots_recorded,
            r.snapshots_deferred,
            r.account_snapshots_recorded,
            r.snapshots_reconstructed,
            r.risk_computed,
            r.attribution_computed,
            r.benchmark_gap_computed,
            r.universe_published,
            r.broker_flex_synced,
            r.broker_snaptrade_synced,
            r.stale_prices_flagged,
        )
        # Non-zero when positions are stale: the run refreshed prices but did NOT keep
        # share counts current, and a green systemd unit would say otherwise.
        return 1 if stale else 0
    if args.cmd == "flex-sync":
        create_all()
        session = SessionLocal()
        try:
            flex_sync_all(session)
            stale = report_broker_staleness(session)
        finally:
            session.close()
        return 1 if stale else 0
    if args.cmd == "reconcile":
        create_all()
        session = SessionLocal()
        try:
            r = reconciliation.reconcile_all(session)
        finally:
            session.close()
        logger.info(
            "reconcile done: %d portfolios, %d accounts covered, %d breaks open "
            "(%d new/reopened, %d resolved), %d fetch failure(s), %d stale",
            r.portfolios_checked,
            r.accounts_covered,
            r.breaks_open,
            r.breaks_new,
            r.breaks_resolved,
            len(r.fetch_failures),
            len(r.stale_fetches),
        )
        # Custodian NAV observation (MET-01) -- OBSERVE mode: reported here and in the
        # service's per-account WARNING lines, never part of the exit code below.
        nav_status = Counter(o.status for o in r.nav_observations)
        logger.info(
            "reconcile nav-observe (observe mode): %d account(s) — %d match, %d break, "
            "%d unmeasured, %d error(s)",
            len(r.nav_observations),
            nav_status[reconciliation.NAV_MATCH],
            nav_status[reconciliation.NAV_BREAK],
            nav_status[reconciliation.NAV_UNMEASURED],
            len(r.nav_observe_errors),
        )
        # Fail loud (config: "the job fails loud rather than silently continuing on an
        # unreconciled account"), but on the condition that actually means something.
        #
        # Every fetch failure still alerts individually inside the service — that is
        # unchanged and is where visibility lives. What the non-zero exit adds is a red
        # systemd unit, which box-health maps to a CRITICAL page; escalating on a SINGLE
        # failure made "IBKR was busy for thirty seconds" and "reconciliation has been
        # dead for a week" the same severity, twice in five nights (2026-08-16 read
        # timeout, 2026-08-20 statement-not-generatable — both recovered unaided the
        # next night). So the unit goes red only once a broker has produced no good
        # fetch for `reconciliation_stale_hours` (36h = two missed nightly runs), which
        # is the condition the detector exists to report. metron-ops#274.
        if r.fetch_failures and not r.stale_fetches:
            logger.warning(
                "reconcile: %d transient fetch failure(s), none stale beyond %.0fh — "
                "alerted, not escalated",
                len(r.fetch_failures),
                settings.reconciliation_stale_hours,
            )
        return 1 if r.stale_fetches else 0
    if args.cmd == "shadow-recompute":
        create_all()
        session = SessionLocal()
        try:
            r = shadow_recompute.shadow_recompute_all(session)
        finally:
            session.close()
        logger.info(
            "shadow-recompute done: %d portfolios, %d breaks open (%d new/reopened, %d resolved), "
            "%d error(s), %d portfolio(s) not compared for incomplete history%s",
            r.portfolios_checked,
            r.breaks_open,
            r.breaks_new,
            r.breaks_resolved,
            len(r.errors),
            len(r.incomplete_history),
            f" ({'; '.join(r.incomplete_history)})" if r.incomplete_history else "",
        )
        # Same fail-loud posture as `reconcile` above: a per-portfolio failure already
        # alerted individually inside shadow_recompute_portfolio; the non-zero exit
        # additionally fails the systemd unit so it surfaces in `systemctl status` /
        # journalctl, not just the Telegram channel.
        return 1 if r.errors else 0
    if args.cmd == "backfill-tax-treatment":
        create_all()
        session = SessionLocal()
        try:
            n = backfill_tax_treatment(session)
        finally:
            session.close()
        logger.info("backfill-tax-treatment done: %d account(s) updated", n)
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
