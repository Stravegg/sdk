"""Official Python SDK for Strave API v2.

Without arguments, a client reads ``STRAVE_API_KEY``, ``STRAVE_SANDBOX``,
``STRAVE_INSTALLATION_ID``, and ``STRAVE_BASE_URL`` from the environment.
"""

from . import types, webhooks
from ._operations import AsyncOperations, Operations
from ._transport import (
    AsyncPage,
    ClientCredentials,
    Item,
    OidcWorkload,
    Page,
    RateLimit,
    StraveApiError,
    StraveError,
    StreamEvent,
)


class Strave(Operations):
    """The synchronous client."""


class AsyncStrave(AsyncOperations):
    """The client for ``asyncio``, for example in a Discord bot."""


__all__ = [
    "AsyncPage",
    "AsyncStrave",
    "ClientCredentials",
    "Item",
    "OidcWorkload",
    "Page",
    "RateLimit",
    "Strave",
    "StraveApiError",
    "StraveError",
    "StreamEvent",
    "types",
    "webhooks",
]
