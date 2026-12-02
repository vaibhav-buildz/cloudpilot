"""Back up CloudPilot's Supabase table and import a verified snapshot into Neon."""

import argparse
import hashlib
import json
import os
import uuid
from pathlib import Path
from urllib.parse import urlsplit

import certifi
import httpx
import psycopg
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]


def source_pages(client):
    last = None
    while True:
        params = {"select": "*", "order": "id.asc", "limit": "25"}
        if last:
            params["id"] = f"gt.{last}"
        response = client.get("/simulation_runs", params=params)
        response.raise_for_status()
        rows = response.json()
        if not rows:
            return
        ids = [str(uuid.UUID(row["id"])) for row in rows]
        if ids != sorted(set(ids)) or (last and ids[0] <= last):
            raise RuntimeError("Source returned an invalid page order")
        last = ids[-1]
        yield response.content, len(rows)


def direct_source_pages(conn):
    last = None
    while True:
        payload, count, last = conn.execute(
            """SELECT jsonb_agg(to_jsonb(page) ORDER BY id)::text, count(*), max(id::text)
               FROM (SELECT * FROM public.simulation_runs
                     WHERE %s::uuid IS NULL OR id > %s::uuid ORDER BY id LIMIT 25) page""",
            (last, last),
        ).fetchone()
        if not count:
            return
        yield payload.encode(), count


def backup(pages, path, *, verify_twice):
    path.mkdir(mode=0o700)
    digest = hashlib.sha256()
    count = 0
    for i, (page, length) in enumerate(pages()):
        (path / f"{i:08}.json").write_bytes(page)
        digest.update(page)
        count += length
    expected = digest.hexdigest()
    if verify_twice:
        repeated = hashlib.sha256()
        for page, _ in pages():
            repeated.update(page)
        if repeated.hexdigest() != expected:
            raise RuntimeError(
                "Supabase changed during export. Keep the backup and repeat later."
            )
    (path / "manifest.json").write_text(
        json.dumps({"rows": count, "sha256": expected}), encoding="utf-8"
    )
    return count


def restore(dsn, path, count):
    host = urlsplit(dsn).hostname or ""
    if "-pooler" in host or not host.endswith(".neon.tech"):
        raise ValueError("Use a direct Neon connection for migration.")
    with psycopg.connect(
        dsn, sslmode="verify-full", sslrootcert=certifi.where(), connect_timeout=15
    ) as conn:
        conn.execute((ROOT / "backend/migrations/0001_simulation_runs.sql").read_text())
        conn.execute(
            "CREATE TEMP TABLE cloudpilot_import (LIKE public.simulation_runs INCLUDING ALL) "
            "ON COMMIT DROP"
        )
        digest = hashlib.sha256()
        for page in sorted(path.glob("[0-9]*.json")):
            payload = page.read_bytes()
            digest.update(payload)
            conn.execute(
                """INSERT INTO cloudpilot_import SELECT *
                   FROM jsonb_populate_recordset(NULL::public.simulation_runs, %s::jsonb)""",
                (payload.decode(),),
            )
        manifest = json.loads((path / "manifest.json").read_text())
        if digest.hexdigest() != manifest["sha256"]:
            raise RuntimeError("Backup checksum mismatch")
        conn.execute(
            """INSERT INTO public.simulation_runs SELECT * FROM cloudpilot_import
               ON CONFLICT (id) DO NOTHING"""
        )
        actual, discrepancies = conn.execute(
            """SELECT (SELECT count(*) FROM public.simulation_runs), count(*)
               FROM cloudpilot_import s FULL JOIN public.simulation_runs t USING (id)
               WHERE to_jsonb(s) IS DISTINCT FROM to_jsonb(t)"""
        ).fetchone()
        if actual != count or discrepancies:
            raise RuntimeError("Target differs from backup. Import rolled back.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "backup", type=Path, help="New private directory outside the repository"
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--backup-only", action="store_true")
    mode.add_argument(
        "--restore", action="store_true", help="Restore a previously verified backup"
    )
    args = parser.parse_args()
    path = args.backup.resolve()
    if path.is_relative_to(ROOT):
        parser.error("Choose a private backup directory outside the repository.")
    env = {**dotenv_values(ROOT / ".env"), **os.environ}
    try:
        if args.restore:
            count = json.loads((path / "manifest.json").read_text())["rows"]
        elif source_dsn := env.get("SUPABASE_DATABASE_URL"):
            source_url = urlsplit(source_dsn)
            if "pooler" in (source_url.hostname or "") and source_url.port != 5432:
                raise ValueError(
                    "Use a direct Supabase connection or the session pooler on 5432."
                )
            with psycopg.connect(
                source_dsn,
                sslmode="verify-full",
                sslrootcert=env.get("SUPABASE_CA_FILE") or certifi.where(),
                connect_timeout=15,
            ) as source:
                source.execute(
                    "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
                )
                count = backup(
                    lambda: direct_source_pages(source), path, verify_twice=False
                )
            print(f"Verified logical backup: {count} rows", flush=True)
        else:
            key = env["SUPABASE_SERVICE_KEY"]
            with httpx.Client(
                base_url=env["SUPABASE_URL"].rstrip("/") + "/rest/v1",
                headers={"apikey": key, "Authorization": "Bearer " + key},
                timeout=30,
            ) as source:
                count = backup(lambda: source_pages(source), path, verify_twice=True)
            print(f"Verified logical backup: {count} rows", flush=True)
        if not args.backup_only:
            restore(env["NEON_DATABASE_URL"], path, count)
            print(f"Committed and verified Neon import: {count} rows", flush=True)
    except Exception as exc:
        # Client exceptions can contain connection strings and row values.
        print(f"Migration stopped ({type(exc).__name__}).")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
