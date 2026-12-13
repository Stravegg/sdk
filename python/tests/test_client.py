import asyncio
import json
import os
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from strave import AsyncStrave, ClientCredentials, Strave, StraveApiError

Reply = httpx.Response | Exception


class FakeApi:
    """Answers each request with the next reply and records what the client sent."""

    def __init__(self, *replies: Reply) -> None:
        self.replies = list(replies)
        self.sent: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.sent.append(request)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    def client(self, **options: Any) -> Strave:
        return Strave(http_client=httpx.Client(transport=httpx.MockTransport(self.handle)), **options)

    def async_client(self, **options: Any) -> AsyncStrave:
        return AsyncStrave(http_client=httpx.AsyncClient(transport=httpx.MockTransport(self.handle)), **options)


def ok(data: Any, **headers: str) -> httpx.Response:
    return httpx.Response(200, json={"data": data}, headers={name.replace("_", "-"): value for name, value in headers.items()})


def page(ids: list[str], cursor: str | None) -> httpx.Response:
    return httpx.Response(
        200, json={"data": [{"id": id} for id in ids], "meta": {"nextCursor": cursor, "hasMore": cursor is not None}}
    )


def failure(status: int, code: str, headers: dict[str, str] | None = None) -> httpx.Response:
    return httpx.Response(
        status, json={"error": {"code": code, "message": code, "requestId": "req_1", "details": {}}}, headers=headers
    )


#: The live test can use a local API instead of the real Sandbox.
BASE_URL = os.environ.get("STRAVE_BASE_URL")


@pytest.fixture(autouse=True)
def clean_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("API_KEY", "SANDBOX", "BASE_URL", "INSTALLATION_ID"):
        monkeypatch.delenv(f"STRAVE_{name}", raising=False)


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    waited: list[float] = []

    async def sleep(seconds: float) -> None:
        waited.append(seconds)

    monkeypatch.setattr("strave._transport.time.sleep", waited.append)
    monkeypatch.setattr("strave._transport.asyncio.sleep", sleep)
    return waited


def test_sends_the_revision_a_command_key_and_the_query() -> None:
    api = FakeApi(ok({"revision": 8}, x_ratelimit_remaining="9988", idempotency_replayed="true"), page([], None))
    strave = api.client(api_key="strave_sk_1", installation_id="inst_1")
    result = strave.playdays.activate("event/1", "playday_1", revision=7)
    assert (result.data["revision"], result.replayed, result.rate_limit.remaining) == (8, True, 9988)
    request = api.sent[0]
    assert request.url.raw_path == b"/api/v2/events/event%2F1/playdays/playday_1/activate"
    assert request.headers["authorization"] == "Bearer strave_sk_1"
    assert request.headers["if-match"] == '"7"'
    assert len(request.headers["idempotency-key"]) == 36
    assert json.loads(request.content) == {}

    strave.events.list_matches("event_1", stage_id="stage_1", limit=5)
    assert dict(api.sent[1].url.params) == {"stageId": "stage_1", "limit": "5"}
    assert api.sent[1].headers["strave-installation-id"] == "inst_1"


def test_reads_every_page() -> None:
    api = FakeApi(page(["a", "b"], "next"), page(["c"], None))
    matches = api.client(sandbox=True).events.list_matches("event_1", limit=2)
    assert [match["id"] for match in matches.all()] == ["a", "b", "c"]
    assert dict(api.sent[1].url.params) == {"limit": "2", "cursor": "next"}


def test_never_sends_a_real_credential_to_the_sandbox(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STRAVE_SANDBOX", "true")
    monkeypatch.setenv("STRAVE_API_KEY", "strave_sk_live")
    api = FakeApi(ok({}), ok({}))
    strave = api.client(auth=ClientCredentials("app_1", "secret"))
    strave.events.get("event_1")
    strave.sandbox.sample_webhook({})
    assert [request.url.path for request in api.sent] == ["/api/v2/sandbox/events/event_1", "/api/v2/sandbox/webhooks/sample"]
    assert {request.headers["authorization"] for request in api.sent} == {"Bearer strave_sandbox"}
    assert Strave(sandbox=False).base_url == "https://strave.gg/api/v2"


def test_waits_as_the_api_asks_and_repeats_the_same_command(sleeps: list[float]) -> None:
    api = FakeApi(failure(429, "rate_limited", {"retry-after": "2"}), httpx.ConnectError("network"), ok({}))
    api.client(sandbox=True).events.publish("event_1", revision=1)
    assert sleeps == [2.0, 1.0]
    assert len({request.headers["idempotency-key"] for request in api.sent}) == 1


@pytest.mark.parametrize(
    ("reply", "call"),
    [
        (failure(429, "quota_exceeded"), lambda strave: strave.events.get("event_1")),
        (failure(429, "rate_limited", {"retry-after": "3600"}), lambda strave: strave.events.get("event_1")),
        (
            httpx.ConnectError("network"),
            lambda strave: strave.matches.set_best_of("event_1", "match_1", {"bestOf": 3}, revision=1),
        ),
    ],
    ids=["empty quota", "long wait", "write that can have succeeded"],
)
def test_does_not_retry(reply: Reply, call: Callable[[Strave], object], sleeps: list[float]) -> None:
    api = FakeApi(reply)
    with pytest.raises((StraveApiError, httpx.ConnectError)):
        call(api.client(sandbox=True))
    assert sleeps == []


def test_async_calls_share_one_token_exchange() -> None:
    async def run() -> list[str | None]:
        api = FakeApi(httpx.Response(200, json={"access_token": "first", "expires_in": 900}), ok({}), ok({}))
        async with api.async_client(auth=ClientCredentials("app_1", "secret")) as strave:
            await asyncio.gather(strave.events.get("a"), strave.events.get("b"))
        return [request.headers.get("authorization") for request in api.sent]

    assert asyncio.run(run()) == [None, "Bearer first", "Bearer first"]


def frame(id: str, type: str) -> str:
    return f"id: {id}\nevent: {type}\ndata: {json.dumps({'id': id, 'type': type})}\n\n"


def test_stream_continues_from_the_last_event(sleeps: list[float]) -> None:
    def replies() -> list[httpx.Response]:
        first = f"retry: 3000\n\n: heartbeat\n\n{frame('1', 'snapshot')}{frame('2', 'reconnect')}"
        return [httpx.Response(200, text=first), httpx.Response(200, text=frame("3", "match.updated"))]

    api = FakeApi(*replies())
    assert [event["id"] for event in api.client(sandbox=True).stream_event("event_1")] == ["1", "3"]
    assert [request.headers.get("last-event-id") for request in api.sent] == [None, "2"]
    assert sleeps == [3.0]

    async def read() -> list[str]:
        async with FakeApi(*replies()).async_client(sandbox=True) as strave:
            return [event["id"] async for event in strave.stream_event("event_1")]

    assert asyncio.run(read()) == ["1", "3"]


@pytest.mark.skipif(not os.environ.get("STRAVE_LIVE_TESTS"), reason="Set STRAVE_LIVE_TESTS=1 to use the real Sandbox.")
def test_real_sandbox() -> None:
    from strave.webhooks import verify_webhook

    with Strave(sandbox=True, base_url=BASE_URL) as strave:
        ids = strave.sandbox.overview().data["ids"]
        playday = strave.playdays.get(ids["eventId"], ids["playdayId"]).data
        score = strave.playdays.update_overlay_score(
            ids["eventId"], ids["playdayId"], {"scoreA": 1, "scoreB": 0}, revision=playday["revision"]
        )
        assert score.data["updated"]
        assert next(iter(strave.stream_event(ids["eventId"])))["type"] == "snapshot"
        sample = strave.sandbox.sample_webhook({"secret": "whsec_c2FtcGxl"}).data
        delivery = verify_webhook(
            secret="whsec_c2FtcGxl",
            headers={name: str(value) for name, value in sample["headers"].items()},
            body=sample["rawBody"].encode(),
            tolerance_seconds=0,
        )
        assert delivery.event["id"] == sample["payload"]["id"]

    async def read() -> str:
        async with AsyncStrave(sandbox=True, base_url=BASE_URL) as client:
            return (await client.events.get(ids["eventId"])).data["id"]

    assert asyncio.run(read()) == ids["eventId"]
