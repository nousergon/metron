"""Structured extraction contract for broker statements.

Each statement contains:
- A period (open date, close date)
- Zero or more transaction rows (activity)
- Zero or more opening-balance rows
- Zero or more closing-balance rows (holdings)
- An optional cash summary per currency

Every row carries a ``source_row`` reference back to the raw input so that
downstream components can cite exactly which line of the original file is
at fault when validation fails.
"""
from __future__ import annotations

import math
from datetime import date
from decimal import Decimal
from enum import StrEnum
from typing import Final

from pydantic import BaseModel, field_validator, model_validator


# ---------------------------------------------------------------------------
# Supported statement actions
# ---------------------------------------------------------------------------

class StatementAction(StrEnum):
    """Canonical action codes recognised in broker statements."""

    BUY = "BUY"
    SELL = "SELL"
    REINVEST = "REINVEST"
    FEE = "FEE"
    TRANSFER_IN = "TRANSFER_IN"
    TRANSFER_OUT = "TRANSFER_OUT"
    DIVIDEND = "DIVIDEND"
    INTEREST = "INTEREST"
    TAX = "TAX"
    DEPOSIT = "DEPOSIT"
    WITHDRAWAL = "WITHDRAWAL"


# Actions that move security quantity
SECURITY_ACTIONS: Final[frozenset[StatementAction]] = frozenset(
    {
        StatementAction.BUY,
        StatementAction.SELL,
        StatementAction.REINVEST,
        StatementAction.TRANSFER_IN,
        StatementAction.TRANSFER_OUT,
    }
)

# Actions that require security fields
SECURITY_REQUIRED_ACTIONS: Final[frozenset[StatementAction]] = SECURITY_ACTIONS

# Actions that move cash only
CASH_ONLY_ACTIONS: Final[frozenset[StatementAction]] = frozenset(
    {
        StatementAction.FEE,
        StatementAction.DIVIDEND,
        StatementAction.INTEREST,
        StatementAction.TAX,
        StatementAction.DEPOSIT,
        StatementAction.WITHDRAWAL,
    }
)


# ---------------------------------------------------------------------------
# Security reference (CanonicalSecurity mapping)
# ---------------------------------------------------------------------------

class StatementSecurity(BaseModel):
    """Minimal security descriptor that maps to CanonicalSecurity.

    At least one of ``ticker`` or ``isin`` must be present.
    """

    model_config = {"frozen": True}

    ticker: str | None = None
    isin: str | None = None
    name: str | None = None
    currency: str  # ISO-4217, e.g. "USD"

    @model_validator(mode="after")
    def _require_ticker_or_isin(self) -> "StatementSecurity":
        if not self.ticker and not self.isin:
            raise ValueError("At least one of 'ticker' or 'isin' must be provided")
        return self

    @field_validator("currency")
    @classmethod
    def _currency_non_empty(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("currency must not be blank")
        return v.upper()


# ---------------------------------------------------------------------------
# Transaction row (CanonicalActivity mapping)
# ---------------------------------------------------------------------------

class StatementTransaction(BaseModel):
    """A single activity row extracted from a broker statement.

    Maps to CanonicalActivity.  ``source_row`` is the 1-based line number
    (or key) in the raw source file.
    """

    model_config = {"frozen": True}

    source_row: int
    account_id: str
    trade_date: date
    settle_date: date | None = None
    action: StatementAction
    security: StatementSecurity | None = None
    quantity: Decimal | None = None  # signed: positive = acquired
    price: Decimal | None = None
    fees: Decimal = Decimal("0")
    currency: str  # cash currency for this transaction
    gross_amount: Decimal | None = None  # price * quantity, pre-fee
    net_amount: Decimal  # cash impact (positive = cash received)
    description: str | None = None

    @field_validator("currency")
    @classmethod
    def _currency_non_empty(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("currency must not be blank")
        return v.upper()

    @field_validator("quantity", "price", "fees", "gross_amount", "net_amount", mode="before")
    @classmethod
    def _reject_non_finite(cls, v: object) -> object:
        if isinstance(v, float) and not math.isfinite(v):
            raise ValueError(f"Non-finite value is not allowed: {v!r}")
        return v

    @model_validator(mode="after")
    def _validate_security_actions(self) -> "StatementTransaction":
        if self.action in SECURITY_REQUIRED_ACTIONS:
            if self.security is None:
                raise ValueError(
                    f"action {self.action!r} requires a 'security' field"
                )
            if self.quantity is None:
                raise ValueError(
                    f"action {self.action!r} requires 'quantity'"
                )
            if self.price is None:
                raise ValueError(
                    f"action {self.action!r} requires 'price'"
                )
        return self

    @model_validator(mode="after")
    def _validate_non_negative_fees(self) -> "StatementTransaction":
        if self.fees < 0:
            raise ValueError("fees must be >= 0")
        return self

    @model_validator(mode="after")
    def _validate_non_negative_price(self) -> "StatementTransaction":
        if self.price is not None and self.price < 0:
            raise ValueError("price must be >= 0")
        return self

    @model_validator(mode="after")
    def _validate_dates(self) -> "StatementTransaction":
        if self.settle_date is not None and self.settle_date < self.trade_date:
            raise ValueError("settle_date must not precede trade_date")
        return self


# ---------------------------------------------------------------------------
# Balance rows (CanonicalHolding mapping)
# ---------------------------------------------------------------------------

class StatementHolding(BaseModel):
    """A single balance row extracted from a broker statement.

    Maps to CanonicalHolding.
    """

    model_config = {"frozen": True}

    source_row: int
    account_id: str
    as_of_date: date
    security: StatementSecurity
    quantity: Decimal  # shares / units held
    market_value: Decimal | None = None
    cost_basis: Decimal | None = None

    @field_validator("quantity", "market_value", "cost_basis", mode="before")
    @classmethod
    def _reject_non_finite(cls, v: object) -> object:
        if isinstance(v, float) and not math.isfinite(v):
            raise ValueError(f"Non-finite value is not allowed: {v!r}")
        return v


# ---------------------------------------------------------------------------
# Cash balance row
# ---------------------------------------------------------------------------

class StatementCashBalance(BaseModel):
    """Cash balance for a single currency in a single account."""

    model_config = {"frozen": True}

    source_row: int
    account_id: str
    as_of_date: date
    currency: str
    amount: Decimal

    @field_validator("currency")
    @classmethod
    def _currency_non_empty(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("currency must not be blank")
        return v.upper()

    @field_validator("amount", mode="before")
    @classmethod
    def _reject_non_finite(cls, v: object) -> object:
        if isinstance(v, float) and not math.isfinite(v):
            raise ValueError(f"Non-finite value is not allowed: {v!r}")
        return v


# ---------------------------------------------------------------------------
# Top-level statement envelope
# ---------------------------------------------------------------------------

class StatementPeriod(BaseModel):
    """The date range that a statement covers (both endpoints inclusive)."""

    model_config = {"frozen": True}

    start: date
    end: date

    @model_validator(mode="after")
    def _start_before_end(self) -> "StatementPeriod":
        if self.start > self.end:
            raise ValueError("period start must not be after period end")
        return self


class BrokerStatement(BaseModel):
    """Full structured extraction contract for a single broker statement.

    Collects all extracted rows and the statement period so that downstream
    reconciliation can operate purely on this model without touching the raw
    source again.
    """

    model_config = {"frozen": True}

    broker: str
    account_ids: list[str]  # all accounts present in this statement
    period: StatementPeriod
    transactions: list[StatementTransaction] = []
    opening_balances: list[StatementHolding] = []
    closing_balances: list[StatementHolding] = []
    opening_cash: list[StatementCashBalance] = []
    closing_cash: list[StatementCashBalance] = []

    @model_validator(mode="after")
    def _accounts_non_empty(self) -> "BrokerStatement":
        if not self.account_ids:
            raise ValueError("account_ids must not be empty")
        return self

    @model_validator(mode="after")
    def _transactions_in_period(self) -> "BrokerStatement":
        """All transaction trade dates must fall within the statement period."""
        for txn in self.transactions:
            if not (self.period.start <= txn.trade_date <= self.period.end):
                raise ValueError(
                    f"Transaction on source_row={txn.source_row} has "
                    f"trade_date={txn.trade_date} outside the statement "
                    f"period {self.period.start}..{self.period.end}"
                )
        return self
