"""``api.services.alerting`` — the outbound transport, and what it must not swallow.

The regression pinned here: ``send_alert`` forwarded ``dedup_window_min=None`` to
``krepis.alerts.publish`` whenever a caller named a ``dedup_key`` but no window. The
fleet bus validates that keyword whether or not it is set and answers an explicit
``None`` with ``HTTPError status=400``, so every keyed-but-windowless alert took the
exception branch, logged "alert publish failed" and reached no channel at all — the
condition the alert intake reported as ``HTTPError status=400``
(condition ``c722ee2319481bb4``).
"""

from __future__ import annotations

import sys
from types import SimpleNamespace

import pytest

from api.services import alerting


class _FakeAlerts:
    """Stand-in for ``krepis.alerts`` that records every publish call."""

    def __init__(self, *, error: Exception | None = None, any_ok: bool = True) -> None:
        self.calls: list[tuple[str, dict]] = []
        self._error = error
        self._any_ok = any_ok

    def publish(self, text: str, **kwargs: object) -> SimpleNamespace:
        self.calls.append((text, dict(kwargs)))
        if self._error is not None:
            raise self._error
        detail = SimpleNamespace(detail="ok")
        return SimpleNamespace(any_ok=self._any_ok, sns=detail, telegram=detail)


@pytest.fixture(name="fake_krepis")
def fake_krepis_fixture(monkeypatch):
    """Install a fake ``krepis`` module exposing a ``_FakeAlerts`` as ``alerts``."""

    def _install(*, error: Exception | None = None, any_ok: bool = True) -> _FakeAlerts:
        fake = _FakeAlerts(error=error, any_ok=any_ok)
        monkeypatch.setitem(sys.modules, "krepis", SimpleNamespace(alerts=fake))
        return fake

    return _install


def test_a_named_key_without_a_window_leaves_the_window_unset(fake_krepis):
    """The fix. The key is forwarded; ``dedup_window_min`` is not sent at all, so the
    fleet default applies and the bus has nothing to reject."""
    fake = fake_krepis()

    assert alerting.send_alert("hello", dedup_key="k") is True

    (text, kwargs), = fake.calls
    assert text == "hello"
    assert kwargs["dedup_key"] == "k"
    assert "dedup_window_min" not in kwargs


def test_an_explicit_window_is_forwarded_unchanged(fake_krepis):
    """A caller that does name a window still gets exactly that window — the fix must not
    invent, clamp or drop a real value."""
    fake = fake_krepis()

    alerting.send_alert("hello", dedup_key="k", dedup_window_min=60)

    _, kwargs = fake.calls[0]
    assert kwargs["dedup_window_min"] == 60
    assert kwargs["dedup_key"] == "k"


def test_an_unkeyed_alert_also_sends_no_window(fake_krepis):
    """No key, no window: nothing to dedupe and nothing to forward."""
    fake = fake_krepis()

    alerting.send_alert("hello")

    _, kwargs = fake.calls[0]
    assert kwargs["dedup_key"] is None
    assert "dedup_window_min" not in kwargs


def test_dry_run_and_severity_survive_the_keyed_path(fake_krepis):
    """metron-ops-I340: a detector's fire path is exercised with ``--dry-run``, so the
    flag (and the severity that decides whether it pushes) must still reach the bus on
    exactly the keyed calls this fix touches."""
    fake = fake_krepis()

    alerting.send_alert("hello", severity="critical", dedup_key="k", dedup_window_min=60, dry_run=True)

    _, kwargs = fake.calls[0]
    assert kwargs["dry_run"] is True
    assert kwargs["severity"] == "critical"
    assert kwargs["source"] == "metron"


def test_a_transport_failure_logs_and_returns_false(fake_krepis):
    """A genuine transport fault still never fails the job that was trying to alert."""
    fake_krepis(error=RuntimeError("network down"))

    assert alerting.send_alert("hello", dedup_key="k") is False


def test_an_undelivered_alert_returns_false(fake_krepis):
    """Every channel reporting not-ok is a False, not a silent True."""
    fake_krepis(any_ok=False)

    assert alerting.send_alert("hello") is False
