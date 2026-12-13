# strave-sdk

The official Python SDK for [Strave API v2](https://strave.gg/docs/api). It needs Python 3.11 or
later, and its only dependency is `httpx`.

```sh
pip install strave-sdk
```

```python
from strave import Strave

# The Sandbox needs no account. Without options, the client reads STRAVE_SANDBOX and STRAVE_API_KEY.
strave = Strave(sandbox=True)

event = strave.events.get("event_sbx_eml_s7").data
for match in strave.events.list_matches(event["id"]).all():
    print(match["id"], match["status"])
```

The data is plain `dict`, with `TypedDict` types in `strave.types` for your editor and type checker.

## Change data

Writes need the revision that you read. If another person changed the resource, the API answers
with `revision_mismatch`.

```python
from strave import StraveApiError

playday = strave.playdays.get(event_id, playday_id).data
try:
    strave.playdays.activate(event_id, playday_id, revision=playday["revision"])
except StraveApiError as error:
    if error.code != "revision_mismatch":
        raise
```

## Follow a live event

```python
for change in strave.stream_event(event["id"]):
    print(change["type"], change["data"])
```

## Use asyncio

```python
from strave import AsyncStrave

async with AsyncStrave(sandbox=True) as strave:
    page = await strave.events.list_matches("event_sbx_eml_s7")
    async for match in page.all():
        print(match["id"])
```

## Receive webhooks

```python
from strave.webhooks import StraveWebhookError, verify_webhook

try:
    delivery = verify_webhook(secret=secret, headers=request.headers, body=raw_body)
except StraveWebhookError:
    ...  # Answer with status 401.
```

## Sign in

```python
from strave import ClientCredentials, OidcWorkload, Strave

Strave(api_key="strave_sk_...")
Strave(access_token=read_token)
Strave(auth=ClientCredentials("app_...", "secret", scopes=["event:read"]))
Strave(auth=OidcWorkload("app_...", get_assertion))
```
