"""Saved-run receipts and deduplication preserve visitor and admission boundaries."""

import uuid
from unittest.mock import patch

from tests.conftest import TEST_VALID_KEY, mock_simulation


def visitor_headers(key: str, visitor: str | None = None) -> dict[str, str]:
    return {
        "X-API-Key": TEST_VALID_KEY,
        "X-Visitor-Id": visitor or str(uuid.uuid4()),
        "Idempotency-Key": key,
        "X-CloudPilot-Response": "receipt",
    }


def test_receipt_replay_and_recovery_never_train_again(client):
    key = str(uuid.uuid4())
    headers = visitor_headers(key)
    recovery = f"/api/runs/recovery/{key}"
    assert client.get(recovery, headers=headers).status_code == 404
    with mock_simulation({"example": "large result"}) as worker:
        initial = client.post("/api/simulate", json={"seed": 42}, headers=headers)
        assert initial.status_code == 200
        receipt = initial.json()
        run_id = receipt["run_id"]
        assert receipt == {"completion": "receipt", "saved": True, "run_id": run_id}
        assert client.get(recovery, headers=headers).json() == receipt
        assert client.post("/api/simulate", json={"seed": 99}, headers=headers).json() == receipt
        assert worker.call_count == 1
        details = client.get(f"/api/runs/{run_id}", headers=headers).json()
        assert details["result"]["parameters"]["seed"] == 42
        assert details["result"]["example"] == "large result"
        full = {k: v for k, v in headers.items() if k != "X-CloudPilot-Response"}
        assert (
            client.post("/api/simulate", json={}, headers=full).json()["example"] == "large result"
        )
        assert worker.call_count == 1

        stranger = visitor_headers(key)
        assert client.get(recovery, headers=stranger).status_code == 404
        assert client.get(f"/api/runs/{run_id}", headers=stranger).status_code == 404
        other = client.post("/api/simulate", json={}, headers=stranger).json()
        assert other["run_id"] != run_id
        assert worker.call_count == 2


def test_csv_uses_the_same_recovery_contract(client):
    key = str(uuid.uuid4())
    headers = visitor_headers(key)
    with mock_simulation({"example": "csv"}) as worker:
        response = client.post(
            "/api/simulate/csv",
            files={"file": ("example.csv", "test", "text/csv")},
            headers=headers,
        )
        assert response.status_code == 200 and response.json()["completion"] == "receipt"
        assert client.get(f"/api/runs/recovery/{key}", headers=headers).json() == response.json()
        assert worker.call_count == 1


def test_unconfirmed_persistence_keeps_inline_result(client):
    key = str(uuid.uuid4())
    headers = visitor_headers(key)
    with (
        mock_simulation({"example": "still available"}),
        patch.object(client.app.state.repo, "save_run", side_effect=RuntimeError("offline")),
    ):
        response = client.post("/api/simulate", json={}, headers=headers).json()
    assert response["saved"] is False
    assert response["example"] == "still available"
    assert "completion" not in response
    assert client.get(f"/api/runs/recovery/{key}", headers=headers).status_code == 404


def test_invalid_key_or_unavailable_dedup_lookup_does_not_start_worker(client):
    with mock_simulation({}) as worker:
        invalid = client.post("/api/simulate", json={}, headers=visitor_headers("not-a-uuid"))
        assert invalid.status_code == 422
        with patch.object(
            client.app.state.repo, "get_run_summary", side_effect=RuntimeError("offline")
        ):
            unavailable = client.post(
                "/api/simulate", json={}, headers=visitor_headers(str(uuid.uuid4()))
            )
        assert unavailable.status_code == 503
        worker.assert_not_called()


def test_legacy_submission_preserves_full_result(client):
    headers = {"X-API-Key": TEST_VALID_KEY, "X-CloudPilot-Response": "receipt"}
    with mock_simulation({"example": "legacy"}):
        result = client.post("/api/simulate", json={}, headers=headers).json()
    assert result["example"] == "legacy"
    assert result["saved"] is True and "completion" not in result
