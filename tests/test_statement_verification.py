"""Tests for portfolio_analytics.broker_io.statement_verification."""
from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest

from portfolio_analytics.broker_io.statement_schema import BrokerStatement
from portfolio_analytics.broker_io.statement_verification import (
    HoldReason,
    ReconciliationStatus,
    VerificationResult,
    verify_statement,
)


# ---------------------------------------------------------------------------
# Builder helpers (all dicts so pydantic coerces them naturally)
# ---------------------------------------------------------------------------

_PERIOD = {"start": "2024-01-01", "end": "2024-01-31"}
_SEC_AAPL = {"ticker": "AAPL", "isin": "US0378331005", "currency": "USD"}
_SEC_MSFT = {"ticker": "MSFT", "currency": "USD"}
_SEC_EUR_BOND = {"isin": "DE0001102580", "currency": "EUR"}


def _statement(
    *,
    broker: str = "TestBroker",
    account_ids: list[str] | None = None,
    period: dict | None = None,
    transactions: list[dict] | None = None,
    opening_balances: list[dict] | None = None,
    closing_balances: list[dict] | None = None,
    opening_cash: list[dict] | None = None,
    closing_cash: list[dict] | None = None,
) -> BrokerStatement:
    return BrokerStatement(
        broker=broker,
        account_ids=account_ids or ["ACC1"],
        period=period or _PERIOD,
        transactions=transactions or [],
        opening_balances=opening_balances or [],
        closing_balances=closing_balances or [],
        opening_cash=opening_cash or [],
        closing_cash=closing_cash or [],
    )


def _txn(
    *,
    source_row: int,
    account_id: str = "ACC1",
    trade_date: str = "2024-01-10",
    action: str,
    security: dict | None = None,
    quantity: str | None = None,
    price: str | None = None,
    fees: str = "0",
    currency: str = "USD",
    net_amount: str,
) -> dict:
    d: dict = {
        "source_row": source_row,
        "account_id": account_id,
        "trade_date": trade_date,
        "action": action,
        "fees": fees,
        "currency": currency,
        "net_amount": net_amount,
    }
    if security is not None:
        d["security"] = security
    if quantity is not None:
        d["quantity"] = quantity
    if price is not None:
        d["price"] = price
    return d


def _holding(
    *,
    source_row: int,
    account_id: str = "ACC1",
    as_of_date: str,
    security: dict,
    quantity: str,
    market_value: str | None = None,
) -> dict:
    d: dict = {
        "source_row": source_row,
        "account_id": account_id,
        "as_of_date": as_of_date,
        "security": security,
        "quantity": quantity,
    }
    if market_value is not None:
        d["market_value"] = market_value
    return d


def _cash(
    *,
    source_row: int,
    account_id: str = "ACC1",
    as_of_date: str,
    currency: str = "USD",
    amount: str,
) -> dict:
    return {
        "source_row": source_row,
        "account_id": account_id,
        "as_of_date": as_of_date,
        "currency": currency,
        "amount": amount,
    }


# ---------------------------------------------------------------------------
# No-data statement
# ---------------------------------------------------------------------------

class TestEmptyStatement:
    def test_empty_statement_is_clean(self) -> None:
        s = _statement()
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK
        assert result.is_clean()
        assert result.held_rows == []


# ---------------------------------------------------------------------------
# Buy reconciliation
# ---------------------------------------------------------------------------

class TestBuyReconciliation:
    def test_buy_reconciles(self) -> None:
        """Buy 10 AAPL; opening 0, closing 10 → OK."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="10",
                    price="150",
                    net_amount="-1500",
                )
            ],
            opening_balances=[
                _holding(
                    source_row=2,
                    as_of_date="2024-01-01",
                    security=_SEC_AAPL,
                    quantity="0",
                )
            ],
            closing_balances=[
                _holding(
                    source_row=3,
                    as_of_date="2024-01-31",
                    security=_SEC_AAPL,
                    quantity="10",
                )
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="2000")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="500")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK
        assert result.held_rows == []

    def test_buy_with_fee_reconciles(self) -> None:
        """Buy 5 AAPL @ 150, fee $5; cash impact = -755; opening cash 1000 → closing 245."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="5",
                    price="150",
                    fees="5",
                    net_amount="-755",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="0")
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="5")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="245")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Sell reconciliation
# ---------------------------------------------------------------------------

class TestSellReconciliation:
    def test_sell_reconciles(self) -> None:
        """Sell 10 AAPL @ 160; opening 10 → closing 0; cash: 1000 → 2600."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="SELL",
                    security=_SEC_AAPL,
                    quantity="10",
                    price="160",
                    net_amount="1600",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="10")
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="0")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="2600")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Reinvestment
# ---------------------------------------------------------------------------

class TestReinvestReconciliation:
    def test_reinvest_reconciles(self) -> None:
        """Dividend reinvested: 2 extra shares, net cash 0."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="REINVEST",
                    security=_SEC_AAPL,
                    quantity="2",
                    price="150",
                    net_amount="0",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="10")
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="12")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="500")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="500")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Fee (cash-only action)
# ---------------------------------------------------------------------------

class TestFeeReconciliation:
    def test_fee_cash_reconciles(self) -> None:
        """Fee of $20 reduces cash from 1000 to 980."""
        s = _statement(
            transactions=[
                _txn(source_row=1, action="FEE", net_amount="-20")
            ],
            opening_cash=[_cash(source_row=2, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=3, as_of_date="2024-01-31", amount="980")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Transfer in / out
# ---------------------------------------------------------------------------

class TestTransferReconciliation:
    def test_transfer_in_reconciles(self) -> None:
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="TRANSFER_IN",
                    security=_SEC_MSFT,
                    quantity="20",
                    price="300",
                    net_amount="0",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_MSFT, quantity="0")
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_MSFT, quantity="20")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="0")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="0")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK

    def test_transfer_out_reconciles(self) -> None:
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="TRANSFER_OUT",
                    security=_SEC_MSFT,
                    quantity="20",
                    price="300",
                    net_amount="0",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_MSFT, quantity="20")
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_MSFT, quantity="0")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="0")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="0")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Multiple accounts
# ---------------------------------------------------------------------------

class TestMultipleAccounts:
    def test_two_accounts_both_ok(self) -> None:
        s = _statement(
            account_ids=["ACC1", "ACC2"],
            transactions=[
                _txn(
                    source_row=1,
                    account_id="ACC1",
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="10",
                    price="150",
                    net_amount="-1500",
                ),
                _txn(
                    source_row=2,
                    account_id="ACC2",
                    action="BUY",
                    security=_SEC_MSFT,
                    quantity="5",
                    price="300",
                    net_amount="-1500",
                ),
            ],
            opening_balances=[
                _holding(source_row=3, account_id="ACC1", as_of_date="2024-01-01", security=_SEC_AAPL, quantity="0"),
                _holding(source_row=4, account_id="ACC2", as_of_date="2024-01-01", security=_SEC_MSFT, quantity="0"),
            ],
            closing_balances=[
                _holding(source_row=5, account_id="ACC1", as_of_date="2024-01-31", security=_SEC_AAPL, quantity="10"),
                _holding(source_row=6, account_id="ACC2", as_of_date="2024-01-31", security=_SEC_MSFT, quantity="5"),
            ],
            opening_cash=[
                _cash(source_row=7, account_id="ACC1", as_of_date="2024-01-01", amount="2000"),
                _cash(source_row=8, account_id="ACC2", as_of_date="2024-01-01", amount="2000"),
            ],
            closing_cash=[
                _cash(source_row=9, account_id="ACC1", as_of_date="2024-01-31", amount="500"),
                _cash(source_row=10, account_id="ACC2", as_of_date="2024-01-31", amount="500"),
            ],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK
        assert result.held_rows == []


# ---------------------------------------------------------------------------
# Multiple currencies
# ---------------------------------------------------------------------------

class TestMultipleCurrencies:
    def test_two_currencies_reconcile_independently(self) -> None:
        """Buy a EUR bond with EUR cash; also hold USD cash."""
        s = _statement(
            account_ids=["ACC1"],
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_EUR_BOND,
                    quantity="1000",
                    price="1",
                    currency="EUR",
                    net_amount="-1000",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_EUR_BOND, quantity="0"),
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_EUR_BOND, quantity="1000"),
            ],
            opening_cash=[
                _cash(source_row=4, as_of_date="2024-01-01", currency="EUR", amount="2000"),
                _cash(source_row=5, as_of_date="2024-01-01", currency="USD", amount="500"),
            ],
            closing_cash=[
                _cash(source_row=6, as_of_date="2024-01-31", currency="EUR", amount="1000"),
                _cash(source_row=7, as_of_date="2024-01-31", currency="USD", amount="500"),
            ],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Missing opening / closing balances → UNVERIFIABLE
# ---------------------------------------------------------------------------

class TestUnverifiableStatements:
    def test_no_opening_balance_is_unverifiable(self) -> None:
        """Security exists in closing but not opening → UNVERIFIABLE."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="10",
                    price="150",
                    net_amount="-1500",
                )
            ],
            opening_balances=[],  # deliberately absent
            closing_balances=[
                _holding(source_row=2, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="10")
            ],
            opening_cash=[],
            closing_cash=[_cash(source_row=3, as_of_date="2024-01-31", amount="-1500")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.UNVERIFIABLE
        # The check for AAPL must be UNVERIFIABLE
        sec_check = next(
            c for c in result.security_checks if c.key.ticker == "AAPL"
        )
        assert sec_check.status == ReconciliationStatus.UNVERIFIABLE

    def test_no_closing_balance_is_unverifiable(self) -> None:
        s = _statement(
            opening_balances=[
                _holding(source_row=1, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="10")
            ],
            closing_balances=[],  # deliberately absent
            opening_cash=[_cash(source_row=2, as_of_date="2024-01-01", amount="0")],
            closing_cash=[],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.UNVERIFIABLE

    def test_no_opening_cash_is_unverifiable(self) -> None:
        s = _statement(
            transactions=[
                _txn(source_row=1, action="FEE", net_amount="-10")
            ],
            opening_cash=[],  # absent
            closing_cash=[_cash(source_row=2, as_of_date="2024-01-31", amount="990")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.UNVERIFIABLE

    def test_no_closing_cash_is_unverifiable(self) -> None:
        s = _statement(
            transactions=[
                _txn(source_row=1, action="FEE", net_amount="-10")
            ],
            opening_cash=[_cash(source_row=2, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[],  # absent
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.UNVERIFIABLE

    def test_holdings_only_no_transactions_unverifiable(self) -> None:
        """Opening holdings present, no transactions, no closing → UNVERIFIABLE."""
        s = _statement(
            opening_balances=[
                _holding(source_row=1, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="100")
            ],
            closing_balances=[],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.UNVERIFIABLE
        # Must not fabricate transactions
        assert all(
            c.opening_qty is not None for c in result.security_checks
        )

    def test_unverifiable_rows_reported_in_held(self) -> None:
        """Transactions whose balance context is missing appear in held_rows."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="10",
                    price="150",
                    net_amount="-1500",
                )
            ],
            opening_balances=[],
            closing_balances=[
                _holding(source_row=2, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="10")
            ],
        )
        result = verify_statement(s)
        # source_row=1 should be held as UNVERIFIABLE (no opening sec balance)
        held_reasons = {h.reason for h in result.held_rows}
        assert HoldReason.UNVERIFIABLE in held_reasons


# ---------------------------------------------------------------------------
# Mismatch → held rows
# ---------------------------------------------------------------------------

class TestMismatchHoldsRows:
    def test_security_mismatch_holds_all_affected_rows(self) -> None:
        """Seeded quantity error: 10 bought but closing says 11 → mismatch."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="10",  # correct buy
                    price="150",
                    net_amount="-1500",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="0")
            ],
            closing_balances=[
                # ERROR: should be 10, stated as 11
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="11")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="2000")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="500")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.MISMATCH
        # source_row=1 must be held
        held_rows = {h.source_row for h in result.held_rows}
        assert 1 in held_rows
        held_reasons = {h.reason for h in result.held_rows if h.source_row == 1}
        assert HoldReason.SECURITY_MISMATCH in held_reasons

    def test_cash_mismatch_holds_all_affected_rows(self) -> None:
        """Cash discrepancy: opening 1000 - fee 20 ≠ stated closing 990 (should be 980)."""
        s = _statement(
            transactions=[
                _txn(source_row=1, action="FEE", net_amount="-20")
            ],
            opening_cash=[_cash(source_row=2, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=3, as_of_date="2024-01-31", amount="990")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.MISMATCH
        held_rows = {h.source_row for h in result.held_rows}
        assert 1 in held_rows
        held_reasons = {h.reason for h in result.held_rows if h.source_row == 1}
        assert HoldReason.CASH_MISMATCH in held_reasons

    def test_multiple_transactions_all_held_on_mismatch(self) -> None:
        """Two buys of AAPL; closing quantity wrong → both source_rows held."""
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="5",
                    price="150",
                    net_amount="-750",
                ),
                _txn(
                    source_row=2,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="5",
                    price="150",
                    net_amount="-750",
                    trade_date="2024-01-15",
                ),
            ],
            opening_balances=[
                _holding(source_row=3, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="0")
            ],
            closing_balances=[
                # WRONG: should be 10
                _holding(source_row=4, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="9")
            ],
            opening_cash=[_cash(source_row=5, as_of_date="2024-01-01", amount="2000")],
            closing_cash=[_cash(source_row=6, as_of_date="2024-01-31", amount="500")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.MISMATCH
        held_rows = {h.source_row for h in result.held_rows}
        assert 1 in held_rows
        assert 2 in held_rows

    def test_aggregate_cash_mismatch_holds_all_cash_rows(self) -> None:
        """Two fee rows; cash closing is wrong → both rows held."""
        s = _statement(
            transactions=[
                _txn(source_row=1, action="FEE", net_amount="-10"),
                _txn(source_row=2, action="FEE", net_amount="-10", trade_date="2024-01-20"),
            ],
            opening_cash=[_cash(source_row=3, as_of_date="2024-01-01", amount="1000")],
            # Should be 980; stated as 990 → mismatch
            closing_cash=[_cash(source_row=4, as_of_date="2024-01-31", amount="990")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.MISMATCH
        held_rows = {h.source_row for h in result.held_rows}
        assert 1 in held_rows
        assert 2 in held_rows


# ---------------------------------------------------------------------------
# Tolerance edge cases
# ---------------------------------------------------------------------------

class TestTolerance:
    def test_within_tolerance_is_ok(self) -> None:
        """0.004 rounding difference → OK."""
        s = _statement(
            opening_cash=[_cash(source_row=1, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=2, as_of_date="2024-01-31", amount="1000.004")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK

    def test_above_tolerance_is_mismatch(self) -> None:
        """0.006 difference → MISMATCH."""
        s = _statement(
            opening_cash=[_cash(source_row=1, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=2, as_of_date="2024-01-31", amount="1000.006")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.MISMATCH

    def test_custom_tolerance(self) -> None:
        """Custom tolerance of 1 → 0.5 diff is OK."""
        s = _statement(
            opening_cash=[_cash(source_row=1, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=2, as_of_date="2024-01-31", amount="1000.50")],
        )
        result = verify_statement(s, tolerance=Decimal("1"))
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# Determinism
# ---------------------------------------------------------------------------

class TestDeterminism:
    def test_same_input_same_output(self) -> None:
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    action="BUY",
                    security=_SEC_AAPL,
                    quantity="10",
                    price="150",
                    net_amount="-1500",
                )
            ],
            opening_balances=[
                _holding(source_row=2, as_of_date="2024-01-01", security=_SEC_AAPL, quantity="0")
            ],
            closing_balances=[
                _holding(source_row=3, as_of_date="2024-01-31", security=_SEC_AAPL, quantity="10")
            ],
            opening_cash=[_cash(source_row=4, as_of_date="2024-01-01", amount="2000")],
            closing_cash=[_cash(source_row=5, as_of_date="2024-01-31", amount="500")],
        )
        r1 = verify_statement(s)
        r2 = verify_statement(s)
        assert r1.overall_status == r2.overall_status
        assert len(r1.security_checks) == len(r2.security_checks)
        assert len(r1.cash_checks) == len(r2.cash_checks)
        assert r1.held_rows == r2.held_rows


# ---------------------------------------------------------------------------
# Boundary dates
# ---------------------------------------------------------------------------

class TestBoundaryDates:
    def test_first_day_of_period_accepted(self) -> None:
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    trade_date="2024-01-01",
                    action="FEE",
                    net_amount="-5",
                )
            ],
            opening_cash=[_cash(source_row=2, as_of_date="2024-01-01", amount="100")],
            closing_cash=[_cash(source_row=3, as_of_date="2024-01-31", amount="95")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK

    def test_last_day_of_period_accepted(self) -> None:
        s = _statement(
            transactions=[
                _txn(
                    source_row=1,
                    trade_date="2024-01-31",
                    action="FEE",
                    net_amount="-5",
                )
            ],
            opening_cash=[_cash(source_row=2, as_of_date="2024-01-01", amount="100")],
            closing_cash=[_cash(source_row=3, as_of_date="2024-01-31", amount="95")],
        )
        result = verify_statement(s)
        assert result.overall_status == ReconciliationStatus.OK


# ---------------------------------------------------------------------------
# VerificationResult.is_clean helper
# ---------------------------------------------------------------------------

class TestIsClean:
    def test_ok_no_held_is_clean(self) -> None:
        s = _statement()
        result = verify_statement(s)
        assert result.is_clean()

    def test_mismatch_is_not_clean(self) -> None:
        s = _statement(
            opening_cash=[_cash(source_row=1, as_of_date="2024-01-01", amount="1000")],
            closing_cash=[_cash(source_row=2, as_of_date="2024-01-31", amount="2000")],
        )
        result = verify_statement(s)
        assert not result.is_clean()
