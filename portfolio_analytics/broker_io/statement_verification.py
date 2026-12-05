"""Pure deterministic reconciliation of broker statements.

The verifier operates exclusively on a ``BrokerStatement`` and never reads
the raw source.  It reconciles:

1. **Security positions** – opening quantity + net signed activity = closing
   quantity, per (account_id, ticker/isin).

2. **Cash positions** – opening cash + net signed cash movements = closing
   cash, per (account_id, currency).

Design rules
~~~~~~~~~~~~
* No silent coercion: arithmetic is done in ``Decimal`` throughout.
* Missing opening or closing balances → ``UNVERIFIABLE`` outcome rather than
  a false reconciliation success.
* Out-of-period rows → held with reason (the schema already rejects them, but
  the verifier is defensive).
* An aggregate mismatch holds **every** affected row until resolved.
* The verifier is a pure function: given the same input it always returns the
  same output.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from enum import StrEnum
from typing import NamedTuple

from portfolio_analytics.broker_io.statement_schema import (
    BrokerStatement,
    StatementAction,
    StatementHolding,
    StatementTransaction,
    SECURITY_ACTIONS,
)


# ---------------------------------------------------------------------------
# Result types
# ---------------------------------------------------------------------------

class ReconciliationStatus(StrEnum):
    """Outcome of a single reconciliation check."""

    OK = "OK"
    MISMATCH = "MISMATCH"
    UNVERIFIABLE = "UNVERIFIABLE"


class HoldReason(StrEnum):
    """Why a row was held rather than accepted."""

    OUT_OF_PERIOD = "OUT_OF_PERIOD"
    SECURITY_MISMATCH = "SECURITY_MISMATCH"
    CASH_MISMATCH = "CASH_MISMATCH"
    UNVERIFIABLE = "UNVERIFIABLE"


class SecurityKey(NamedTuple):
    account_id: str
    ticker: str | None
    isin: str | None


class CashKey(NamedTuple):
    account_id: str
    currency: str


@dataclass(frozen=True)
class HeldRow:
    """A row that cannot yet be accepted due to a reconciliation issue."""

    source_row: int
    account_id: str
    reason: HoldReason
    detail: str


@dataclass(frozen=True)
class SecurityCheck:
    key: SecurityKey
    opening_qty: Decimal | None
    closing_qty: Decimal | None
    computed_closing_qty: Decimal | None
    status: ReconciliationStatus
    detail: str


@dataclass(frozen=True)
class CashCheck:
    key: CashKey
    opening_amount: Decimal | None
    closing_amount: Decimal | None
    computed_closing_amount: Decimal | None
    status: ReconciliationStatus
    detail: str


@dataclass
class VerificationResult:
    """Aggregate result returned by :func:`verify_statement`."""

    overall_status: ReconciliationStatus
    security_checks: list[SecurityCheck] = field(default_factory=list)
    cash_checks: list[CashCheck] = field(default_factory=list)
    held_rows: list[HeldRow] = field(default_factory=list)

    def is_clean(self) -> bool:
        return self.overall_status == ReconciliationStatus.OK and not self.held_rows


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _security_key(account_id: str, holding: StatementHolding) -> SecurityKey:
    return SecurityKey(
        account_id=account_id,
        ticker=holding.security.ticker,
        isin=holding.security.isin,
    )


def _txn_security_key(txn: StatementTransaction) -> SecurityKey | None:
    if txn.security is None:
        return None
    return SecurityKey(
        account_id=txn.account_id,
        ticker=txn.security.ticker,
        isin=txn.security.isin,
    )


def _cash_key(account_id: str, currency: str) -> CashKey:
    return CashKey(account_id=account_id, currency=currency)


def _signed_qty(txn: StatementTransaction) -> Decimal:
    """Return the *signed* quantity change for a security-action transaction."""
    qty = txn.quantity if txn.quantity is not None else Decimal("0")
    if txn.action in {StatementAction.SELL, StatementAction.TRANSFER_OUT}:
        return -abs(qty)
    return abs(qty)


def _signed_cash(txn: StatementTransaction) -> Decimal:
    """Return the *signed* cash change for any transaction."""
    return txn.net_amount


# ---------------------------------------------------------------------------
# Main verifier
# ---------------------------------------------------------------------------

def verify_statement(
    statement: BrokerStatement,
    *,
    tolerance: Decimal = Decimal("0.005"),
) -> VerificationResult:
    """Reconcile *statement* deterministically and return a :class:`VerificationResult`.

    Parameters
    ----------
    statement:
        A fully-validated ``BrokerStatement``.
    tolerance:
        Maximum absolute difference before a check is treated as a mismatch.
        Defaults to half a cent (``0.005``).

    Returns
    -------
    VerificationResult
        Populated with one ``SecurityCheck`` per (account, security) and one
        ``CashCheck`` per (account, currency).
    """
    result = VerificationResult(overall_status=ReconciliationStatus.OK)

    # ------------------------------------------------------------------
    # Index opening / closing holdings
    # ------------------------------------------------------------------
    opening_sec: dict[SecurityKey, Decimal] = {}
    for h in statement.opening_balances:
        k = _security_key(h.account_id, h)
        # If duplicates exist, sum them (defensive)
        opening_sec[k] = opening_sec.get(k, Decimal("0")) + h.quantity

    closing_sec: dict[SecurityKey, Decimal] = {}
    for h in statement.closing_balances:
        k = _security_key(h.account_id, h)
        closing_sec[k] = closing_sec.get(k, Decimal("0")) + h.quantity

    # ------------------------------------------------------------------
    # Index opening / closing cash
    # ------------------------------------------------------------------
    opening_cash: dict[CashKey, Decimal] = {}
    for c in statement.opening_cash:
        k = _cash_key(c.account_id, c.currency)
        opening_cash[k] = opening_cash.get(k, Decimal("0")) + c.amount

    closing_cash_map: dict[CashKey, Decimal] = {}
    for c in statement.closing_cash:
        k = _cash_key(c.account_id, c.currency)
        closing_cash_map[k] = closing_cash_map.get(k, Decimal("0")) + c.amount

    # ------------------------------------------------------------------
    # Accumulate activity
    # ------------------------------------------------------------------
    # security: net quantity change per key
    activity_qty: dict[SecurityKey, Decimal] = {}
    # cash: net cash change per (account, currency)
    activity_cash: dict[CashKey, Decimal] = {}
    # track which transactions belong to which keys
    txn_by_sec_key: dict[SecurityKey, list[StatementTransaction]] = {}
    txn_by_cash_key: dict[CashKey, list[StatementTransaction]] = {}

    for txn in statement.transactions:
        # Paranoid: skip out-of-period (schema prevents this but be defensive)
        if not (statement.period.start <= txn.trade_date <= statement.period.end):
            result.held_rows.append(
                HeldRow(
                    source_row=txn.source_row,
                    account_id=txn.account_id,
                    reason=HoldReason.OUT_OF_PERIOD,
                    detail=(
                        f"trade_date {txn.trade_date} outside "
                        f"{statement.period.start}..{statement.period.end}"
                    ),
                )
            )
            continue

        # Security quantity
        if txn.action in SECURITY_ACTIONS:
            sk = _txn_security_key(txn)
            if sk is not None:
                activity_qty[sk] = activity_qty.get(sk, Decimal("0")) + _signed_qty(txn)
                txn_by_sec_key.setdefault(sk, []).append(txn)

        # Cash
        ck = _cash_key(txn.account_id, txn.currency)
        activity_cash[ck] = activity_cash.get(ck, Decimal("0")) + _signed_cash(txn)
        txn_by_cash_key.setdefault(ck, []).append(txn)

    # ------------------------------------------------------------------
    # Security reconciliation
    # ------------------------------------------------------------------
    all_sec_keys = (
        frozenset(opening_sec) | frozenset(closing_sec) | frozenset(activity_qty)
    )
    mismatched_sec_keys: set[SecurityKey] = set()

    for k in sorted(all_sec_keys):
        has_opening = k in opening_sec
        has_closing = k in closing_sec

        if not has_opening and not has_closing:
            # Activity only – no balances available to reconcile against
            status = ReconciliationStatus.UNVERIFIABLE
            check = SecurityCheck(
                key=k,
                opening_qty=None,
                closing_qty=None,
                computed_closing_qty=None,
                status=status,
                detail="Neither opening nor closing balance available",
            )
        elif not has_opening:
            status = ReconciliationStatus.UNVERIFIABLE
            check = SecurityCheck(
                key=k,
                opening_qty=None,
                closing_qty=closing_sec.get(k),
                computed_closing_qty=None,
                status=status,
                detail="Opening balance not present; cannot verify",
            )
        elif not has_closing:
            # Holdings-only statements: no fabricated transactions
            # but we cannot reconcile without the closing side
            status = ReconciliationStatus.UNVERIFIABLE
            check = SecurityCheck(
                key=k,
                opening_qty=opening_sec.get(k),
                closing_qty=None,
                computed_closing_qty=None,
                status=status,
                detail="Closing balance not present; cannot verify",
            )
        else:
            o = opening_sec[k]
            c = closing_sec[k]
            delta = activity_qty.get(k, Decimal("0"))
            computed = o + delta
            diff = abs(computed - c)
            if diff <= tolerance:
                status = ReconciliationStatus.OK
                detail = f"opening={o} + activity={delta} = computed={computed} ≈ closing={c}"
            else:
                status = ReconciliationStatus.MISMATCH
                mismatched_sec_keys.add(k)
                detail = (
                    f"opening={o} + activity={delta} = computed={computed}; "
                    f"closing={c}; diff={diff}"
                )
            check = SecurityCheck(
                key=k,
                opening_qty=o,
                closing_qty=c,
                computed_closing_qty=computed,
                status=status,
                detail=detail,
            )

        result.security_checks.append(check)

    # Collect held rows for mismatched security keys
    for sk in mismatched_sec_keys:
        for txn in txn_by_sec_key.get(sk, []):
            result.held_rows.append(
                HeldRow(
                    source_row=txn.source_row,
                    account_id=txn.account_id,
                    reason=HoldReason.SECURITY_MISMATCH,
                    detail=(
                        f"Security position mismatch for "
                        f"ticker={sk.ticker!r} isin={sk.isin!r}"
                    ),
                )
            )

    # ------------------------------------------------------------------
    # Cash reconciliation
    # ------------------------------------------------------------------
    all_cash_keys = (
        frozenset(opening_cash) | frozenset(closing_cash_map) | frozenset(activity_cash)
    )
    mismatched_cash_keys: set[CashKey] = set()

    for k in sorted(all_cash_keys):
        has_opening = k in opening_cash
        has_closing = k in closing_cash_map

        if not has_opening and not has_closing:
            status = ReconciliationStatus.UNVERIFIABLE
            check = CashCheck(
                key=k,
                opening_amount=None,
                closing_amount=None,
                computed_closing_amount=None,
                status=status,
                detail="Neither opening nor closing cash balance available",
            )
        elif not has_opening:
            status = ReconciliationStatus.UNVERIFIABLE
            check = CashCheck(
                key=k,
                opening_amount=None,
                closing_amount=closing_cash_map.get(k),
                computed_closing_amount=None,
                status=status,
                detail="Opening cash balance not present; cannot verify",
            )
        elif not has_closing:
            status = ReconciliationStatus.UNVERIFIABLE
            check = CashCheck(
                key=k,
                opening_amount=opening_cash.get(k),
                closing_amount=None,
                computed_closing_amount=None,
                status=status,
                detail="Closing cash balance not present; cannot verify",
            )
        else:
            o = opening_cash[k]
            c = closing_cash_map[k]
            delta = activity_cash.get(k, Decimal("0"))
            computed = o + delta
            diff = abs(computed - c)
            if diff <= tolerance:
                status = ReconciliationStatus.OK
                detail = f"opening={o} + activity={delta} = computed={computed} ≈ closing={c}"
            else:
                status = ReconciliationStatus.MISMATCH
                mismatched_cash_keys.add(k)
                detail = (
                    f"opening={o} + activity={delta} = computed={computed}; "
                    f"closing={c}; diff={diff}"
                )
            check = CashCheck(
                key=k,
                opening_amount=o,
                closing_amount=c,
                computed_closing_amount=computed,
                status=status,
                detail=detail,
            )

        result.cash_checks.append(check)

    # Collect held rows for mismatched cash keys
    for ck in mismatched_cash_keys:
        for txn in txn_by_cash_key.get(ck, []):
            result.held_rows.append(
                HeldRow(
                    source_row=txn.source_row,
                    account_id=txn.account_id,
                    reason=HoldReason.CASH_MISMATCH,
                    detail=(
                        f"Cash balance mismatch for "
                        f"account={ck.account_id!r} currency={ck.currency!r}"
                    ),
                )
            )

    # ------------------------------------------------------------------
    # Promote UNVERIFIABLE checks to result
    # ------------------------------------------------------------------
    has_mismatch = any(
        c.status == ReconciliationStatus.MISMATCH
        for c in (*result.security_checks, *result.cash_checks)
    )
    has_unverifiable = any(
        c.status == ReconciliationStatus.UNVERIFIABLE
        for c in (*result.security_checks, *result.cash_checks)
    )

    if has_mismatch:
        result.overall_status = ReconciliationStatus.MISMATCH
    elif has_unverifiable:
        result.overall_status = ReconciliationStatus.UNVERIFIABLE

    # Annotate held rows for unverifiable checks (only the transaction rows)
    for check in result.security_checks:
        if check.status == ReconciliationStatus.UNVERIFIABLE:
            for txn in txn_by_sec_key.get(check.key, []):
                result.held_rows.append(
                    HeldRow(
                        source_row=txn.source_row,
                        account_id=txn.account_id,
                        reason=HoldReason.UNVERIFIABLE,
                        detail=check.detail,
                    )
                )
    for check in result.cash_checks:
        if check.status == ReconciliationStatus.UNVERIFIABLE:
            for txn in txn_by_cash_key.get(check.key, []):
                result.held_rows.append(
                    HeldRow(
                        source_row=txn.source_row,
                        account_id=txn.account_id,
                        reason=HoldReason.UNVERIFIABLE,
                        detail=check.detail,
                    )
                )

    return result
