"""In-memory sliding window rate limiters for /api endpoints."""

from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict

from fastapi import Depends, HTTPException, Request, status

from app.config import Settings, get_settings


class SlidingWindowRateLimiter:
    """Thread-safe in-memory sliding window rate limiter per client."""

    def __init__(self, window_seconds: float = 60.0, max_clients: int = 4096) -> None:
        self.window_seconds = window_seconds
        self.max_clients = max_clients
        self._history: OrderedDict[str, list[float]] = OrderedDict()
        self._lock = threading.Lock()

    def reset(self) -> None:
        """Clear all rate limit history (useful for test isolation)."""
        with self._lock:
            self._history.clear()

    def extract_client_id(self, request: Request) -> str:
        """Use authenticated request state, or the connection address in development."""
        state_client_id = getattr(request.state, "client_id", None)
        if state_client_id:
            return f"key:{state_client_id}"

        client_host = request.client.host if request.client else "127.0.0.1"
        return f"ip:{client_host}"

    def check(self, request: Request, settings: Settings = Depends(get_settings)) -> None:
        """Evaluate sliding window limit for the requesting client.

        Raises HTTP 429 with Retry-After header if limit is exceeded.
        """
        limit = settings.RATE_LIMIT_PER_MIN
        client_id = self.extract_client_id(request)
        with self._lock:
            now = time.monotonic()
            window_start = now - self.window_seconds
            while self._history:
                _, oldest_history = next(iter(self._history.items()))
                if oldest_history[-1] > window_start:
                    break
                self._history.popitem(last=False)

            previous = self._history.get(client_id)
            if previous is None and len(self._history) >= self.max_clients:
                retry_after = max(1, math.ceil(oldest_history[-1] + self.window_seconds - now))
                raise HTTPException(
                    429, "Rate limit exceeded", headers={"Retry-After": str(retry_after)}
                )
            timestamps = [ts for ts in previous or [] if ts > window_start]

            if len(timestamps) >= limit:
                oldest_in_window = timestamps[0]
                retry_after = max(1, math.ceil(oldest_in_window + self.window_seconds - now))
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Rate limit exceeded",
                    headers={"Retry-After": str(retry_after)},
                )

            timestamps.append(now)
            self._history[client_id] = timestamps
            self._history.move_to_end(client_id)


class GlobalSimulationRateLimiter:
    """Thread-safe in-memory global rate limiter across all clients for simulation endpoints."""

    def __init__(self, window_seconds: float = 60.0) -> None:
        self.window_seconds = window_seconds
        self._timestamps: list[float] = []
        self._lock = threading.Lock()

    def reset(self) -> None:
        """Clear global simulation rate limit history (useful for test isolation)."""
        with self._lock:
            self._timestamps.clear()

    def check(self, settings: Settings = Depends(get_settings)) -> None:
        """Enforce global simulation limit across all clients.

        Raises HTTP 429 with Retry-After header if limit is exceeded.
        """
        limit = settings.GLOBAL_SIM_PER_MIN
        with self._lock:
            now = time.monotonic()
            window_start = now - self.window_seconds
            self._timestamps = [ts for ts in self._timestamps if ts > window_start]
            if len(self._timestamps) >= limit:
                oldest_in_window = self._timestamps[0]
                retry_after = max(1, math.ceil(oldest_in_window + self.window_seconds - now))
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Global simulation rate limit exceeded. Please retry later.",
                    headers={"Retry-After": str(retry_after)},
                )
            self._timestamps.append(now)


# Global rate limiter instances
rate_limiter = SlidingWindowRateLimiter()
global_sim_limiter = GlobalSimulationRateLimiter()
