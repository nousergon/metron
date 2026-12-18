"""Tests for portfolio_analytics.broker_io.statement_schema."""
from __future__ import annotations

import math
from datetime import date
from decimal import Decimal

import pytest
from pydantic import ValidationError

from portfolio_analytics.broker_io.statement_schema import (
    BrokerStatement,
    StatementAction,
    StatementCashBalance,
    StatementHolding,
    StatementPeriod,
    StatementSecurity,
    StatementTransaction,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _security(ticker: str = "AAPL", currency: str = "USD") -> dict:
    return {"ticker": ticker, "currency": currency}


def _period(
    start: str = "2024-01-01", end: str = "2024-01-31"
) -> dict:
    return {"start": start, "end": end}


def _base_buy(
    *,
    source_row: int = 1,
    account_id: str = "ACC1",
    trade_date: str = "2024-01-10",
    quantity: str = "10",
    price: str = "150.00",
    net_amount: str = "-1500.00",
    currency: str = "USD",
) -> dict:
    return {
        "source_row": source_row,
        "account_id": account_id,
        "trade_date": trade_date,
        "action": "BUY",
        "security": _security(),
        "quantity": quantity,
        "price": price,
        "fees": "0",
        "currency": currency,
        "net_amount": net_amount,
    }


def _broker_statement(**overrides: object) -> dict:
    base: dict = {
        "broker": "TestBroker",
        "account_ids": ["ACC1"],
        "period": _period(),
        "transactions": [],
    }
    base.update(overrides)
    return base


# ---------------------------------------------------------------------------
# StatementSecurity
# ---------------------------------------------------------------------------

class TestStatementSecurity:
    def test_ticker_only(self) -> None:
        s = StatementSecurity(ticker="AAPL", currency="USD")
        assert s.ticker == "AAPL"
        assert s.currency == "USD"

    def test_isin_only(self) -> None:
        s = StatementSecurity(isin="US0378331005", currency="USD")
        assert s.isin == "US0378331005"

    def test_both_identifiers(self) -> None:
        s = StatementSecurity(ticker="AAPL", isin="US0378331005", currency="USD")
        assert s.ticker == "AAPL"
        assert s.isin == "US0378331005"

    def test_requires_ticker_or_isin(self) -> None:
        with pytest.raises(ValidationError, match="ticker.*isin"):
            StatementSecurity(currency="USD")

    def test_blank_currency_rejected(self) -> None:
        with pytest.raises(ValidationError):
            StatementSecurity(ticker="X", currency="   ")

    def test_currency_uppercased(self) -> None:
        s = StatementSecurity(ticker="X", currency="usd")
        assert s.currency == "USD"

    def test_frozen(self) -> None:
        s = StatementSecurity(ticker="AAPL", currency="USD")
        with pytest.raises(Exception):  # noqa: B017  (pydantic raises ValidationError)
            s.ticker = "GOOG"  # type: ignore[misc]


# ---------------------------------------------------------------------------
# StatementPeriod
# ---------------------------------------------------------------------------

class TestStatementPeriod:
    def test_valid_period(self) -> None:
        p = StatementPeriod(start=date(2024, 1, 1), end=date(2024, 1, 31))
        assert p.start < p.end

    def test_same_day_period(self) -> None:
        p = StatementPeriod(start=date(2024, 1, 15), end=date(2024, 1, 15))
        assert p.start == p.end

    def test_inverted_period_rejected(self) -> None:
        with pytest.raises(ValidationError, match="start must not be after"):
            StatementPeriod(start=date(2024, 2, 1), end=date(2024, 1, 31))


# ---------------------------------------------------------------------------
# StatementTransaction – validation
# ---------------------------------------------------------------------------

class TestStatementTransaction:
    def test_valid_buy(self) -> None:
        t = StatementTransaction(**_base_buy())
        assert t.action == StatementAction.BUY
        assert t.quantity == Decimal("10")

    def test_valid_sell(self) -> None:
        t = StatementTransaction(
            source_row=2,
            account_id="ACC1",
            trade_date=date(2024, 1, 15),
            action="SELL",
            security={"ticker": "AAPL", "currency": "USD"},
            quantity="10",
            price="160",
            fees="5",
            currency="USD",
            net_amount="1595",
        )
        assert t.action == StatementAction.SELL
        assert t.fees == Decimal("5")

    def test_valid_reinvest(self) -> None:
        t = StatementTransaction(
            source_row=3,
            account_id="ACC1",
            trade_date=date(2024, 1, 20),
            action="REINVEST",
            security={"ticker": "VTI", "currency": "USD"},
            quantity="2",
            price="200",
            currency="USD",
            net_amount="-400",
        )
        assert t.action == StatementAction.REINVEST

    def test_valid_fee_no_security(self) -> None:
        t = StatementTransaction(
            source_row=4,
            account_id="ACC1",
            trade_date=date(2024, 1, 5),
            action="FEE",
            currency="USD",
            net_amount="-10",
        )
        assert t.action == StatementAction.FEE
        assert t.security is None

    def test_valid_dividend(self) -> None:
        t = StatementTransaction(
            source_row=5,
            account_id="ACC1",
            trade_date=date(2024, 1, 15),
            action="DIVIDEND",
            currency="USD",
            net_amount="25",
        )
        assert t.net_amount == Decimal("25")

    def test_valid_transfer_in(self) -> None:
        t = StatementTransaction(
            source_row=6,
            account_id="ACC1",
            trade_date=date(2024, 1, 10),
            action="TRANSFER_IN",
            security={"ticker": "MSFT", "currency": "USD"},
            quantity="5",
            price="300",
            currency="USD",
            net_amount="0",
        )
        assert t.action == StatementAction.TRANSFER_IN

    def test_buy_requires_security(self) -> None:
        payload = _base_buy()
        del payload["security"]
        with pytest.raises(ValidationError, match="security"):
            StatementTransaction(**payload)

    def test_buy_requires_quantity(self) -> None:
        payload = _base_buy()
        del payload["quantity"]
        with pytest.raises(ValidationError, match="quantity"):
            StatementTransaction(**payload)

    def test_buy_requires_price(self) -> None:
        payload = _base_buy()
        del payload["price"]
        with pytest.raises(ValidationError, match="price"):
            StatementTransaction(**payload)

    def test_unsupported_action_rejected(self) -> None:
        payload = _base_buy()
        payload["action"] = "BOGUS"
        with pytest.raises(ValidationError):
            StatementTransaction(**payload)

    def test_negative_fees_rejected(self) -> None:
        payload = _base_buy()
        payload["fees"] = "-1"
        with pytest.raises(ValidationError, match="fees must be"):
            StatementTransaction(**payload)

    def test_negative_price_rejected(self) -> None:
        payload = _base_buy()
        payload["price"] = "-1"
        with pytest.raises(ValidationError, match="price must be"):
            StatementTransaction(**payload)

    def test_nan_quantity_rejected(self) -> None:
        payload = _base_buy()
        payload["quantity"] = float("nan")
        with pytest.raises(ValidationError):
            StatementTransaction(**payload)

    def test_inf_net_amount_rejected(self) -> None:
        payload = _base_buy()
        payload["net_amount"] = math.inf
        with pytest.raises(ValidationError):
            StatementTransaction(**payload)

    def test_settle_before_trade_rejected(self) -> None:
        payload = _base_buy()
        payload["settle_date"] = "2024-01-05"
        payload["trade_date"] = "2024-01-10"
        with pytest.raises(ValidationError, match="settle_date"):
            StatementTransaction(**payload)

    def test_blank_currency_rejected(self) -> None:
        payload = _base_buy()
        payload["currency"] = "  "
        with pytest.raises(ValidationError):
            StatementTransaction(**payload)

    def test_currency_normalised(self) -> None:
        payload = _base_buy()
        payload["currency"] = "usd"
        t = StatementTransaction(**payload)
        assert t.currency == "USD"

    def test_missing_net_amount_rejected(self) -> None:
        payload = _base_buy()
        del payload["net_amount"]
        with pytest.raises(ValidationError):
            StatementTransaction(**payload)

    def test_source_row_required(self) -> None:
        payload = _base_buy()
        del payload["source_row"]
        with pytest.raises(ValidationError):
            StatementTransaction(**payload)


# ---------------------------------------------------------------------------
# StatementHolding – validation
# ---------------------------------------------------------------------------

class TestStatementHolding:
    def test_valid_holding(self) -> None:
        h = StatementHolding(
            source_row=1,
            account_id="ACC1",
            as_of_date=date(2024, 1, 31),
            security={"ticker": "AAPL", "currency": "USD"},
            quantity=Decimal("100"),
            market_value=Decimal("15000"),
        )
        assert h.quantity == Decimal("100")

    def test_nan_quantity_rejected(self) -> None:
        with pytest.raises(ValidationError):
            StatementHolding(
                source_row=1,
                account_id="A",
                as_of_date=date(2024, 1, 31),
                security={"ticker": "X", "currency": "USD"},
                quantity=float("nan"),
            )

    def test_inf_market_value_rejected(self) -> None:
        with pytest.raises(ValidationError):
            StatementHolding(
                source_row=1,
                account_id="A",
                as_of_date=date(2024, 1, 31),
                security={"ticker": "X", "currency": "USD"},
                quantity=Decimal("10"),
                market_value=math.inf,
            )


# ---------------------------------------------------------------------------
# StatementCashBalance – validation
# ---------------------------------------------------------------------------

class TestStatementCashBalance:
    def test_valid_cash_balance(self) -> None:
        c = StatementCashBalance(
            source_row=1,
            account_id="ACC1",
            as_of_date=date(2024, 1, 31),
            currency="USD",
            amount=Decimal("5000"),
        )
        assert c.amount == Decimal("5000")

    def test_blank_currency_rejected(self) -> None:
        with pytest.raises(ValidationError):
            StatementCashBalance(
                source_row=1,
                account_id="ACC1",
                as_of_date=date(2024, 1, 31),
                currency="",
                amount=Decimal("0"),
            )

    def test_currency_uppercased(self) -> None:
        c = StatementCashBalance(
            source_row=1,
            account_id="ACC1",
            as_of_date=date(2024, 1, 31),
            currency="eur",
            amount=Decimal("100"),
        )
        assert c.currency == "EUR"

    def test_inf_amount_rejected(self) -> None:
        with pytest.raises(ValidationError):
            StatementCashBalance(
                source_row=1,
                account_id="ACC1",
                as_of_date=date(2024, 1, 31),
                currency="USD",
                amount=math.inf,
            )


# ---------------------------------------------------------------------------
# BrokerStatement – envelope validation
# ---------------------------------------------------------------------------

class TestBrokerStatement:
    def test_minimal_valid_statement(self) -> None:
        s = BrokerStatement(**_broker_statement())
        assert s.broker == "TestBroker"
        assert len(s.transactions) == 0

    def test_empty_account_ids_rejected(self) -> None:
        with pytest.raises(ValidationError, match="account_ids"):
            BrokerStatement(**_broker_statement(account_ids=[]))

    def test_transaction_in_period_accepted(self) -> None:
        txn = _base_buy(trade_date="2024-01-01")  # boundary: start
        s = BrokerStatement(
            **_broker_statement(transactions=[txn])
        )
        assert len(s.transactions) == 1

    def test_transaction_on_period_end_accepted(self) -> None:
        txn = _base_buy(trade_date="2024-01-31")  # boundary: end
        s = BrokerStatement(
            **_broker_statement(transactions=[txn])
        )
        assert len(s.transactions) == 1

    def test_transaction_before_period_rejected(self) -> None:
        txn = _base_buy(trade_date="2023-12-31")  # one day before start
        with pytest.raises(ValidationError, match="outside the statement period"):
            BrokerStatement(**_broker_statement(transactions=[txn]))

    def test_transaction_after_period_rejected(self) -> None:
        txn = _base_buy(trade_date="2024-02-01")  # one day after end
        with pytest.raises(ValidationError, match="outside the statement period"):
            BrokerStatement(**_broker_statement(transactions=[txn]))

    def test_multiple_accounts(self) -> None:
        t1 = _base_buy(source_row=1, account_id="ACC1")
        t2 = _base_buy(source_row=2, account_id="ACC2")
        s = BrokerStatement(
            **_broker_statement(account_ids=["ACC1", "ACC2"], transactions=[t1, t2])
        )
        assert {t.account_id for t in s.transactions} == {"ACC1", "ACC2"}

    def test_statement_with_balances(self) -> None:
        opening = {
            "source_row": 1,
            "account_id": "ACC1",
            "as_of_date": "2024-01-01",
            "security": _security(),
            "quantity": "100",
        }
        closing = {
            "source_row": 2,
            "account_id": "ACC1",
            "as_of_date": "2024-01-31",
            "security": _security(),
            "quantity": "90",
        }
        s = BrokerStatement(
            **_broker_statement(opening_balances=[opening], closing_balances=[closing])
        )
        assert s.opening_balances[0].quantity == Decimal("100")
        assert s.closing_balances[0].quantity == Decimal("90")
