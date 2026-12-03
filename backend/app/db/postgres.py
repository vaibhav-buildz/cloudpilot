"""PostgreSQL persistence with transaction-scoped visitor isolation."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import uuid
from contextlib import asynccontextmanager
from time import monotonic
from typing import Any

import certifi
import psycopg
import psycopg_pool
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from app.db.repository import RUN_SUMMARY

logger = logging.getLogger("cloudpilot.postgres")

# libpq connection errors often have no SQLSTATE. Match known messages and log
# fixed labels only, since raw driver errors can contain connection parameters.
CONNECTION_FAILURES = (
    ("invalid_connection_string", ("invalid connection option", "invalid uri", "invalid percent")),
    ("dns", ("failed to resolve", "could not translate host name", "name resolution")),
    ("tls", ("certificate", "ssl error", "ssl is not enabled", "ssl handshake")),
    ("authentication", ("authentication failed", "channel binding", "no password supplied")),
    (
        "compute_unavailable",
        ("endpoint is disabled", "compute is starting", "compute is suspended"),
    ),
    ("connect_timeout", ("timeout expired", "timed out", "connection timeout")),
    ("network", ("connection refused", "network is unreachable", "connection reset")),
)


def _failure_details(exc: Exception) -> str:
    sqlstate = getattr(exc, "sqlstate", None)
    if not isinstance(sqlstate, str) or not re.fullmatch(r"[A-Z0-9]{5}", sqlstate):
        sqlstate = "none"
    message = str(exc).lower()
    reason = next(
        (reason for reason, patterns in CONNECTION_FAILURES if any(p in message for p in patterns)),
        "unclassified",
    )
    return f"exception={type(exc).__name__} sqlstate={sqlstate} reason={reason}"


class _DiagnosticConnection(psycopg.AsyncConnection):
    @classmethod
    async def connect(cls, conninfo="", **kwargs):
        try:
            return await super().connect(conninfo, **kwargs)
        except Exception as exc:
            # The pool logs the exception raised here on every failed attempt.
            raise psycopg.OperationalError(_failure_details(exc)) from None


class _RowSecurityInactive(RuntimeError):
    pass


class PostgresRunRepository:
    def __init__(self, dsn: str) -> None:
        self._pool = AsyncConnectionPool(
            dsn,
            connection_class=_DiagnosticConnection,
            kwargs={
                "sslmode": "verify-full",
                "sslrootcert": certifi.where(),
                "prepare_threshold": None,
                "row_factory": dict_row,
                "connect_timeout": 5,
            },
            min_size=1,
            max_size=4,
            open=False,
        )

    async def start(self) -> None:
        await self._pool.open()

    async def aclose(self) -> None:
        await self._pool.close()

    @asynccontextmanager
    async def _session(self, client_id: str = "", *, timeout: float = 5):
        async with asyncio.timeout(timeout), self._pool.connection() as conn:
            cursor = await conn.execute(
                """SELECT set_config('cloudpilot.client_id', %s, true),
                          row_security_active('public.simulation_runs') AS scoped""",
                (client_id,),
            )
            if not (await cursor.fetchone())["scoped"]:
                raise _RowSecurityInactive("PostgreSQL runtime role must enforce row security")
            yield conn

    @staticmethod
    def _record(row):
        if row is not None:
            row["id"] = str(row["id"])
            row["created_at"] = row["created_at"].isoformat()
        return row

    async def save_run(
        self,
        client_id: str,
        source: str,
        params: dict[str, Any],
        status: str,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        duration_ms: int | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        identity = uuid.UUID(run_id) if run_id else uuid.uuid4()
        async with self._session(client_id) as conn:
            cursor = await conn.execute(
                f"""INSERT INTO public.simulation_runs
                    (id, client_id, source, params, status, result, error, duration_ms)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (id) DO NOTHING RETURNING {RUN_SUMMARY}""",
                (
                    identity,
                    client_id,
                    source,
                    Jsonb(params),
                    status,
                    Jsonb(result) if result is not None else None,
                    error,
                    duration_ms,
                ),
            )
            if row := await cursor.fetchone():
                return self._record(row)
            cursor = await conn.execute(
                f"SELECT {RUN_SUMMARY} FROM public.simulation_runs WHERE client_id=%s AND id=%s",
                (client_id, identity),
            )
            if row := await cursor.fetchone():
                return self._record(row)
            raise RuntimeError("Simulation save could not be confirmed")

    async def list_runs(self, client_id: str, limit: int = 20, offset: int = 0):
        async with self._session(client_id) as conn:
            cursor = await conn.execute(
                f"""SELECT {RUN_SUMMARY} FROM public.simulation_runs WHERE client_id=%s
                    ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s""",
                (client_id, limit, offset),
            )
            return [{**self._record(row), "result": None} for row in await cursor.fetchall()]

    async def _get(self, client_id: str, run_id: str, *, summary: bool):
        columns = RUN_SUMMARY if summary else RUN_SUMMARY + ",result"
        # Full result rows contain chart traces and can take longer to transfer.
        async with self._session(client_id, timeout=5 if summary else 9) as conn:
            cursor = await conn.execute(
                f"SELECT {columns} FROM public.simulation_runs WHERE client_id=%s AND id=%s",
                (client_id, uuid.UUID(run_id)),
            )
            return self._record(await cursor.fetchone())

    async def get_run(self, client_id: str, run_id: str):
        return await self._get(client_id, run_id, summary=False)

    async def get_run_summary(self, client_id: str, run_id: str):
        return await self._get(client_id, run_id, summary=True)

    async def delete_run(self, client_id: str, run_id: str) -> bool:
        async with self._session(client_id) as conn:
            cursor = await conn.execute(
                "DELETE FROM public.simulation_runs WHERE client_id=%s AND id=%s",
                (client_id, uuid.UUID(run_id)),
            )
            return cursor.rowcount == 1

    async def prune(self, client_id: str, keep: int = 50) -> int:
        async with self._session(client_id) as conn:
            cursor = await conn.execute(
                """DELETE FROM public.simulation_runs WHERE client_id=%s AND id IN (
                    SELECT id FROM public.simulation_runs WHERE client_id=%s
                    ORDER BY created_at DESC, id DESC OFFSET %s)""",
                (client_id, client_id, keep),
            )
            return cursor.rowcount

    async def ping(self) -> bool:
        try:
            async with asyncio.timeout(2), self._session() as conn:
                await conn.execute("SELECT id FROM public.simulation_runs LIMIT 1")
                return True
        except (psycopg.Error, RuntimeError, TimeoutError) as exc:
            logger.warning(
                "PostgreSQL readiness failed: %s pool_available=%d",
                _failure_details(exc),
                self._pool.get_stats()["pool_available"],
            )
            return False

    async def verify_runtime_grants(self) -> bool:
        async with self._session(timeout=2) as conn:
            cursor = await conn.execute(
                """SELECT has_database_privilege(current_database(), 'CONNECT') AS db_connect,
                          has_schema_privilege('public', 'USAGE') AS schema_usage,
                          has_table_privilege('public.simulation_runs', 'SELECT') AS run_select,
                          has_table_privilege('public.simulation_runs', 'INSERT') AS run_insert,
                          has_table_privilege('public.simulation_runs', 'DELETE') AS run_delete"""
            )
            grants = await cursor.fetchone()
            verified_tls = conn.info.get_parameters().get("sslmode") == "verify-full"
        logger.info(
            "PostgreSQL runtime checks: tls_verify_full=%s rls_active=true connect=%s "
            "schema_usage=%s select=%s insert=%s delete=%s",
            verified_tls,
            grants["db_connect"],
            grants["schema_usage"],
            grants["run_select"],
            grants["run_insert"],
            grants["run_delete"],
        )
        return verified_tls and all(grants.values())


async def diagnose_postgres(dsn: str) -> None:
    """Run the PostgreSQL readiness query without switching the active backend."""
    logger.info(
        "PostgreSQL diagnostics: psycopg=%s libpq=%d pool=%s ca_readable=%s "
        "outer_whitespace=%s embedded_newline=%s uri_prefix=%s",
        psycopg.__version__,
        psycopg.pq.version(),
        psycopg_pool.__version__,
        os.access(certifi.where(), os.R_OK),
        dsn != dsn.strip(),
        "\n" in dsn or "\r" in dsn,
        dsn.startswith(("postgresql://", "postgres://")),
    )
    try:
        config = conninfo_to_dict(dsn)
    except (psycopg.Error, ValueError) as exc:
        logger.warning("PostgreSQL connection string parse failed: %s", _failure_details(exc))
        return
    logger.info(
        "PostgreSQL connection string parsed: has_user=%s has_password=%s pooled_host=%s",
        bool(config.get("user")),
        bool(config.get("password")),
        "-pooler." in config.get("host", ""),
    )
    repo = PostgresRunRepository(dsn)
    try:
        started = monotonic()
        await repo.start()
        await repo._pool.wait(timeout=12)
        logger.info("PostgreSQL diagnostic pool warmed in %.3f seconds", monotonic() - started)
        passed = await repo.ping() and await repo.verify_runtime_grants()
        logger.info("PostgreSQL diagnostic readiness passed=%s", passed)
    except (psycopg.Error, RuntimeError, TimeoutError) as exc:
        logger.warning("PostgreSQL diagnostic probe failed: %s", _failure_details(exc))
    finally:
        await repo.aclose()
