import socket

import pytest

from profitguard.mock import run_mock


def test_fixture_is_deterministic_and_offline(monkeypatch: pytest.MonkeyPatch) -> None:
    def deny_network(*args: object, **kwargs: object) -> None:
        pytest.fail("The mock attempted a network call")

    monkeypatch.setattr(socket, "getaddrinfo", deny_network)
    monkeypatch.setattr(socket.socket, "connect", deny_network)
    monkeypatch.setattr(socket.socket, "connect_ex", deny_network)
    first = run_mock({})
    assert first == run_mock({})
    assert first.model_dump() == {
        "source": "synthetic",
        "invoice_number": "INV-001",
        "due_date": None,
    }


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("AI_MODE", "live"),
        ("ALLOW_LIVE_AI", "true"),
        ("ALLOW_PAID_USAGE", "yes"),
        ("ALLOW_PAID_USAGE", ""),
    ],
)
def test_conflicting_modes_fail_closed(key: str, value: str) -> None:
    with pytest.raises(ValueError):
        run_mock({key: value})
