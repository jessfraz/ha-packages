"""Bounded HTTP transport to the configured Packages service."""

import json
from dataclasses import dataclass

from aiohttp import ClientSession, ClientTimeout

from ._app_kit.origin import InvalidBackendURL as InvalidBackendURL
from ._app_kit.origin import normalize_backend_url as normalize_backend_url
from .const import MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_SECONDS


class ResponseTooLarge(ValueError):
    """The service exceeded the adapter response limit."""


@dataclass(frozen=True, slots=True)
class BackendResponse:
    """The status, payload, and public protocol headers from the service."""

    status: int
    body: bytes
    headers: dict[str, str]

    def json(self) -> object:
        """Decode an upstream JSON document."""
        return json.loads(self.body)


class PackagesClient:
    """Forward only requests constructed by the adapter."""

    def __init__(self, session: ClientSession, backend_url: str, token: str) -> None:
        self._session = session
        self._backend_url = normalize_backend_url(backend_url)
        self._token = token

    async def request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        actor: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> BackendResponse:
        """Contact a fixed backend without following redirects or leaking auth."""
        upstream_headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
        }
        if body:
            upstream_headers["Content-Type"] = "application/json"
        if headers:
            upstream_headers.update(headers)
        if actor:
            upstream_headers["X-Packages-Actor"] = actor

        async with self._session.request(
            method,
            f"{self._backend_url}{path}",
            data=body,
            headers=upstream_headers,
            allow_redirects=False,
            timeout=ClientTimeout(total=REQUEST_TIMEOUT_SECONDS),
        ) as response:
            payload = bytearray()
            async for chunk in response.content.iter_chunked(16 * 1024):
                payload.extend(chunk)
                if len(payload) > MAX_RESPONSE_BYTES:
                    raise ResponseTooLarge
            public_headers = {
                header: response.headers[header]
                for header in ("Content-Type", "ETag", "Retry-After", "Cache-Control")
                if header in response.headers
            }
            return BackendResponse(response.status, bytes(payload), public_headers)
