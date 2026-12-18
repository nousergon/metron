"""The metron ↔ alpha-engine-data contract (the "data spine").

`alpha-engine-data` is the single market-data ground truth for the whole Nous Ergon
system — every product reads prices / FX / news from its S3 artifacts and makes NO
direct market-data API calls. This module owns Metron's side of that contract.

Today it PUBLISHES the held-ticker universe (which instruments + currencies Metron
holds) so `data` knows what EOD closes + FX rates to pull — succeeding robodashboard's
retired `robodashboard/holdings_universe.json` (nousergon/metron-ops#119). The CONSUMER
side (reading `data`'s `market_data/eod_closes` + `market_data/fx` artifacts into
`price_bars` / `fx_rates`) lands in the cutover PR; the symmetry lives here so the
schema versions stay paired.

The payload also carries a symbols-only ``tickers`` list (the deduped broker symbols)
so `nousergon-data`'s weekday ``RunDailyNews`` union step can re-source Brian's held
tickers here — the exact ``{"tickers": [...]}`` slice the retired robodashboard producer
fed it (config#1506). ``holdings``/``currencies`` (yf-priced instruments) and ``tickers``
(news-universe symbols) are two views of the SAME held set, published together on the
same nightly ``daily-refresh`` (metron-refresh.timer, 21:30 UTC among the post-close
window) so they never drift.

S3 access uses the ambient AWS credentials (the deploy box's instance role). The
publish is wired into `daily-refresh` as a best-effort step — a failure WARNs and never
costs the price/NAV refresh that has already committed.
"""

from __future__ import annotations

import json
import logging
import time
import uuid
from datetime import UTC, date, datetime
from typing import Any

from krepis.trading_calendar import TradingCalendarPrecedesCoverageError, TradingCalendarRangeError
from sqlalchemy import select
from sqlalchemy.orm import Session

from api.config import settings
from api.db import models
from api.services import alerting, analytics
from api.services.demo import DEMO_TENANT_ID
from api.services.demo_namespace import is_demo_symbol
from api.services.security_perf import STALE_AFTER_SESSIONS, sessions_behind

logger = logging.getLogger(__name__)

# Bump when the published shape changes; `data`'s consumer pins on it.
# v2 (config#1506): added the symbols-only ``tickers`` list — the deduped broker symbols
# nousergon-data's daily-news union re-sources here (robodashboard successor). Purely
# additive: the existing ``holdings``/``currencies`` fields are unchanged, so the
# market-data producer that pins v1 keeps working.
HOLDINGS_UNIVERSE_SCHEMA_VERSION = 2
# S3 key under the shared bucket. `data` reads this to assemble its pull universe.
HOLDINGS_UNIVERSE_KEY = "metron/holdings_universe.json"


class DataSpineUnavailable(RuntimeError):
    """Raised when the data-spine S3 round-trip can't complete (boto3/creds/bucket/key)."""


# UI-activity heartbeat — the intraday producer's demand gate. While Metron is being
# actively used, authenticated portfolio requests touch this key (throttled); the
# `alpha-engine-data` intraday producer fetches quotes ONLY while it is fresh
# (collectors/metron_market_data.py::metron_app_active), so a closed app costs zero
# upstream quote fetches. Key lives under metron/ like the holdings universe.
UI_HEARTBEAT_KEY = "metron/ui_heartbeat.json"
UI_HEARTBEAT_SCHEMA_VERSION = 1
# Throttle: at most one S3 write per interval. Must stay comfortably below the
# producer's HEARTBEAT_FRESH_SECONDS (600s) so an active session never reads stale.
_HEARTBEAT_MIN_INTERVAL_S = 120.0
_last_heartbeat_monotonic: float = 0.0


def touch_ui_heartbeat(
    *,
    session: Session | None = None,
    tenant_id: uuid.UUID | None = None,
    portfolio_id: uuid.UUID | None = None,
    s3_client: Any = None,  # pyright: ignore[reportExplicitAny]  # boto3 client: untyped at this boundary
    now: datetime | None = None,
) -> bool:
    """Record that the app is actively in use (throttled; fail-soft; flag-gated).

    Returns True when a heartbeat was written this call, False when throttled,
    disabled (``market_data_sync_enabled`` off), the active portfolio has the intraday
    overlay turned OFF, or the write failed. STRICTLY best-effort by design: this is
    secondary observability hung off the request path — a failure is WARN-logged (the
    recording surface) and must never break a page render; the only consequence is the
    intraday feed staying paused.

    When ``session`` + ``portfolio_id`` are passed, the heartbeat (which keeps the
    upstream intraday producer fetching) is gated on that portfolio's single intraday
    toggle — so a closed OR intraday-disabled app costs zero upstream quote fetches. The
    pref lookup runs AFTER the throttle gate, so it happens at most once per interval, not
    once per request. No context (legacy callers / tests) → not gated on the pref.
    """
    global _last_heartbeat_monotonic
    if not settings.market_data_sync_enabled:
        return False
    mono = time.monotonic()
    if mono - _last_heartbeat_monotonic < _HEARTBEAT_MIN_INTERVAL_S:
        return False
    if session is not None and portfolio_id is not None:
        from api.services import intraday  # local import: avoid a module-load cycle
        if not intraday.intraday_enabled(session, tenant_id, portfolio_id):
            return False
    ts = (now or datetime.now(UTC)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        _write_s3_json(
            settings.market_data_bucket, UI_HEARTBEAT_KEY,
            {"schema_version": UI_HEARTBEAT_SCHEMA_VERSION, "ts": ts}, s3_client=s3_client,
        )
    except DataSpineUnavailable as e:
        logger.warning("UI heartbeat write failed (intraday feed stays paused): %s", e)
        return False
    _last_heartbeat_monotonic = mono
    return True


def _write_s3_json(
    bucket: str, key: str, obj: dict, s3_client: Any = None  # pyright: ignore[reportExplicitAny]  # boto3 client: untyped at this boundary
) -> None:
    """Write ``obj`` as compact JSON to ``s3://bucket/key``. Fail-loud — the caller
    decides whether the failure is fatal (the daily-refresh wrapper treats it as
    best-effort). ``s3_client`` is injectable for tests."""
    if s3_client is None:
        try:
            import boto3
        except ImportError as e:  # pragma: no cover - boto3 is a declared dep in prod
            raise DataSpineUnavailable("boto3 is not installed — needed for the data-spine sync.") from e
        s3_client = boto3.client("s3")
    body = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    try:
        s3_client.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/json")
    except Exception as e:  # noqa: BLE001 - surface the underlying S3/boto error verbatim
        raise DataSpineUnavailable(f"Could not write s3://{bucket}/{key}: {e}") from e


def _assert_no_demo_symbols(symbols: set[str] | dict[str, str], *, context: str) -> None:
    """Fail loud if a demo-namespaced symbol reached a payload bound for the shared
    cross-component contract. This is the structural backstop, not the fix itself — the
    fix is excluding the demo tenant's portfolios/watchlist items from the aggregation
    query below, before any symbol is collected. This assertion exists so that if a
    FUTURE demo tenant, fixture, or query change reintroduces the leak (metron-ops-I337,
    the class metron-ops-I319 was the write-side instance of), it raises here — loudly,
    at the producer, before the payload ever reaches S3 — instead of silently reaching
    `alpha-engine-data` and being rediscovered downstream a second time."""
    offenders = sorted({s for s in symbols if is_demo_symbol(s)})
    if offenders:
        raise ValueError(
            f"{context}: refusing to publish demo-namespaced symbol(s) {offenders!r} into "
            "the shared metron/holdings_universe.json contract — the demo tenant's "
            "holdings must be excluded from this aggregation before symbols are collected "
            "(metron-ops-I337)"
        )


def _securities_by_symbol(
    session: Session, symbols: list[str], *, currency_by_symbol: dict[str, str] | None = None
) -> dict[str, models.Security]:
    """Held symbol → its global Security row. Carries ``yf_symbol`` (foreign listings →
    exchange-suffixed) + native ``currency``.

    ``securities`` is keyed ``(symbol, currency)``, so one broker symbol can have more than
    one row. Delegates to ``prices._securities_by_symbol``, which matches EXACTLY on the
    currency each symbol is held in. The old "first row by id" pick published a stray
    ``("1299", "USD")`` row with no ``yf_symbol`` instead of the real ``("1299", "HKD")``
    → ``1299.HK`` one, so the data spine fetched a bare ``1299`` it could not price and
    AIA's close froze at 2026-08-12 (the same defect metron-I399 fixed in prices.py and
    analytics.py, missed here)."""
    if not symbols:
        return {}
    from api.services import prices  # local import: keep this module's import graph light

    return prices._securities_by_symbol(session, symbols, currency_by_symbol=currency_by_symbol)


# A held security the data spine has NEVER priced is decided unpriceable after this many
# NYSE sessions of evidence (alpha-engine-config-I16363). One session is the spine's
# normal lag: a symbol first published tonight is pulled at the next EOD and read back by
# the next refresh. The rest is the stale-close threshold the Holdings badge and the
# stale-price gate already use (``STALE_AFTER_SESSIONS`` = 2), which tolerates one
# transient vendor miss. A listed symbol is therefore never flagged on one bad pull, and
# one that has EVER been priced is never flagged here at all (a feed that stops is the
# stale-price gate's case, not this one).
UNPRICED_FLAG_AFTER_SESSIONS = STALE_AFTER_SESSIONS + 1


def _flag_never_priced(session: Session, held: list[models.Security], *, today: date) -> list[models.Security]:
    """Set ``yf_unlisted`` on each held security that no vendor has priced for
    ``UNPRICED_FLAG_AFTER_SESSIONS`` sessions, so the universe stops asking for it.

    Only an UNDECIDED security (``yf_unlisted`` NULL) is judged: ``mark_unlisted --undo``
    stores False, the operator's durable "this is listed", which this never overrides.
    The evidence clock is ``Security.unpriced_since``, stamped the first time a publish
    finds the security held with no cached close and cleared once any close lands.

    Not a silent exclusion: each flag is a committed row change, a WARNING line naming
    the symbol and its evidence, and one alert per run naming every newly flagged symbol
    and the command that reverses it. A symbol is alerted once, because a flagged
    security is no longer undecided. Returns the newly flagged securities."""
    undecided = {sec.id: sec for sec in held if sec.yf_unlisted is None}
    if not undecided:
        return []
    ids = list(undecided)
    priced = set(session.scalars(select(models.PriceBar.security_id).where(models.PriceBar.security_id.in_(ids)).distinct()))
    broker_priced = set(
        session.scalars(
            select(models.Position.security_id)
            .where(models.Position.security_id.in_(ids), models.Position.market_price > 0)
            .distinct()
        )
    )
    flagged: list[models.Security] = []
    changed = False
    for sec in sorted(undecided.values(), key=lambda s: (s.symbol, s.currency)):
        if sec.id in priced:
            if sec.unpriced_since is not None:
                sec.unpriced_since = None
                changed = True
            continue
        if sec.unpriced_since is None:
            sec.unpriced_since = today
            changed = True
            logger.info("[unpriced-holding] %s: held with no cached close; evidence clock starts %s", sec.symbol, today)
            continue
        try:
            behind = sessions_behind(sec.unpriced_since, today)
        except (TradingCalendarPrecedesCoverageError, TradingCalendarRangeError):
            continue  # the calendar cannot count these sessions: never flag on a guess
        if behind < UNPRICED_FLAG_AFTER_SESSIONS:
            continue
        sec.yf_unlisted = True
        changed = True
        flagged.append(sec)
        logger.warning(
            "[unpriced-holding] flagged %s (yf_symbol=%s, currency=%s, asset_class=%s): no cached close "
            "in %d NYSE sessions since %s; broker snapshot prices it: %s. Set yf_unlisted=True and "
            "excluded from the holdings universe.",
            sec.symbol, sec.yf_symbol or sec.symbol, sec.currency, sec.asset_class, behind,
            sec.unpriced_since, "yes" if sec.id in broker_priced else "no",
        )
    if changed:
        session.commit()
    if flagged:
        names = ", ".join(s.symbol for s in flagged)
        alerting.send_alert(
            f"Metron: excluded {len(flagged)} held symbol(s) from metron/holdings_universe.json — "
            f"no vendor has priced them in {UNPRICED_FLAG_AFTER_SESSIONS}+ NYSE sessions: {names}. "
            "Action: check each one. If it has a public listing, fix its yf_symbol in Settings and run "
            "`python -m api.maintenance mark-unlisted <SYMBOL> --undo`; otherwise nothing more is needed.",
            severity="warning",
            dedup_key=f"metron-unpriced-holding-{names}",
        )
    return flagged


def build_holdings_universe(session: Session, *, today: date | None = None) -> dict:
    """Assemble the held-ticker universe across EVERY portfolio in the DB.

    Returns the publishable payload: each held instrument under the symbol `data` should
    price it by (``yf_symbol``, foreign listings exchange-suffixed) with its native
    currency, plus the distinct non-USD currencies held (so `data` knows which FX pairs
    to fetch), plus a symbols-only ``tickers`` list (the broker symbols) that
    nousergon-data's daily-news union consumes (config#1506). Deterministic + deduped —
    a ticker held in multiple portfolios/accounts appears once.

    Writes one thing: ``_flag_never_priced``'s decision on held securities no vendor has
    priced, committed before the payload is assembled (alpha-engine-config-I16363)."""
    today = today or date.today()
    by_yf: dict[str, str] = {}  # yf_symbol → native currency
    broker_symbols: set[str] = set()  # deduped broker symbols → the news-universe `tickers`
    skipped_unlisted: set[str] = set()
    # The demo tenant (Showcase + demo household, api/services/demo.py) is excluded at
    # the query root — before any symbol is collected — because it is not a real held
    # position: it is illustrative fixture data seeded under the reserved ``DEMO-``
    # namespace (api/services/demo_namespace.py, metron-ops-I319/I337). Excluding by
    # TENANT here, not by symbol prefix after the fact, means a demo fixture that ever
    # authored a non-namespaced symbol (a fixture bug the write-side guards already
    # raise on) still can never reach this published contract.
    held_secs: list[tuple[models.Security, str | None]] = []  # (security, held currency)
    for p in session.scalars(select(models.Portfolio).where(models.Portfolio.tenant_id != DEMO_TENANT_ID)).all():
        held = analytics.holdings(session, p.tenant_id, p.id)
        symbols = [h.ticker for h in held if h.ticker]
        secs = _securities_by_symbol(
            session, symbols, currency_by_symbol={h.ticker: h.currency for h in held if h.ticker and h.currency},
        )
        held_secs.extend((secs[h.ticker], h.currency) for h in held if h.ticker in secs)
    # Decide, here at the producer, whether a held security no vendor has ever priced
    # belongs in the universe at all (alpha-engine-config-I16363) — before it is read.
    _flag_never_priced(session, list({sec.id: sec for sec, _ in held_secs}.values()), today=today)
    for sec, held_ccy in held_secs:
        if sec.yf_unlisted:
            # No public listing to price (e.g. a 401(k) plan-level CIT) — the
            # broker snapshot is the price authority, so publishing it would only
            # make the data spine's yfinance pull fail every run (config#1029). Such
            # instruments also have no tradable news feed, so they're excluded from
            # the news-universe `tickers` for the same reason.
            skipped_unlisted.add(sec.symbol)
            continue
        yf = sec.yf_symbol or sec.symbol
        by_yf.setdefault(yf, sec.currency or held_ccy or "USD")
        # News universe uses the plain BROKER symbol (e.g. `1299`), not the
        # exchange-suffixed yf_symbol (`1299.HK`) — news APIs key off the bare
        # ticker, matching what the retired robodashboard producer published.
        if sec.symbol:
            broker_symbols.add(sec.symbol.strip().upper())
    if skipped_unlisted:
        logger.info(
            "holdings universe: %d unlisted instrument(s) excluded (broker-snapshot-priced): %s",
            len(skipped_unlisted), ", ".join(sorted(skipped_unlisted)),
        )
    _assert_no_demo_symbols(set(by_yf) | broker_symbols, context="build_holdings_universe")
    holdings = [{"yf_symbol": yf, "currency": ccy} for yf, ccy in sorted(by_yf.items())]
    currencies = sorted({ccy for ccy in by_yf.values() if ccy and ccy != "USD"})
    tickers = sorted(broker_symbols)
    return {
        "schema_version": HOLDINGS_UNIVERSE_SCHEMA_VERSION,
        "as_of": today.isoformat(),
        "source": "metron",
        "holdings": holdings,
        "currencies": currencies,
        "tickers": tickers,
    }


def publish_holdings_universe(
    session: Session, *, s3_client: Any = None, today: date | None = None, bucket: str | None = None  # pyright: ignore[reportExplicitAny]  # boto3 client: untyped at this boundary
) -> dict:
    """Publish the held-ticker universe to S3 for `alpha-engine-data` to consume.
    Returns the published payload. Raises ``DataSpineUnavailable`` on S3 failure."""
    payload = build_holdings_universe(session, today=today)
    _write_s3_json(bucket or settings.market_data_bucket, HOLDINGS_UNIVERSE_KEY, payload, s3_client=s3_client)
    logger.info(
        "published holdings universe: %d instruments, %d non-USD currencies, "
        "%d news tickers → s3://%s/%s",
        len(payload["holdings"]), len(payload["currencies"]), len(payload["tickers"]),
        bucket or settings.market_data_bucket, HOLDINGS_UNIVERSE_KEY,
    )
    return payload


# Personal-portfolio returns for the console performance tracker (Brian, 2026-11-03: "track
# performance of crucible vs my own portfolio"). nousergon-data's ``perf_tracker`` chains
# these over each window and prints Crucible vs personal beside the index comparisons. Only
# flow-neutralised daily RETURNS leave Metron, never a NAV or a flow in dollars: the tracker
# needs nothing more, and its output is a console page.
PERSONAL_RETURNS_SCHEMA_VERSION = "metron_personal_returns.v1"
PERSONAL_RETURNS_KEY = "metron/perf/personal_returns.json"


def build_personal_returns(session: Session, *, now: datetime | None = None) -> dict:
    """The household's flow-neutralised return between consecutive NAV-snapshot dates.

    The household is every portfolio outside the demo tenant (the Showcase and the demo
    household live there, so the Crucible showcase can never be counted as "personal").
    Each return uses Metron's own TWR convention (``performance._flow_neutralized_returns``):
    ``(nav_t - flow_t) / nav_t-1 - 1``, summed over the portfolios present on BOTH dates, so
    a portfolio that opens or closes is neither a gain nor a loss. A date on which an active
    portfolio has no snapshot is skipped rather than summed short, and the next return spans
    it: the flows recorded on the skipped dates are netted out of that spanning return too,
    so a deposit on a skipped date is never read as growth. A row is ``estimated`` when either end carries a provisional or estimated snapshot.

    Raises ``ValueError`` when the portfolios do not share one base currency: summing NAVs
    across currencies would be a fabricated number."""
    portfolios = session.scalars(
        select(models.Portfolio).where(models.Portfolio.tenant_id != DEMO_TENANT_ID)
    ).all()
    ids = [p.id for p in portfolios]
    currencies = sorted({(p.base_currency or "USD").upper() for p in portfolios})
    if len(currencies) > 1:
        raise ValueError(f"personal returns: portfolios span base currencies {currencies}")
    snaps = (
        session.scalars(
            select(models.NavSnapshot)
            .where(models.NavSnapshot.portfolio_id.in_(ids))
            .order_by(models.NavSnapshot.snap_date)
        ).all()
        if ids
        else []
    )
    by_day: dict[date, dict[uuid.UUID, models.NavSnapshot]] = {}
    first: dict[uuid.UUID, date] = {}
    last: dict[uuid.UUID, date] = {}
    last_nav: dict[uuid.UUID, float] = {}
    for snap in snaps:
        by_day.setdefault(snap.snap_date, {})[snap.portfolio_id] = snap
        first.setdefault(snap.portfolio_id, snap.snap_date)
        last[snap.portfolio_id] = snap.snap_date
        last_nav[snap.portfolio_id] = float(snap.nav or 0)
    # A portfolio's latest snapshot ends its active span only when it closed (NAV 0). A
    # portfolio whose newest refresh is merely missing stays active, so those dates are
    # skipped rather than summed without it (codex finding 745c29c5eaaa1fe5).
    closed = {pid for pid, nav in last_nav.items() if nav <= 0}

    def _estimated(snap: models.NavSnapshot) -> bool:
        return bool(snap.provisional) or bool(snap.estimated_inputs)

    rows: list[dict] = []
    skipped = 0
    prev_day: date | None = None
    prev: dict[uuid.UUID, models.NavSnapshot] = {}
    # Flows recorded on skipped dates since ``prev_day``, per portfolio: the next return
    # spans those dates, so it nets their flows as well as its own end date's.
    skipped_flow: dict[uuid.UUID, float] = {}
    for day in sorted(by_day):
        cur = by_day[day]
        active = {pid for pid in first if first[pid] <= day and (pid not in closed or day <= last[pid])}
        if not active <= set(cur):
            skipped += 1
            for pid, snap in cur.items():
                skipped_flow[pid] = skipped_flow.get(pid, 0.0) + float(snap.external_flow or 0)
            continue
        common = set(cur) & set(prev)
        if prev_day is not None and common:
            base = sum(float(prev[pid].nav) for pid in common)
            if base > 0:
                grown = sum(
                    float(cur[pid].nav) - float(cur[pid].external_flow or 0) - skipped_flow.get(pid, 0.0)
                    for pid in common
                )
                rows.append({
                    "start": prev_day.isoformat(),
                    "end": day.isoformat(),
                    "return": round(grown / base - 1.0, 10),
                    "estimated": any(_estimated(prev[pid]) or _estimated(cur[pid]) for pid in common),
                })
        prev_day, prev = day, cur
        skipped_flow = {}
    return {
        "schema_version": PERSONAL_RETURNS_SCHEMA_VERSION,
        "generated_utc": (now or datetime.now(UTC)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "base_currency": currencies[0] if currencies else "USD",
        "portfolios": len(ids),
        "first_date": rows[0]["start"] if rows else None,
        "as_of": rows[-1]["end"] if rows else None,
        "dates_skipped_incomplete": skipped,
        "returns": rows,
    }


def publish_personal_returns(
    session: Session, *, s3_client: Any = None, now: datetime | None = None, bucket: str | None = None  # pyright: ignore[reportExplicitAny]  # boto3 client: untyped at this boundary
) -> dict:
    """Publish ``build_personal_returns`` to S3. Raises ``DataSpineUnavailable`` on S3
    failure and ``ValueError`` on mixed base currencies; the daily refresh treats both as
    best-effort. Logs counts and dates only."""
    payload = build_personal_returns(session, now=now)
    _write_s3_json(bucket or settings.market_data_bucket, PERSONAL_RETURNS_KEY, payload, s3_client=s3_client)
    logger.info(
        "published personal returns: %d rows, %s..%s, %d portfolios → s3://%s/%s",
        len(payload["returns"]), payload["first_date"], payload["as_of"], payload["portfolios"],
        bucket or settings.market_data_bucket, PERSONAL_RETURNS_KEY,
    )
    return payload


# `alpha-engine-data`'s per-ticker Holdings-metrics collectors (fundamentals / technicals /
# analyst / sentiment — Holdings metrics) fetch ONLY over the held-ticker universe above, so a
# watchlist-only ticker (tracked but never bought — metron-ops#42/#121) got no metrics at all
# on the Holdings/watchlist comparison table (metron-ops#132 — Brian's MU report). This second
# artifact mirrors the same shape so the collectors can union it in without touching their own
# schema; a symbol already in the held universe is naturally deduped downstream (a set union).
WATCHLIST_UNIVERSE_SCHEMA_VERSION = 1
WATCHLIST_UNIVERSE_KEY = "metron/watchlist_universe.json"


def build_watchlist_universe(session: Session, *, today: date | None = None) -> dict:
    """Assemble the watchlist-only-ticker universe across EVERY portfolio in the DB — the
    SAME publishable shape as ``build_holdings_universe`` (``holdings``/``currencies``/
    ``tickers``), so `alpha-engine-data` can union the two without a schema branch.
    Deterministic + deduped — a ticker watchlisted in multiple portfolios appears once, and a
    ticker that's ALSO held is naturally re-deduped by the union on the consumer side."""
    today = today or date.today()
    by_yf: dict[str, str] = {}  # yf_symbol → native currency
    broker_symbols: set[str] = set()
    symbols: set[str] = set()
    # Demo tenant excluded at the query root — see build_holdings_universe above.
    query = select(models.WatchlistItem).where(models.WatchlistItem.tenant_id != DEMO_TENANT_ID)
    for row in session.scalars(query).all():
        sym = (row.symbol or "").strip().upper()
        if sym:
            symbols.add(sym)
    secs = _securities_by_symbol(session, sorted(symbols))
    for sym in symbols:
        sec = secs.get(sym)
        if sec is None or sec.yf_unlisted:
            continue  # no cached Security yet, or no public listing to price — never fabricated
        yf = sec.yf_symbol or sec.symbol
        by_yf.setdefault(yf, sec.currency or "USD")
        if sec.symbol:
            broker_symbols.add(sec.symbol.strip().upper())
    _assert_no_demo_symbols(set(by_yf) | broker_symbols, context="build_watchlist_universe")
    holdings = [{"yf_symbol": yf, "currency": ccy} for yf, ccy in sorted(by_yf.items())]
    currencies = sorted({ccy for ccy in by_yf.values() if ccy and ccy != "USD"})
    tickers = sorted(broker_symbols)
    return {
        "schema_version": WATCHLIST_UNIVERSE_SCHEMA_VERSION,
        "as_of": today.isoformat(),
        "source": "metron",
        "holdings": holdings,
        "currencies": currencies,
        "tickers": tickers,
    }


def publish_watchlist_universe(
    session: Session, *, s3_client: Any = None, today: date | None = None, bucket: str | None = None  # pyright: ignore[reportExplicitAny]  # boto3 client: untyped at this boundary
) -> dict:
    """Publish the watchlist-only-ticker universe to S3 for `alpha-engine-data` to consume.
    Returns the published payload. Raises ``DataSpineUnavailable`` on S3 failure."""
    payload = build_watchlist_universe(session, today=today)
    _write_s3_json(bucket or settings.market_data_bucket, WATCHLIST_UNIVERSE_KEY, payload, s3_client=s3_client)
    logger.info(
        "published watchlist universe: %d instruments, %d non-USD currencies, "
        "%d tickers → s3://%s/%s",
        len(payload["holdings"]), len(payload["currencies"]), len(payload["tickers"]),
        bucket or settings.market_data_bucket, WATCHLIST_UNIVERSE_KEY,
    )
    return payload


# Crypto wallet addresses → S3 for `nousergon-data`'s crypto-balances producer to consume
# (metron-ops#111). Metron publishes the deduped (chain, address) set; the producer queries
# the chain for balances and writes `crypto/holdings.json` back. Metron makes NO chain calls.
WALLET_ADDRESSES_SCHEMA_VERSION = 1
WALLET_ADDRESSES_KEY = "metron/crypto/wallet_addresses.json"
# The producer's output that the crypto page reads back (balances + USD value per address).
CRYPTO_HOLDINGS_KEY = "crypto/holdings.json"


def build_wallet_addresses(session: Session) -> dict:
    """The deduped (chain, address) set across ALL tracked wallets — the producer's fetch
    universe. System-internal (the producer just needs to know WHAT to query); labels and
    tenant scoping stay Metron-side, so this carries no per-tenant data. Sorted for a stable,
    diff-friendly artifact."""
    pairs = sorted(
        {(c, a) for c, a in session.execute(
            select(models.WalletAddress.chain, models.WalletAddress.address).distinct()
        ).all()}
    )
    return {
        "schema_version": WALLET_ADDRESSES_SCHEMA_VERSION,
        "addresses": [{"chain": c, "address": a} for c, a in pairs],
    }


def publish_wallet_addresses(
    session: Session, *, s3_client: Any = None, bucket: str | None = None  # pyright: ignore[reportExplicitAny]  # boto3 client: untyped at this boundary
) -> dict:
    """Publish the wallet-address fetch universe to S3 for the crypto-balances producer.
    Returns the published payload. Raises ``DataSpineUnavailable`` on S3 failure — callers on
    the request path treat it as best-effort (WARN, never break the add/delete)."""
    payload = build_wallet_addresses(session)
    _write_s3_json(bucket or settings.market_data_bucket, WALLET_ADDRESSES_KEY, payload, s3_client=s3_client)
    logger.info(
        "published wallet addresses: %d (chain, address) → s3://%s/%s",
        len(payload["addresses"]), bucket or settings.market_data_bucket, WALLET_ADDRESSES_KEY,
    )
    return payload
