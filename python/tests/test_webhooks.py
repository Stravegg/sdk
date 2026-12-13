import json
from pathlib import Path
from typing import Any

import pytest

from strave.webhooks import StraveWebhookError, sign_webhook, verify_webhook

VECTOR = json.loads((Path(__file__).parents[2] / "fixtures" / "webhook.json").read_text())
BODY = VECTOR["rawBody"].encode()
HEADERS = {
    "Webhook-Id": VECTOR["id"],
    "Webhook-Timestamp": str(VECTOR["timestamp"]),
    "Webhook-Signature": f"v1,{'A' * 43}= {VECTOR['signature']}",
}
VALID: dict[str, Any] = {"secret": VECTOR["secret"], "headers": HEADERS, "body": BODY, "now": VECTOR["timestamp"] + 300}


def test_matches_the_signature_that_all_sdks_share() -> None:
    signature = sign_webhook(secret=VECTOR["secret"], id=VECTOR["id"], timestamp=VECTOR["timestamp"], body=BODY)
    assert signature == VECTOR["signature"]
    delivery = verify_webhook(**VALID)
    assert (delivery.delivery_id, delivery.event["type"]) == ("whdel_1", "match.result_accepted")


@pytest.mark.parametrize(
    ("change", "code"),
    [
        ({"body": BODY + b" "}, "invalid_signature"),
        ({"secret": "whsec_b3RoZXI="}, "invalid_signature"),
        ({"secret": "whsec_not base64"}, "invalid_secret"),
        ({"headers": {**HEADERS, "Webhook-Id": "whdel_2"}}, "invalid_signature"),
        ({"now": VECTOR["timestamp"] + 301}, "timestamp_expired"),
        ({"headers": {**HEADERS, "Webhook-Timestamp": "soon"}}, "timestamp_expired"),
        ({"headers": {}}, "missing_headers"),
    ],
)
def test_refuses(change: dict[str, Any], code: str) -> None:
    with pytest.raises(StraveWebhookError) as raised:
        verify_webhook(**{**VALID, **change})
    assert raised.value.code == code
