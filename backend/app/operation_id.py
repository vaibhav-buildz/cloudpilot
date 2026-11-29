"""Derive a saved run ID for a visitor's optional simulation operation key."""

import hashlib
import uuid

from fastapi import HTTPException


def operation_run_id(client_id: str, key: str) -> str:
    try:
        operation = uuid.UUID(key)
    except ValueError as exc:
        raise HTTPException(422, "Idempotency-Key must be a UUID4.") from exc
    if operation.version != 4 or str(operation) != key.lower():
        raise HTTPException(422, "Idempotency-Key must be a UUID4.")
    digest = hashlib.sha256(f"cloudpilot-operation-v1:{client_id}:{operation}".encode()).digest()
    # Preserve the run ID shape accepted by the existing Vercel allowlist.
    return str(uuid.UUID(bytes=digest[:16], version=4))
