"""Transaction & tax-lot ledger — the descriptive data substrate (F1).

Processes a chronological list of transactions into **tax lots**, **realized
gains** (short/long-term), open positions, and the **external cash flows** the
return engine needs. Pure stdlib, data-source-agnostic (takes a transaction
list, not a broker client) so it's unit-testable in isolation and reusable
unchanged across front ends.

This is accounting, not advice — it records what happened. It feeds:
  - `analytics.returns` (external cash flows → XIRR; valuations → TWR),
  - the v0 tax-*reporting* surface (realized/unrealized, holding period),
without ever prescribing a trade.

Lot relief defaults to **FIFO** (the IRS default when no specific lot is
identified). Fees fold into cost basis on buys and reduce proceeds on sells.
Holding period > 365 days ⇒ long-term (IRS "more than one year").
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from enum import StrEnum

from nousergon_lib.quant.returns import CashFlow

_LONG_TERM_DAYS = 365


class TxnType(StrEnum):
    """Transaction kinds. DEPOSIT/WITHDRAWAL are the only *external* cash flows;
    BUY/REINVESTMENT/SELL/DIVIDEND move cash within the portfolio (internal).

    REINVESTMENT is a dividend reinvestment (DRP/DRIP): shares bought with a dividend
    paid on the same holding. Economically it IS a buy — it opens a tax lot at its
    price and moves cash out exactly like ``BUY`` — and every consumer treats it as
    one via ``is_purchase``/``PURCHASE_TYPES``. It is a distinct member only so the
    record can say "this buy was your dividend" (metron-ops#335); the dividend cash
    itself is still its own ``DIVIDEND`` row."""

    BUY = "BUY"
    REINVESTMENT = "REINVESTMENT"  # dividend reinvestment — a BUY funded by a dividend
    SELL = "SELL"
    DIVIDEND = "DIVIDEND"
    INTEREST = "INTEREST"  # cash-in like DIVIDEND; canonical layer needs a distinct member
    DEPOSIT = "DEPOSIT"
    WITHDRAWAL = "WITHDRAWAL"
    FEE = "FEE"
    SPLIT = "SPLIT"  # quantity = new:old ratio (2.0 = 2-for-1)
    # Securities moved in or out IN KIND (ACATS, a journal between accounts, a transfer to
    # another broker) — metron-ops#378. ``amount`` is the transfer-date market value: the
    # external capital the transfer brings in or takes out. On TRANSFER_IN ``price`` is the
    # carried cost basis per share (the custodian's), 0 when the source does not report it.
    TRANSFER_IN = "TRANSFER_IN"
    TRANSFER_OUT = "TRANSFER_OUT"

    @property
    def is_purchase(self) -> bool:
        """True for every type that acquires shares for cash (BUY and REINVESTMENT).

        Branch on this, never on ``is TxnType.BUY``, wherever the question is "does
        this open a lot / bring capital into the holdings" — a reinvested dividend
        answers yes, and a check that names only BUY silently drops it."""
        return self in PURCHASE_TYPES


# Types that acquire shares for cash. Anything that switches on "is this a buy" reads
# this set (or ``TxnType.is_purchase``) so REINVESTMENT can never be half-handled.
PURCHASE_TYPES: frozenset[TxnType] = frozenset({TxnType.BUY, TxnType.REINVESTMENT})

# Security transfers in kind (metron-ops#378). External capital at transfer-date market
# value, and never a purchase or a sale: a transfer opens or relieves lots without moving
# cash and without realizing a gain.
TRANSFER_TYPES: frozenset[TxnType] = frozenset({TxnType.TRANSFER_IN, TxnType.TRANSFER_OUT})

# How each type moves a position's share count: +1 adds shares, -1 removes them. Types
# absent here move no shares (SPLIT rescales; consumers handle it on its own). Anything
# that signs a traded quantity reads this map, so a transfer out can never count as a buy.
POSITION_SIGN: dict[TxnType, float] = {
    TxnType.BUY: 1.0,
    TxnType.REINVESTMENT: 1.0,
    TxnType.TRANSFER_IN: 1.0,
    TxnType.SELL: -1.0,
    TxnType.TRANSFER_OUT: -1.0,
}


@dataclass(frozen=True)
class Transaction:
    """A dated portfolio event. Cash amounts are positive magnitudes; the type
    determines direction. ``quantity``/``price`` apply to BUY/REINVESTMENT/SELL (shares,
    per-share); ``quantity`` is the ratio for SPLIT; ``amount`` is the cash
    magnitude for DEPOSIT/WITHDRAWAL/DIVIDEND/FEE. For TRANSFER_IN/TRANSFER_OUT
    ``quantity`` is the shares moved, ``amount`` the transfer-date market value, and
    ``price`` (TRANSFER_IN only) the carried cost basis per share, 0 when unknown."""

    when: date
    type: TxnType
    ticker: str = ""
    quantity: float = 0.0
    price: float = 0.0
    amount: float = 0.0
    fees: float = 0.0
    currency: str = "USD"
    # TRANSFER_IN only: the original acquisition date the source carries, None when it does
    # not report one. The transfer date is never a stand-in for it.
    acquired: date | None = None


@dataclass
class Lot:
    """An open tax lot — remaining shares acquired on one date at one basis.

    ``basis_known`` / ``holding_start_known`` are independent: a lot received in kind may
    carry its original basis but not its original acquisition date, or the reverse. When a
    flag is False the matching number (``cost_per_share`` 0.0, ``open_date`` the transfer
    date) is only a placeholder — never a measurement. Use ``measured_cost_basis`` and
    ``measured_holding_days`` wherever a figure is reported."""

    ticker: str
    open_date: date
    quantity: float
    cost_per_share: float
    basis_known: bool = True
    holding_start_known: bool = True

    @property
    def cost_basis(self) -> float:
        return self.quantity * self.cost_per_share

    @property
    def measured_cost_basis(self) -> float | None:
        """Total cost basis, or None when the basis is unknown."""
        return self.cost_basis if self.basis_known else None

    def measured_holding_days(self, asof: date) -> int | None:
        """Days held at ``asof``, or None when the acquisition date is unknown."""
        return (asof - self.open_date).days if self.holding_start_known else None


@dataclass(frozen=True)
class RealizedGain:
    """A closed lot (or partial), with proceeds, cost basis, and holding period.

    Carries the lot's two known-state flags. ``gain``/``holding_days``/``long_term`` are
    the raw arithmetic over the recorded numbers (legacy callers that need a float);
    ``measured_gain`` / ``measured_holding_days`` / ``term`` are None when the figure is
    not known, and are what every report reads."""

    ticker: str
    open_date: date
    close_date: date
    quantity: float
    proceeds: float
    cost_basis: float
    basis_known: bool = True
    holding_start_known: bool = True

    @property
    def gain(self) -> float:
        return self.proceeds - self.cost_basis

    @property
    def holding_days(self) -> int:
        return (self.close_date - self.open_date).days

    @property
    def long_term(self) -> bool:
        return self.holding_days > _LONG_TERM_DAYS

    @property
    def measured_gain(self) -> float | None:
        """Realized gain, or None when the cost basis is unknown."""
        return self.gain if self.basis_known else None

    @property
    def measured_holding_days(self) -> int | None:
        """Holding period in days, or None when the acquisition date is unknown."""
        return self.holding_days if self.holding_start_known else None

    @property
    def term(self) -> str | None:
        """``"short"`` / ``"long"``, or None when the acquisition date is unknown."""
        if not self.holding_start_known:
            return None
        return "long" if self.long_term else "short"


@dataclass
class Ledger:
    """Result of processing transactions: open lots + realized gains + cash."""

    open_lots: dict[str, list[Lot]] = field(default_factory=dict)
    realized: list[RealizedGain] = field(default_factory=list)
    cash: float = 0.0

    def position(self, ticker: str) -> tuple[float, float]:
        """Return ``(total_shares, average_cost_per_share)`` for an open position.

        ``(0.0, 0.0)`` if no open lots. Average cost is share-weighted.
        """
        lots = self.open_lots.get(ticker, [])
        shares = sum(lot.quantity for lot in lots)
        if shares <= 0:
            return 0.0, 0.0
        basis = sum(lot.cost_basis for lot in lots)
        return shares, basis / shares

    def unrealized(self, prices: dict[str, float]) -> dict[str, float]:
        """Per-ticker unrealized gain at ``prices`` (market value − cost basis).

        Tickers absent from ``prices`` are skipped (can't value them), and so are tickers
        holding a lot of unknown basis — the gain on those shares is unknown, so the
        ticker's total is too.
        """
        out: dict[str, float] = {}
        for ticker, lots in self.open_lots.items():
            if ticker not in prices or any(not lot.basis_known for lot in lots):
                continue
            shares = sum(lot.quantity for lot in lots)
            basis = sum(lot.cost_basis for lot in lots)
            out[ticker] = shares * prices[ticker] - basis
        return out

    def realized_totals(self) -> tuple[float, float]:
        """Return ``(short_term_gain, long_term_gain)`` summed over realized lots whose
        gain AND term are both known. Lots with an unknown basis or acquisition date are
        left out (see ``unknown_realized``) rather than guessed into a bucket."""
        st = sum(r.gain for r in self.realized if r.basis_known and r.term == "short")
        lt = sum(r.gain for r in self.realized if r.basis_known and r.term == "long")
        return st, lt

    def unknown_realized(self) -> list[RealizedGain]:
        """Realized lots whose gain or term is unknown (basis or acquisition date)."""
        return [r for r in self.realized if not (r.basis_known and r.holding_start_known)]


def build_ledger(transactions: list[Transaction]) -> Ledger:
    """Process transactions chronologically into a `Ledger` (FIFO lot relief).

    Raises ``ValueError`` on a SELL exceeding shares held (fail loud — a sell of
    unheld shares is a data-integrity error, never silently clamped).
    """
    ledger = Ledger()
    for txn in sorted(transactions, key=lambda t: t.when):
        _apply(ledger, txn)
    return ledger


def _apply(ledger: Ledger, txn: Transaction) -> None:
    if txn.type is TxnType.DEPOSIT:
        ledger.cash += txn.amount
    elif txn.type is TxnType.WITHDRAWAL:
        ledger.cash -= txn.amount
    elif txn.type is TxnType.DIVIDEND:
        ledger.cash += txn.amount
    elif txn.type is TxnType.INTEREST:
        ledger.cash += txn.amount
    elif txn.type is TxnType.FEE:
        ledger.cash -= txn.amount
    elif txn.type.is_purchase:  # BUY and REINVESTMENT: identical lot + cash handling
        _buy(ledger, txn)
    elif txn.type is TxnType.SELL:
        _sell(ledger, txn)
    elif txn.type is TxnType.SPLIT:
        _split(ledger, txn)
    elif txn.type is TxnType.TRANSFER_IN:
        _transfer_in(ledger, txn)
    elif txn.type is TxnType.TRANSFER_OUT:
        _transfer_out(ledger, txn)


def _buy(ledger: Ledger, txn: Transaction) -> None:
    if txn.quantity <= 0:
        return
    # Per-share cost. A broker's money-market / cash-sweep BUY (FDRXX, SPAXX, a 401(k)
    # CIT) frequently reports price=0 — or omits it — while ``amount`` carries the true
    # cash invested. Using price then gives a $0 cost basis for a fund actually worth its
    # full NAV (metron-ops#61). Fall back to amount/quantity when price is missing; price
    # stays authoritative whenever it's reported. ``amount`` is a positive magnitude that
    # already includes fees, so don't double-count them in that branch.
    if txn.price > 0:
        cost_per_share = txn.price + txn.fees / txn.quantity  # fees → cost basis
        cash_out = txn.quantity * txn.price + txn.fees
    elif txn.amount > 0:
        cost_per_share = txn.amount / txn.quantity
        cash_out = txn.amount
    else:
        cost_per_share = txn.fees / txn.quantity  # degenerate: neither price nor amount
        cash_out = txn.fees
    ledger.open_lots.setdefault(txn.ticker, []).append(
        Lot(ticker=txn.ticker, open_date=txn.when, quantity=txn.quantity, cost_per_share=cost_per_share)
    )
    ledger.cash -= cash_out


def _sell(ledger: Ledger, txn: Transaction) -> None:
    if txn.quantity <= 0:
        return
    lots = ledger.open_lots.get(txn.ticker, [])
    available = sum(lot.quantity for lot in lots)
    if txn.quantity > available + 1e-9:
        raise ValueError(f"SELL of {txn.quantity} {txn.ticker} on {txn.when} exceeds {available} shares held")
    # Proceeds net of fees, allocated across closed lots pro-rata by share.
    net_proceeds_per_share = txn.price - txn.fees / txn.quantity
    ledger.realized.extend(
        relieve_lots(lots, txn.quantity, close_date=txn.when, proceeds_per_share=net_proceeds_per_share)
    )
    ledger.cash += txn.quantity * txn.price - txn.fees


def _transfer_in(ledger: Ledger, txn: Transaction) -> None:
    """Open a lot for shares received in kind. No cash moves and nothing is purchased.

    The lot carries the custodian's cost basis per share (``price``) when the source
    reports it, so tax lots survive the move. Without a positive carried basis the lot's
    ``basis_known`` is False and its cost is a 0.0 placeholder: the transfer-date market
    value (``amount``) is the external capital that arrived, NOT the tax basis, and is
    never substituted for it. Likewise the original acquisition date is ``txn.acquired``
    when the source supplies it; otherwise ``holding_start_known`` is False and the
    transfer date only places the lot in FIFO order. The two flags are independent."""
    if txn.quantity <= 0:
        return
    basis_known = txn.price > 0
    holding_start_known = txn.acquired is not None
    ledger.open_lots.setdefault(txn.ticker, []).append(
        Lot(
            ticker=txn.ticker,
            open_date=txn.acquired if txn.acquired is not None else txn.when,
            quantity=txn.quantity,
            cost_per_share=txn.price if basis_known else 0.0,
            basis_known=basis_known,
            holding_start_known=holding_start_known,
        )
    )


def _transfer_out(ledger: Ledger, txn: Transaction) -> None:
    """Relieve lots (FIFO) for shares sent out in kind. A transfer is not a disposal, so
    it realizes no gain and moves no cash: the lots leave with their basis.

    Raises ``ValueError`` on a transfer exceeding shares held, exactly like a SELL."""
    if txn.quantity <= 0:
        return
    lots = ledger.open_lots.get(txn.ticker, [])
    available = sum(lot.quantity for lot in lots)
    if txn.quantity > available + 1e-9:
        raise ValueError(
            f"TRANSFER_OUT of {txn.quantity} {txn.ticker} on {txn.when} exceeds {available} shares held"
        )
    relieve_lots(lots, txn.quantity, close_date=txn.when, proceeds_per_share=0.0)  # gains discarded


def relieve_lots(
    lots: list[Lot], quantity: float, *, close_date: date, proceeds_per_share: float
) -> list[RealizedGain]:
    """Close ``quantity`` shares against ``lots`` **in list order**, returning one
    `RealizedGain` per lot touched (a partial lot yields a partial gain).

    Mutates ``lots``: consumed quantity is removed and fully closed lots are popped. The
    list order IS the relief order — chronological order gives FIFO (the ledger's
    default); a caller that wants specific-lot relief passes the chosen lots in the
    chosen order (see ``tax.hypothetical_sale``). Relief stops when the lots run out, so
    the caller checks availability first.
    """
    realized: list[RealizedGain] = []
    remaining = quantity
    while remaining > 1e-9 and lots:
        lot = lots[0]
        closed = min(lot.quantity, remaining)
        realized.append(
            RealizedGain(
                ticker=lot.ticker,
                open_date=lot.open_date,
                close_date=close_date,
                quantity=closed,
                proceeds=closed * proceeds_per_share,
                cost_basis=closed * lot.cost_per_share,
                basis_known=lot.basis_known,
                holding_start_known=lot.holding_start_known,
            )
        )
        lot.quantity -= closed
        remaining -= closed
        if lot.quantity <= 1e-9:
            lots.pop(0)
    return realized


def _split(ledger: Ledger, txn: Transaction) -> None:
    """Apply a stock split: ratio = new:old (2.0 = 2-for-1). Shares ×ratio, basis
    ÷ratio per share, so total cost basis is preserved. No-op if no open lots."""
    if txn.quantity <= 0:
        return
    for lot in ledger.open_lots.get(txn.ticker, []):
        lot.quantity *= txn.quantity
        lot.cost_per_share /= txn.quantity


def supply_lot_details(
    lot: Lot, *, cost_basis: float | None = None, acquired: date | None = None
) -> None:
    """Make a lot's missing basis and/or acquisition date known from a broker lot or a
    manual correction. ``cost_basis`` is the lot's TOTAL original basis and must be
    positive; ``acquired`` is the original acquisition date. Values already known are
    never overwritten, and an unknown value is only filled from what the caller passes —
    the transfer date or market value is never used. Mutates ``lot``."""
    if cost_basis is not None and cost_basis > 0 and not lot.basis_known and lot.quantity > 0:
        lot.cost_per_share = cost_basis / lot.quantity
        lot.basis_known = True
    if acquired is not None and not lot.holding_start_known:
        lot.open_date = acquired
        lot.holding_start_known = True


def apply_broker_lots(lots: list[Lot], broker_lots: list[tuple[float, date, float]]) -> None:
    """Fill unknown lot details from broker-reported open lots ``(quantity, open_date,
    total_cost_basis)`` for the same holding. A broker lot matches an unknown lot only by
    equal quantity, each broker lot at most once. A broker open date equal to the lot's
    placeholder (transfer) date is not taken as the original acquisition date — it is
    indistinguishable from the broker restating the transfer. Mutates ``lots``."""
    unused = list(broker_lots)
    for lot in lots:
        if lot.basis_known and lot.holding_start_known:
            continue
        for i, (qty, opened, basis) in enumerate(unused):
            if abs(qty - lot.quantity) > 1e-6:
                continue
            supply_lot_details(
                lot,
                cost_basis=basis,
                acquired=opened if opened != lot.open_date else None,
            )
            del unused[i]
            break


def external_cash_flows(transactions: list[Transaction]) -> list[CashFlow]:
    """Extract investor-perspective external cash flows for XIRR.

    DEPOSIT/WITHDRAWAL are external (money into/out of the portfolio), and so is a
    security transfer in kind, at its transfer-date market value (metron-ops#378). Sign
    convention matches `analytics.returns.xirr`: a DEPOSIT or TRANSFER_IN (capital you
    put in) is **negative**; a WITHDRAWAL or TRANSFER_OUT (capital you took out) is
    **positive**. The caller appends the terminal portfolio value as a final positive flow.
    """
    flows: list[CashFlow] = []
    for txn in sorted(transactions, key=lambda t: t.when):
        if txn.type in (TxnType.DEPOSIT, TxnType.TRANSFER_IN):
            flows.append(CashFlow(txn.when, -txn.amount))
        elif txn.type in (TxnType.WITHDRAWAL, TxnType.TRANSFER_OUT):
            flows.append(CashFlow(txn.when, txn.amount))
    return flows
