"""Checks the signature of Strave webhook deliveries."""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import time
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal

from ._transport import StraveError
from .types import WebhookEvent


class StraveWebhookError(StraveError):
    """The request does not prove that it comes from Strave. Answer it with 401.

    ``invalid_secret`` is different: your own secret is not ``whsec_`` and Base64.
    """

    def __init__(
        self, code: Literal["missing_headers", "timestamp_expired", "invalid_signature", "invalid_secret"], message: str
    ) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True, slots=True)
class WebhookDelivery:
    #: Stays the same when Strave sends the delivery again. Use it to ignore repeats.
    delivery_id: str
    event: WebhookEvent


def sign_webhook(*, secret: str, id: str, timestamp: int | str, body: bytes) -> str:
    """Signs a body as Strave does (Standard Webhooks, ``v1,<base64>``). Use it in tests."""
    try:
        key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    except binascii.Error:
        key = b""
    if not key:
        raise StraveWebhookError("invalid_secret", "The secret is not whsec_ and Base64.")
    digest = hmac.digest(key, f"{id}.{timestamp}.".encode() + body, hashlib.sha256)
    return "v1," + base64.b64encode(digest).decode()


def verify_webhook(
    *,
    secret: str,
    headers: Mapping[str, str],
    body: bytes,
    tolerance_seconds: int = 300,
    now: float | None = None,
) -> WebhookDelivery:
    """Checks the signature and the age of a delivery, then returns its event.

    ``body`` is the raw request body. Parsed and printed JSON fails the check.
    ``tolerance_seconds=0`` accepts every age.
    """
    lowered = {name.lower(): value for name, value in headers.items()}
    delivery_id = lowered.get("webhook-id")
    timestamp = lowered.get("webhook-timestamp")
    signatures = lowered.get("webhook-signature")
    if not delivery_id or not timestamp or not signatures:
        raise StraveWebhookError("missing_headers", "The request has no webhook headers.")
    if tolerance_seconds > 0:
        age = abs((time.time() if now is None else now) - int(timestamp)) if timestamp.isdecimal() else None
        if age is None or age > tolerance_seconds:
            raise StraveWebhookError("timestamp_expired", "The delivery is too old.")
    expected = sign_webhook(secret=secret, id=delivery_id, timestamp=timestamp, body=body).encode()
    # During a secret rotation, the header has one signature for each secret.
    if not any(hmac.compare_digest(expected, signature.encode()) for signature in signatures.split()):
        raise StraveWebhookError("invalid_signature", "The signature does not match the secret.")
    return WebhookDelivery(delivery_id, json.loads(body))
