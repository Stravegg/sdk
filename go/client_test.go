package strave_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	strave "github.com/Stravegg/sdk/go"
)

type sent struct {
	*http.Request
	body string
}

// fakeAPI answers each request with the next reply and records what the client sent.
type fakeAPI struct {
	replies []any
	sent    []sent
}

func (f *fakeAPI) RoundTrip(request *http.Request) (*http.Response, error) {
	var body []byte
	if request.Body != nil {
		body, _ = io.ReadAll(request.Body)
	}
	f.sent = append(f.sent, sent{request, string(body)})
	next := f.replies[0]
	f.replies = f.replies[1:]
	if err, failed := next.(error); failed {
		return nil, err
	}
	return next.(*http.Response), nil
}

func newClient(t *testing.T, options []strave.Option, replies ...any) (*strave.Client, *fakeAPI) {
	t.Helper()
	for _, name := range []string{"API_KEY", "SANDBOX", "BASE_URL", "INSTALLATION_ID"} {
		t.Setenv("STRAVE_"+name, "")
	}
	api := &fakeAPI{replies: replies}
	return strave.New(append(options, strave.WithHTTPClient(&http.Client{Transport: api}))...), api
}

func reply(status int, body string, header ...string) *http.Response {
	response := &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}
	for pair := range slices.Chunk(header, 2) {
		response.Header.Set(pair[0], pair[1])
	}
	return response
}

func failure(status int, code string, header ...string) *http.Response {
	return reply(status, fmt.Sprintf(`{"error":{"code":%q,"message":"refused","requestId":"req_1","details":{}}}`, code), header...)
}

var sandbox = []strave.Option{strave.WithSandbox(true)}

func TestSendsTheRevisionACommandKeyAndTheQuery(t *testing.T) {
	client, api := newClient(t, []strave.Option{strave.WithAPIKey("strave_sk_1"), strave.WithInstallation("inst_1")},
		reply(200, `{"data":{"revision":8}}`, "X-Ratelimit-Remaining", "9988", "Idempotency-Replayed", "true"),
		reply(200, `{"data":[],"meta":{"nextCursor":null,"hasMore":false}}`),
	)
	result, err := client.Playdays.Activate(t.Context(), "event/1", "playday_1", 7)
	if err != nil || result.Data.Revision != 8 || !result.Replayed || *result.RateLimit.Remaining != 9988 || result.RateLimit.Limit != nil {
		t.Fatalf("unexpected result %+v, %v", result, err)
	}
	first := api.sent[0]
	if path := first.URL.EscapedPath(); path != "/api/v2/events/event%2F1/playdays/playday_1/activate" {
		t.Errorf("path %s", path)
	}
	for name, want := range map[string]string{"Authorization": "Bearer strave_sk_1", "If-Match": `"7"`, "Strave-Installation-Id": "inst_1"} {
		if got := first.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if first.Header.Get("Idempotency-Key") == "" || first.body != "{}" {
		t.Errorf("command without key or body: %q", first.body)
	}
	if _, err := client.Events.ListMatches(t.Context(), "event_1", strave.ListEventMatchesOptions{StageID: "stage_1", ListOptions: strave.ListOptions{Limit: 5}}); err != nil {
		t.Fatal(err)
	}
	if query := api.sent[1].URL.RawQuery; query != "limit=5&stageId=stage_1" {
		t.Errorf("query %s", query)
	}
}

func TestReadsEveryPage(t *testing.T) {
	client, api := newClient(t, sandbox,
		reply(200, `{"data":[{"id":"a"},{"id":"b"}],"meta":{"nextCursor":"next","hasMore":true}}`),
		reply(200, `{"data":[{"id":"c"}],"meta":{"nextCursor":null,"hasMore":false}}`),
	)
	page, err := client.Events.ListMatches(t.Context(), "event_1", strave.ListEventMatchesOptions{Status: "completed"})
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for match, err := range page.All(t.Context()) {
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, match.ID)
	}
	if !slices.Equal(ids, []string{"a", "b", "c"}) || api.sent[1].URL.RawQuery != "cursor=next&status=completed" {
		t.Errorf("ids %v, query %s", ids, api.sent[1].URL.RawQuery)
	}
}

func TestNeverSendsARealCredentialToTheSandbox(t *testing.T) {
	t.Setenv("STRAVE_SANDBOX", "true")
	t.Setenv("STRAVE_API_KEY", "strave_sk_live")
	api := &fakeAPI{replies: []any{reply(200, `{"data":{}}`), reply(200, `{"data":{}}`)}}
	client := strave.New(strave.WithClientCredentials("app_1", "secret"), strave.WithHTTPClient(&http.Client{Transport: api}))
	if _, err := client.Events.Get(t.Context(), "event_1"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Sandbox.SampleWebhook(t.Context(), strave.CreateSandboxWebhookSample{}); err != nil {
		t.Fatal(err)
	}
	for index, path := range []string{"/api/v2/sandbox/events/event_1", "/api/v2/sandbox/webhooks/sample"} {
		if request := api.sent[index]; request.URL.Path != path || request.Header.Get("Authorization") != "Bearer strave_sandbox" {
			t.Errorf("%s with %s", request.URL.Path, request.Header.Get("Authorization"))
		}
	}
	if strave.New(strave.WithSandbox(false)).IsSandbox() {
		t.Error("the option must win over the environment")
	}
}

func TestWaitsAsTheAPIAsksAndRepeatsTheSameCommand(t *testing.T) {
	client, api := newClient(t, sandbox, failure(429, "rate_limited", "Retry-After", "2"), errors.New("network"), reply(200, `{"data":{}}`))
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		if _, err := client.Events.Publish(t.Context(), "event_1", 1); err != nil {
			t.Fatal(err)
		}
		if waited := time.Since(start); waited != 3*time.Second {
			t.Errorf("waited %s", waited)
		}
	})
	if key := api.sent[0].Header.Get("Idempotency-Key"); len(api.sent) != 3 || key != api.sent[2].Header.Get("Idempotency-Key") {
		t.Errorf("%d requests with different keys", len(api.sent))
	}
}

func TestDoesNotRetry(t *testing.T) {
	read := func(client *strave.Client) error {
		_, err := client.Events.Get(context.Background(), "event_1")
		return err
	}
	for name, test := range map[string]struct {
		reply any
		call  func(*strave.Client) error
	}{
		"an empty quota":    {failure(429, "quota_exceeded"), read},
		"after a long wait": {failure(429, "rate_limited", "Retry-After", "3600"), read},
		"a write that can have succeeded": {errors.New("network"), func(client *strave.Client) error {
			_, err := client.Matches.SetBestOf(context.Background(), "event_1", "match_1", strave.MatchBestOf{BestOf: 3}, 1)
			return err
		}},
	} {
		t.Run(name, func(t *testing.T) {
			client, api := newClient(t, sandbox, test.reply)
			if err := test.call(client); err == nil || len(api.sent) != 1 {
				t.Errorf("%d requests, error %v", len(api.sent), err)
			}
		})
	}
}

func TestRenewsTheTokenBeforeItExpires(t *testing.T) {
	ok := func() any { return reply(200, `{"data":{}}`) }
	client, api := newClient(t, []strave.Option{strave.WithClientCredentials("app_1", "secret", "event:read")},
		reply(200, `{"access_token":"first","expires_in":900}`), ok(), ok(), reply(200, `{"access_token":"second"}`), ok())
	synctest.Test(t, func(t *testing.T) {
		for _, pause := range []time.Duration{0, 860 * time.Second, 20 * time.Second} {
			time.Sleep(pause)
			if _, err := client.Events.Get(t.Context(), "event_1"); err != nil {
				t.Fatal(err)
			}
		}
	})
	var tokens []string
	for _, request := range api.sent {
		tokens = append(tokens, request.Header.Get("Authorization"))
	}
	if !slices.Equal(tokens, []string{"", "Bearer first", "Bearer first", "", "Bearer second"}) {
		t.Errorf("tokens %q", tokens)
	}
	if !strings.Contains(api.sent[0].body, "scope=event%3Aread") {
		t.Errorf("token request %s", api.sent[0].body)
	}
}

func TestStreamContinuesFromTheLastEvent(t *testing.T) {
	frame := func(id, kind string) string {
		return fmt.Sprintf("id: %s\r\nevent: %s\r\ndata: {\"id\":%q,\"type\":%q}\r\n\r\n", id, kind, id, kind)
	}
	client, api := newClient(t, sandbox,
		reply(200, "retry: 3000\n\n: heartbeat\n\n"+frame("1", "snapshot")+frame("2", "reconnect")),
		reply(200, frame("3", "match.updated")),
	)
	var ids []string
	synctest.Test(t, func(t *testing.T) {
		for event, err := range client.Events.Stream(t.Context(), "event_1", "") {
			if err != nil {
				t.Fatal(err)
			}
			ids = append(ids, event.ID)
		}
	})
	if !slices.Equal(ids, []string{"1", "3"}) || api.sent[1].Header.Get("Last-Event-Id") != "2" {
		t.Errorf("ids %v, continued from %q", ids, api.sent[1].Header.Get("Last-Event-Id"))
	}
}

func TestNullableFieldsTellAbsentFromNull(t *testing.T) {
	for want, input := range map[string]strave.UpdateApplication{
		`{}`:                     {},
		`{"description":null}`:   {Description: strave.Null[string]()},
		`{"description":"Text"}`: {Description: strave.Set("Text")},
	} {
		if got, err := json.Marshal(input); err != nil || string(got) != want {
			t.Errorf("got %s, %v, want %s", got, err, want)
		}
	}
}

func TestRealSandbox(t *testing.T) {
	if os.Getenv("STRAVE_LIVE_TESTS") == "" {
		t.Skip("Set STRAVE_LIVE_TESTS=1 to use the real Sandbox.")
	}
	client := strave.New(strave.WithSandbox(true))
	overview, err := client.Sandbox.Overview(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	ids := overview.Data.IDs
	playday, err := client.Playdays.Get(t.Context(), ids.EventID, ids.PlaydayID)
	if err != nil {
		t.Fatal(err)
	}
	score, err := client.Playdays.UpdateOverlayScore(t.Context(), ids.EventID, ids.PlaydayID, strave.PlaydayOverlayScore{ScoreA: 1}, playday.Data.Revision)
	if err != nil || !score.Data.Updated {
		t.Fatalf("score %+v, %v", score, err)
	}
	for event, err := range client.Events.Stream(t.Context(), ids.EventID, "") {
		if err != nil || event.Type != "snapshot" {
			t.Fatalf("event %s, %v", event.Type, err)
		}
		break
	}
	sample, err := client.Sandbox.SampleWebhook(t.Context(), strave.CreateSandboxWebhookSample{Secret: strave.Ptr("whsec_c2FtcGxl")})
	if err != nil {
		t.Fatal(err)
	}
	header := http.Header{}
	header.Set("Webhook-Id", sample.Data.Headers.WebhookID)
	header.Set("Webhook-Timestamp", sample.Data.Headers.WebhookTimestamp)
	header.Set("Webhook-Signature", sample.Data.Headers.WebhookSignature)
	if _, err := strave.VerifyWebhook("whsec_c2FtcGxl", header, []byte(sample.Data.RawBody), 0); err != nil {
		t.Fatal(err)
	}
}
