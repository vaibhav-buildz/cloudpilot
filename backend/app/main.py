"""FastAPI application factory and middleware configuration."""

from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from hmac import compare_digest

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.config import Settings, get_settings
from app.db.repository import get_repository
from app.logging_setup import setup_logging
from app.ratelimit import rate_limiter
from app.routes.health import router as health_router
from app.routes.limits import router as limits_router
from app.routes.runs import router as runs_router
from app.routes.simulate import router as simulate_router
from app.security import verify_api_key
from app.simulation_persistent import PersistentSimulationProcesses
from app.simulation_process import SimulationProcesses

logger = logging.getLogger("cloudpilot")
REQUEST_ID = re.compile(r"[a-f0-9]{32}")


class RequestBodyLimit:
    """Bound bodies without declared lengths before the framework parses them."""

    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] != "POST":
            await self.app(scope, receive, send)
            return

        limit = (
            5 * 1024 * 1024 if scope["path"].rstrip("/") == "/api/simulate/csv" else self.max_bytes
        )
        declared = Headers(scope=scope).get("Content-Length")
        if declared is not None and not re.fullmatch(r"[0-9]{1,20}", declared):
            response = JSONResponse({"detail": "Invalid Content-Length"}, status_code=400)
            await response(scope, receive, send)
            return
        if declared is None:
            chunks = bytearray()
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body = message.get("body", b"")
                if len(chunks) + len(body) > limit:
                    break
                chunks.extend(body)
                if not message.get("more_body", False):
                    buffered: bytes | None = bytes(chunks)
                    chunks.clear()

                    async def replay() -> Message:
                        nonlocal buffered
                        if buffered is None:
                            return await receive()
                        initial, buffered = buffered, None
                        return {"type": "http.request", "body": initial}

                    await self.app(scope, replay, send)
                    return
        elif int(declared) <= limit:
            await self.app(scope, receive, send)
            return
        response = JSONResponse(
            {"detail": "Request body exceeds allowed size limit"}, status_code=413
        )
        await response(scope, receive, send)


class SimulationResponseTelemetry:
    """Observe the final ASGI send without wrapping the body or reading disconnects."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["method"] != "POST"
            or scope["path"] not in {"/api/simulate", "/api/simulate/csv"}
        ):
            await self.app(scope, receive, send)
            return

        started = time.perf_counter()
        request_id = None
        status_code = None
        declared_bytes = None
        sent_bytes = 0

        async def send_and_measure(message: Message) -> None:
            nonlocal request_id, status_code, declared_bytes, sent_bytes
            if message["type"] == "http.response.start":
                headers = Headers(raw=message["headers"])
                request_id = headers.get("X-Request-ID")
                status_code = message["status"]
                length = headers.get("Content-Length")
                if length is not None:
                    declared_bytes = int(length)
            await send(message)
            if message["type"] == "http.response.body":
                sent_bytes += len(message.get("body", b""))
                if not message.get("more_body", False):
                    logger.info(
                        "Simulation response ASGI send complete (%d bytes, declared %s)",
                        sent_bytes,
                        declared_bytes,
                        extra={
                            "request_id": request_id,
                            "status_code": status_code,
                            "duration_ms": round((time.perf_counter() - started) * 1000, 2),
                        },
                    )

        await self.app(scope, receive, send_and_measure)


def create_app(settings: Settings | None = None) -> FastAPI:
    """Create and configure a CloudPilot FastAPI application instance."""
    app_settings = settings or get_settings()

    # Fail closed immediately if configuration is invalid
    app_settings.validate_fail_closed()

    # Initialize structured JSON logging
    setup_logging()

    # Initialize persistence repository
    repo = get_repository(app_settings)
    simulations = (
        PersistentSimulationProcesses(app_settings)
        if app_settings.SIM_WORKER_MODE == "persistent"
        else SimulationProcesses(app_settings.SIM_MAX_CONCURRENT)
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        logger.info(
            "CloudPilot control plane started",
            extra={"app_env": app_settings.APP_ENV},
        )
        diagnostic = None
        try:
            if hasattr(repo, "start"):
                await repo.start()
            simulations.start()
            if (
                app_settings.POSTGRES_DIAGNOSTICS
                and app_settings.DATABASE_BACKEND == "supabase"
                and app_settings.DATABASE_WRITES_PAUSED
                and app_settings.POSTGRES_DATABASE_URL
            ):
                from app.db.postgres import diagnose_postgres

                diagnostic = asyncio.create_task(
                    diagnose_postgres(app_settings.POSTGRES_DATABASE_URL.get_secret_value())
                )
            yield
        finally:
            if diagnostic is not None:
                diagnostic.cancel()
                with suppress(asyncio.CancelledError):
                    await diagnostic
            await simulations.aclose()
            if hasattr(repo, "aclose"):
                await repo.aclose()
            logger.info("CloudPilot control plane stopping")

    app = FastAPI(
        title="CloudPilot Backend",
        description="ML-based CPU resource allocation engine for cloud workloads",
        version="0.1.0",
        lifespan=lifespan,
        docs_url=None if app_settings.APP_ENV == "production" else "/docs",
        redoc_url=None if app_settings.APP_ENV == "production" else "/redoc",
        openapi_url=None if app_settings.APP_ENV == "production" else "/openapi.json",
    )

    # Store settings, repository, and wire dependency override for consistent app instances
    app.state.settings = app_settings
    app.state.repo = repo
    app.state.simulations = simulations
    app.dependency_overrides[get_settings] = lambda: app_settings

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [
            {"loc": error["loc"], "msg": "Invalid request value", "type": error["type"]}
            for error in exc.errors()
        ]
        return JSONResponse({"detail": errors}, status_code=422)

    # Strict CORS configuration
    app.add_middleware(
        CORSMiddleware,
        allow_origins=app_settings.allowed_origins_list,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=[
            "Content-Type",
            "X-API-Key",
            "Authorization",
            "X-Request-ID",
            "Idempotency-Key",
            "X-CloudPilot-Response",
        ],
        expose_headers=["Retry-After"],
    )
    app.add_middleware(RequestBodyLimit, max_bytes=app_settings.MAX_REQUEST_BODY_BYTES)

    @app.middleware("http")
    async def security_and_telemetry_middleware(request: Request, call_next) -> Response:
        """Enforce payload size limits, request IDs, security headers, and structured logging."""
        start_time = time.perf_counter()

        # Request ID handling
        request_id = request.headers.get("X-Request-ID", "")
        if not REQUEST_ID.fullmatch(request_id):
            request_id = uuid.uuid4().hex

        try:
            if (
                app_settings.DATABASE_WRITES_PAUSED
                and request.method in {"POST", "DELETE"}
                and request.scope["path"].startswith("/api/")
            ):
                key = app_settings.DATABASE_CUTOVER_KEY
                values = request.headers.getlist("X-CloudPilot-Cutover-Key")
                if (
                    key is None
                    or len(values) != 1
                    or not compare_digest(values[0].encode(), key.get_secret_value().encode())
                ):
                    raise HTTPException(503, "Simulation writes are temporarily paused.")
            # FastAPI parses form bodies before running route dependencies. Check
            # the bridge credential before consuming simulation bodies.
            if request.method == "POST" and request.scope["path"].rstrip("/") in {
                "/api/simulate",
                "/api/simulate/csv",
            }:
                verify_api_key(request, request.headers.get("X-API-Key"), app_settings)
            response = await call_next(request)
        except HTTPException as exc:
            response = JSONResponse(
                {"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers
            )
        except Exception as exc:
            logger.error(
                "Unhandled request error (%s)",
                type(exc).__name__,
                extra={
                    "request_id": request_id,
                    "method": request.method,
                },
            )
            response = JSONResponse(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                content={"detail": "Internal server error"},
                headers={"X-Request-ID": request_id},
            )

        duration_ms = round((time.perf_counter() - start_time) * 1000, 2)

        # Apply standard security headers
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["X-Request-ID"] = request_id
        response.headers["Cache-Control"] = "no-store"

        # Log request completion with structured telemetry (secrets are strictly excluded)
        route = getattr(request.scope.get("route"), "path", "<unmatched>")
        logger.info(
            "Request completed",
            extra={
                "request_id": request_id,
                "method": request.method,
                "path": route,
                "status_code": response.status_code,
                "duration_ms": duration_ms,
            },
        )

        return response

    app.add_middleware(SimulationResponseTelemetry)

    # Public routes
    app.include_router(health_router)

    # Protected /api router with API key authentication and sliding window rate limiting
    api_router = APIRouter(
        prefix="/api",
        tags=["API"],
        dependencies=[
            Depends(verify_api_key),
            Depends(rate_limiter.check),
        ],
    )

    @api_router.get("/ping")
    def ping() -> dict[str, bool]:
        """Protected placeholder endpoint to verify authentication and rate limiting."""
        return {"pong": True}

    api_router.include_router(simulate_router)
    api_router.include_router(runs_router)
    api_router.include_router(limits_router)

    app.include_router(api_router)

    return app
