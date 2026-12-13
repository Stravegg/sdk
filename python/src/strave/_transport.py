"""The authenticated connection that all operations share."""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import threading
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Generic, Literal, Self, TypedDict, TypeVar, Unpack
from urllib.parse import quote

import httpx

API_BASE_URL = "https://strave.gg/api/v2"
SANDBOX_BASE_URL = f"{API_BASE_URL}/sandbox"
#: Public token that the Sandbox accepts. It is not a secret.
SANDBOX_TOKEN = "strave_sandbox"
TOKEN_URL = "https://strave.gg/api/auth/oauth2/token"

#: A longer wait than this belongs to the caller, not to a hidden retry.
_LONGEST_RETRY_SECONDS = 30.0

T = TypeVar("T")


@dataclass(frozen=True, slots=True)
class RateLimit:
    """Monthly budget of the meter that the request used."""

    resource: str | None
    limit: int | None
    remaining: int | None
    used: int | None
    #: Unix time in seconds when the month restarts.
    reset: int | None


class StraveError(Exception):
    """Base class of every error that this package raises."""


class StraveApiError(StraveError):
    """A request that the API refused. Compare ``code``, because it is stable."""

    def __init__(self, response: httpx.Response, *, code: str | None = None, message: str | None = None) -> None:
        try:
            error: dict[str, Any] = response.json()["error"]
        except (ValueError, KeyError, TypeError):
            error = {}
        self.status = response.status_code
        self.code: str = code or error.get("code", "internal_error")
        self.message: str = message or error.get("message", f"Strave answered with status {self.status}.")
        self.request_id: str | None = error.get("requestId") or response.headers.get("x-request-id")
        self.details: dict[str, Any] = error.get("details") or {}
        self.rate_limit = _rate_limit(response.headers)
        super().__init__(f"{self.message} ({self.code}, request {self.request_id})")


@dataclass(frozen=True, slots=True)
class Item(Generic[T]):
    """One resource, or the result of one command."""

    data: T
    request_id: str | None
    rate_limit: RateLimit
    #: The API answered with the stored result of an earlier command.
    replayed: bool


@dataclass(frozen=True, slots=True)
class Page(Generic[T]):
    """One page of a list. ``all()`` also reads the pages after it."""

    data: list[T]
    next_cursor: str | None
    request_id: str | None
    rate_limit: RateLimit
    _next: Callable[[str], Page[T]] = field(repr=False)

    def all(self) -> Iterator[T]:
        page = self
        while True:
            yield from page.data
            if page.next_cursor is None:
                return
            page = self._next(page.next_cursor)


@dataclass(frozen=True, slots=True)
class AsyncPage(Generic[T]):
    """One page of a list. ``all()`` also reads the pages after it."""

    data: list[T]
    next_cursor: str | None
    request_id: str | None
    rate_limit: RateLimit
    _next: Callable[[str], Awaitable[AsyncPage[T]]] = field(repr=False)

    async def all(self) -> AsyncIterator[T]:
        page = self
        while True:
            for item in page.data:
                yield item
            if page.next_cursor is None:
                return
            page = await self._next(page.next_cursor)


class StreamEvent(TypedDict):
    """One change of a live event. ``snapshot`` comes first and holds the full state."""

    id: str
    type: Literal["snapshot", "event.updated", "match.updated", "broadcast.updated", "playday.updated", "reconnect"]
    eventId: str
    occurredAt: str
    revision: int
    data: Any


@dataclass(frozen=True, slots=True)
class ClientCredentials:
    """Application ID and secret. The client gets and renews access tokens."""

    client_id: str
    client_secret: str = field(repr=False)
    scopes: Sequence[str] = ()


@dataclass(frozen=True, slots=True)
class OidcWorkload:
    """Exchanges the OIDC token of your platform, so you store no secret."""

    client_id: str
    get_assertion: Callable[[], str]
    scopes: Sequence[str] = ()


Auth = ClientCredentials | OidcWorkload
#: An access token, or a function that returns a current one.
AccessToken = str | Callable[[], str] | Callable[[], Awaitable[str]]


def _rate_limit(headers: httpx.Headers) -> RateLimit:
    def number(name: str) -> int | None:
        value = headers.get(f"x-ratelimit-{name}")
        return None if value is None else int(value)

    return RateLimit(headers.get("x-ratelimit-resource"), number("limit"), number("remaining"), number("used"), number("reset"))


class Options(TypedDict, total=False):
    """Every setting of a client. An argument wins over its environment variable."""

    #: Use the Sandbox. The client then never sends your credentials. Default: ``STRAVE_SANDBOX``.
    sandbox: bool | None
    #: API key (``strave_sk_...``). Default: ``STRAVE_API_KEY``.
    api_key: str | None
    access_token: AccessToken | None
    auth: Auth | None
    #: Installation for esports and chat routes. Default: ``STRAVE_INSTALLATION_ID``.
    installation_id: str | None
    base_url: str | None
    #: Retries after ``rate_limited``, ``503``, and network errors. Default: 2.
    max_retries: int


class _Connection:
    """The parts that the sync and the async client share. It does no I/O."""

    def __init__(
        self,
        *,
        sandbox: bool | None = None,
        api_key: str | None = None,
        access_token: AccessToken | None = None,
        auth: Auth | None = None,
        installation_id: str | None = None,
        base_url: str | None = None,
        max_retries: int = 2,
    ) -> None:
        environment = os.environ.get
        self.is_sandbox = environment("STRAVE_SANDBOX", "").lower() in ("1", "true") if sandbox is None else sandbox
        default_url = SANDBOX_BASE_URL if self.is_sandbox else API_BASE_URL
        self.base_url = (base_url or environment("STRAVE_BASE_URL") or default_url).rstrip("/")
        self._installation_id = installation_id or environment("STRAVE_INSTALLATION_ID") or None
        # The Sandbox must never see a real credential.
        self._auth = None if self.is_sandbox else auth
        self._access_token = (
            SANDBOX_TOKEN if self.is_sandbox else access_token or api_key or environment("STRAVE_API_KEY") or None
        )
        self._max_retries = max_retries
        self._token: str | None = None
        self._expires_at = 0.0

    def _token_form(self) -> dict[str, str]:
        assert self._auth
        form = {"grant_type": "client_credentials", "resource": API_BASE_URL, "client_id": self._auth.client_id}
        if self._auth.scopes:
            form["scope"] = " ".join(self._auth.scopes)
        if isinstance(self._auth, OidcWorkload):
            form["client_assertion_type"] = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
            form["client_assertion"] = self._auth.get_assertion()
        else:
            form["client_secret"] = self._auth.client_secret
        return form

    def _current_token(self) -> str | None:
        return self._token if time.monotonic() < self._expires_at else None

    def _store_token(self, response: httpx.Response) -> str:
        if not response.is_success:
            message = f"The token exchange failed with status {response.status_code}."
            raise StraveApiError(response, code="invalid_token", message=message)
        body = response.json()
        token: str = body["access_token"]
        # Renew early, so a token cannot expire while a request is on its way.
        self._token, self._expires_at = token, time.monotonic() + body.get("expires_in", 900) - 30
        return token

    def _request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, Any] | None = None,
        body: Any = None,
        revision: int | None = None,
        idempotency_key: str | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        # The Sandbox helper routes are already below the Sandbox base URL.
        path = path.removeprefix("/sandbox") if self.is_sandbox else path
        sent = {"accept": "application/json", **(headers or {})}
        if self._installation_id:
            sent["strave-installation-id"] = self._installation_id
        if revision is not None:
            sent["if-match"] = f'"{revision}"'
        if method in ("POST", "DELETE"):
            sent["idempotency-key"] = idempotency_key or str(uuid.uuid4())
        params = {name: value for name, value in (query or {}).items() if value is not None}
        return {"method": method, "url": self.base_url + path, "params": params, "headers": sent, "json": body}

    def _retry_delay(self, method: str, attempt: int, response: httpx.Response | None) -> float | None:
        """Seconds to wait before the next attempt, or ``None`` to stop."""
        # A repeated PUT, PATCH, or DELETE fails with `revision_mismatch` when the first one succeeded.
        repeatable = method in ("GET", "POST")
        if attempt >= self._max_retries:
            return None
        delay = 0.5 * 2**attempt
        if response is None:
            return delay if repeatable else None
        limited = response.status_code == 429 and StraveApiError(response).code == "rate_limited"
        if not limited and not (response.status_code == 503 and repeatable):
            return None
        try:
            delay = float(response.headers["retry-after"])
        except (KeyError, ValueError):
            pass
        return delay if delay <= _LONGEST_RETRY_SECONDS else None


def _item(response: httpx.Response) -> Item[Any]:
    headers = response.headers
    replayed = headers.get("idempotency-replayed") == "true"
    return Item(response.json()["data"], headers.get("x-request-id"), _rate_limit(headers), replayed)


def _page_fields(response: httpx.Response) -> tuple[list[Any], str | None, str | None, RateLimit]:
    body = response.json()
    cursor = body["meta"]["nextCursor"] if body["meta"]["hasMore"] else None
    return body["data"], cursor, response.headers.get("x-request-id"), _rate_limit(response.headers)


class _StreamReader:
    """Turns the lines of a Server-Sent Events body into events."""

    def __init__(self, event_id: str, last_event_id: str | None) -> None:
        self.path = f"/events/{quote(event_id, safe='')}/stream"
        self.last_event_id = last_event_id
        self.delay = 1.0
        self.reconnect = False
        self._data: list[str] = []

    def headers(self) -> dict[str, str]:
        self.reconnect = False
        self._data = []
        return {"accept": "text/event-stream", **({"last-event-id": self.last_event_id} if self.last_event_id else {})}

    def feed(self, line: str) -> StreamEvent | None:
        name, _, value = line.partition(":")
        value = value.removeprefix(" ")
        if name == "id":
            self.last_event_id = value
        elif name == "retry":
            self.delay = int(value) / 1000
        elif name == "data":
            self._data.append(value)
        elif not line and self._data:
            event: StreamEvent = json.loads("\n".join(self._data))
            self._data = []
            # Only a `reconnect` event asks for a new connection. Any other end is final.
            self.reconnect = event["type"] == "reconnect"
            return None if self.reconnect else event
        return None


_STREAM_TIMEOUT = httpx.Timeout(10.0, read=60.0)


class Transport(_Connection):
    """Sends requests with ``httpx.Client``."""

    def __init__(self, *, http_client: httpx.Client | None = None, **options: Unpack[Options]) -> None:
        super().__init__(**options)
        self._http = http_client or httpx.Client(timeout=30.0)
        self._lock = threading.Lock()
        self._bind()

    def _bind(self) -> None: ...

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def _bearer(self) -> str | None:
        if self._auth is None:
            token = self._access_token() if callable(self._access_token) else self._access_token
            if inspect.isawaitable(token):
                raise TypeError("Use AsyncStrave with an async access_token function.")
            return token
        with self._lock:
            return self._current_token() or self._store_token(self._http.post(TOKEN_URL, data=self._token_form()))

    def _send(self, method: str, path: str, *, stream: bool = False, **options: Any) -> httpx.Response:
        arguments = self._request(method, path, **options)
        for attempt in range(self._max_retries + 1):
            token = self._bearer()
            if token:
                arguments["headers"]["authorization"] = f"Bearer {token}"
            response = None
            try:
                timeout = _STREAM_TIMEOUT if stream else httpx.USE_CLIENT_DEFAULT
                response = self._http.send(self._http.build_request(**arguments, timeout=timeout), stream=stream)
                if response.is_success:
                    return response
                response.read()
                response.close()
            except httpx.TransportError:
                delay = self._retry_delay(method, attempt, None)
                if delay is None:
                    raise
            else:
                delay = self._retry_delay(method, attempt, response)
                if delay is None:
                    raise StraveApiError(response)
            time.sleep(delay)
        raise AssertionError("The last attempt returns or raises.")

    def _item(self, method: str, path: str, **options: Any) -> Item[Any]:
        return _item(self._send(method, path, **options))

    def _page(self, method: str, path: str, *, query: Mapping[str, Any] | None = None) -> Page[Any]:
        def following(cursor: str) -> Page[Any]:
            return self._page(method, path, query={**(query or {}), "cursor": cursor})

        return Page(*_page_fields(self._send(method, path, query=query)), following)

    def _plain(self, method: str, path: str, **options: Any) -> Any:
        return self._send(method, path, **options).json()

    def stream_event(self, event_id: str, *, last_event_id: str | None = None) -> Iterator[StreamEvent]:
        """Streams live changes of an event and reconnects by itself. Works in Sandbox."""
        reader = _StreamReader(event_id, last_event_id)
        while True:
            response = self._send("GET", reader.path, headers=reader.headers(), stream=True)
            try:
                for line in response.iter_lines():
                    if event := reader.feed(line):
                        yield event
            except httpx.TransportError:
                reader.reconnect = True
            finally:
                response.close()
            if not reader.reconnect:
                return
            time.sleep(reader.delay)


class AsyncTransport(_Connection):
    """Sends requests with ``httpx.AsyncClient``."""

    def __init__(self, *, http_client: httpx.AsyncClient | None = None, **options: Unpack[Options]) -> None:
        super().__init__(**options)
        self._http = http_client or httpx.AsyncClient(timeout=30.0)
        self._lock = asyncio.Lock()
        self._bind()

    def _bind(self) -> None: ...

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _bearer(self) -> str | None:
        if self._auth is None:
            token = self._access_token() if callable(self._access_token) else self._access_token
            return await token if inspect.isawaitable(token) else token
        async with self._lock:
            return self._current_token() or self._store_token(await self._http.post(TOKEN_URL, data=self._token_form()))

    async def _send(self, method: str, path: str, *, stream: bool = False, **options: Any) -> httpx.Response:
        arguments = self._request(method, path, **options)
        for attempt in range(self._max_retries + 1):
            token = await self._bearer()
            if token:
                arguments["headers"]["authorization"] = f"Bearer {token}"
            response = None
            try:
                timeout = _STREAM_TIMEOUT if stream else httpx.USE_CLIENT_DEFAULT
                response = await self._http.send(self._http.build_request(**arguments, timeout=timeout), stream=stream)
                if response.is_success:
                    return response
                await response.aread()
                await response.aclose()
            except httpx.TransportError:
                delay = self._retry_delay(method, attempt, None)
                if delay is None:
                    raise
            else:
                delay = self._retry_delay(method, attempt, response)
                if delay is None:
                    raise StraveApiError(response)
            await asyncio.sleep(delay)
        raise AssertionError("The last attempt returns or raises.")

    async def _item(self, method: str, path: str, **options: Any) -> Item[Any]:
        return _item(await self._send(method, path, **options))

    async def _page(self, method: str, path: str, *, query: Mapping[str, Any] | None = None) -> AsyncPage[Any]:
        def following(cursor: str) -> Awaitable[AsyncPage[Any]]:
            return self._page(method, path, query={**(query or {}), "cursor": cursor})

        return AsyncPage(*_page_fields(await self._send(method, path, query=query)), following)

    async def _plain(self, method: str, path: str, **options: Any) -> Any:
        return (await self._send(method, path, **options)).json()

    async def stream_event(self, event_id: str, *, last_event_id: str | None = None) -> AsyncIterator[StreamEvent]:
        """Streams live changes of an event and reconnects by itself. Works in Sandbox."""
        reader = _StreamReader(event_id, last_event_id)
        while True:
            response = await self._send("GET", reader.path, headers=reader.headers(), stream=True)
            try:
                async for line in response.aiter_lines():
                    if event := reader.feed(line):
                        yield event
            except httpx.TransportError:
                reader.reconnect = True
            finally:
                await response.aclose()
            if not reader.reconnect:
                return
            await asyncio.sleep(reader.delay)
