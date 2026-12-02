"""Tests for security headers, request ID handling, and request payload limits."""

from __future__ import annotations

import re

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from tests.conftest import TEST_VALID_KEY


def test_security_headers_present_on_response(client: TestClient):
    """Every response must include secure defaults."""
    response = client.get("/health")
    assert response.status_code == 200
    assert response.headers.get("X-Content-Type-Options") == "nosniff"
    assert response.headers.get("X-Frame-Options") == "DENY"
    assert response.headers.get("Referrer-Policy") == "strict-origin-when-cross-origin"
    assert "X-Request-ID" in response.headers


def test_request_id_propagates(client: TestClient):
    """If client supplies X-Request-ID, the response echoes it."""
    custom_id = "a" * 32
    response = client.get("/health", headers={"X-Request-ID": custom_id})
    assert response.status_code == 200
    assert response.headers.get("X-Request-ID") == custom_id


def test_unsafe_request_id_is_replaced(client: TestClient):
    response = client.get("/health", headers={"X-Request-ID": "invalid client value"})
    assert re.fullmatch(r"[a-f0-9]{32}", response.headers["X-Request-ID"])


def test_payload_size_limit_rejects_large_bodies():
    """Requests exceeding 1 MB limit return 413 Request Entity Too Large."""
    settings = Settings(
        APP_ENV="development",
        CLOUDPILOT_API_KEY=TEST_VALID_KEY,
        ALLOWED_ORIGIN="http://localhost:5173",
        MAX_REQUEST_BODY_BYTES=1024,  # Use 1 KB for test simplicity
    )
    app = create_app(settings)
    client = TestClient(app)

    # 2 KB body exceeding the 1 KB limit
    large_payload = "a" * 2048
    response = client.post(
        "/health",  # route doesn't matter; middleware intercepts before route
        content=large_payload,
        headers={"Content-Length": str(len(large_payload))},
    )
    assert response.status_code == 413
    assert "exceeds" in response.json()["detail"]


def test_payload_limit_applies_to_undeclared_length():
    settings = Settings(CLOUDPILOT_API_KEY=TEST_VALID_KEY, MAX_REQUEST_BODY_BYTES=32)
    response = TestClient(create_app(settings)).post(
        "/api/simulate",
        headers={"X-API-Key": TEST_VALID_KEY, "Content-Type": "application/json"},
        content=iter([b" " * 16, b" " * 17]),
    )
    assert response.status_code == 413
    assert response.headers["Cache-Control"] == "no-store"


def test_validation_does_not_echo_submitted_values(client: TestClient):
    probe = "synthetic information that should not be reflected"
    response = client.post(
        "/api/simulate", json={"seed": probe}, headers={"X-API-Key": TEST_VALID_KEY}
    )
    assert response.status_code == 422
    assert probe not in response.text
    assert response.json()["detail"][0]["loc"] == ["body", "seed"]


def test_csv_checks_bridge_key_before_parsing_multipart(client: TestClient):
    response = client.post(
        "/api/simulate/csv", headers={"Content-Type": "multipart/form-data"}, content=b""
    )
    assert response.status_code == 401


def test_duplicate_authentication_headers_are_rejected(client: TestClient):
    response = client.get(
        "/api/ping", headers=[("X-API-Key", TEST_VALID_KEY), ("X-API-Key", "invalid")]
    )
    assert response.status_code == 401


def test_cutover_pauses_public_mutations_and_keeps_bridge_authentication():
    operator = "migration-test-" * 3
    settings = Settings(
        CLOUDPILOT_API_KEY=TEST_VALID_KEY,
        DATABASE_WRITES_PAUSED=True,
        DATABASE_CUTOVER_KEY=operator,
    )
    client = TestClient(create_app(settings))
    api = {"X-API-Key": TEST_VALID_KEY}
    override = {"X-CloudPilot-Cutover-Key": operator}
    assert client.get("/api/runs", headers=api).status_code == 200
    assert client.post("/api/simulate", json={}, headers=api).status_code == 503
    assert client.delete("/api/runs/invalid", headers=api).status_code == 503
    assert client.post("/api/simulate", json={}, headers=override).status_code == 401
    assert client.delete("/api/runs/invalid", headers={**api, **override}).status_code == 422
