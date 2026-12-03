from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import psycopg
import pytest

from app.db.postgres import PostgresRunRepository, _DiagnosticConnection, diagnose_postgres


@pytest.mark.anyio
async def test_pool_connection_error_keeps_cause_without_driver_text(monkeypatch):
    dsn = "postgresql://private-user:private-password@private-host/neondb"
    monkeypatch.setattr(
        psycopg.AsyncConnection,
        "connect",
        AsyncMock(side_effect=psycopg.OperationalError(f"failed to resolve host in {dsn}")),
    )

    with pytest.raises(psycopg.OperationalError) as raised:
        await _DiagnosticConnection.connect(dsn)

    assert str(raised.value) == "exception=OperationalError sqlstate=none reason=dns"
    assert raised.value.__suppress_context__


@pytest.mark.anyio
async def test_readiness_logs_query_exception_without_driver_text(monkeypatch, caplog):
    @asynccontextmanager
    async def failed_session():
        raise psycopg.errors.InsufficientPrivilege("private-user private-password")
        yield

    repo = PostgresRunRepository("postgresql://localhost/db")
    monkeypatch.setattr(repo, "_session", failed_session)

    assert not await repo.ping()
    assert "exception=InsufficientPrivilege sqlstate=42501" in caplog.text
    assert "private-user" not in caplog.text
    assert "private-password" not in caplog.text


@pytest.mark.anyio
async def test_diagnostic_parse_error_contains_no_url(caplog):
    await diagnose_postgres("postgresql://PRIVATE@host/db?bogus-secret=SECRET")

    assert "connection string parse failed" in caplog.text
    assert "reason=invalid_connection_string" in caplog.text
    assert "bogus-secret" not in caplog.text
    assert "PRIVATE" not in caplog.text
    assert "SECRET" not in caplog.text
