"""PostgreSQL persistence with transaction-scoped visitor isolation."""

from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager
from typing import Any

import certifi
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from app.db.repository import RUN_SUMMARY


class PostgresRunRepository:
    def __init__(self, dsn: str) -> None:
        self._pool = AsyncConnectionPool(
            dsn,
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
                raise RuntimeError("PostgreSQL runtime role must enforce row security")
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
        except (psycopg.Error, RuntimeError, TimeoutError):
            return False
