// Package strave is the official Go SDK for Strave API v2.
//
// Without options, a client reads STRAVE_API_KEY, STRAVE_SANDBOX,
// STRAVE_INSTALLATION_ID, and STRAVE_BASE_URL from the environment.
package strave

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// APIBaseURL is the production base URL of Strave API v2.
	APIBaseURL = "https://strave.gg/api/v2"
	// SandboxBaseURL has free, fixed test data and needs no account.
	SandboxBaseURL = APIBaseURL + "/sandbox"
	// SandboxToken is the public token that the Sandbox accepts. It is not a secret.
	SandboxToken = "strave_sandbox"
	tokenURL     = "https://strave.gg/api/auth/oauth2/token"

	// A longer wait than this belongs to the caller, not to a hidden retry.
	longestRetry = 30 * time.Second
)

// TokenSource returns a current access token.
type TokenSource func(ctx context.Context) (string, error)

// Client calls Strave API v2. It is safe for concurrent use.
type Client struct {
	services
	http           *http.Client
	baseURL        string
	sandbox        *bool
	apiKey         string
	token          TokenSource
	installationID string
	maxRetries     int
}

// Option changes a setting of a new Client. It wins over the environment.
type Option func(*Client)

// WithSandbox turns the Sandbox on or off. In the Sandbox, the client sends
// only the public Sandbox token, never your credentials.
func WithSandbox(enabled bool) Option { return func(c *Client) { c.sandbox = &enabled } }

// WithAPIKey uses a key that starts with strave_sk_.
func WithAPIKey(key string) Option { return func(c *Client) { c.apiKey = key } }

// WithTokenSource gets an access token for each request.
func WithTokenSource(source TokenSource) Option { return func(c *Client) { c.token = source } }

// WithClientCredentials gets and renews access tokens with an application secret.
func WithClientCredentials(clientID, clientSecret string, scopes ...string) Option {
	return func(c *Client) {
		c.token = c.exchange(clientID, scopes, func(_ context.Context, form url.Values) error {
			form.Set("client_secret", clientSecret)
			return nil
		})
	}
}

// WithOIDCWorkload exchanges the OIDC token of your platform, so you store no secret.
func WithOIDCWorkload(clientID string, assertion TokenSource, scopes ...string) Option {
	return func(c *Client) {
		c.token = c.exchange(clientID, scopes, func(ctx context.Context, form url.Values) error {
			token, err := assertion(ctx)
			form.Set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer")
			form.Set("client_assertion", token)
			return err
		})
	}
}

// WithInstallation sets the installation for esports and chat routes.
func WithInstallation(id string) Option { return func(c *Client) { c.installationID = id } }

// WithBaseURL replaces the production or Sandbox URL, for example for a mock server.
func WithBaseURL(base string) Option { return func(c *Client) { c.baseURL = base } }

// WithHTTPClient replaces http.DefaultClient. A client timeout also ends live streams.
func WithHTTPClient(client *http.Client) Option { return func(c *Client) { c.http = client } }

// WithMaxRetries sets the retries after rate_limited, 503, and network errors. The default is 2.
func WithMaxRetries(retries int) Option { return func(c *Client) { c.maxRetries = retries } }

// New creates a client.
func New(options ...Option) *Client {
	client := &Client{
		http:           http.DefaultClient,
		baseURL:        os.Getenv("STRAVE_BASE_URL"),
		apiKey:         os.Getenv("STRAVE_API_KEY"),
		installationID: os.Getenv("STRAVE_INSTALLATION_ID"),
		maxRetries:     2,
	}
	for _, option := range options {
		option(client)
	}
	if client.sandbox == nil {
		enabled, _ := strconv.ParseBool(os.Getenv("STRAVE_SANDBOX"))
		client.sandbox = &enabled
	}
	if client.baseURL == "" {
		client.baseURL = APIBaseURL
		if client.IsSandbox() {
			client.baseURL = SandboxBaseURL
		}
	}
	client.baseURL = strings.TrimSuffix(client.baseURL, "/")
	client.services = newServices(client)
	return client
}

// IsSandbox reports whether this client uses the Sandbox.
func (c *Client) IsSandbox() bool { return *c.sandbox }

// Ptr returns a pointer to a value, for optional fields.
func Ptr[T any](value T) *T { return &value }

// Nullable is an optional field that can also be cleared. The zero value is
// not sent. Use Set for a value and Null to clear the field.
type Nullable[T any] struct {
	value *T
	sent  bool
}

// Set sends a value.
func Set[T any](value T) Nullable[T] { return Nullable[T]{&value, true} }

// Null sends null, which clears the field.
func Null[T any]() Nullable[T] { return Nullable[T]{nil, true} }

// Value returns nil when the field is null or absent.
func (n Nullable[T]) Value() *T { return n.value }

func (n Nullable[T]) MarshalJSON() ([]byte, error) { return json.Marshal(n.value) }

func (n *Nullable[T]) UnmarshalJSON(data []byte) error {
	n.sent = true
	return json.Unmarshal(data, &n.value)
}

// RateLimit is the monthly budget of the meter that a request used. A nil
// field means that the API sent no value.
type RateLimit struct {
	Resource               string
	Limit, Remaining, Used *int
	// Reset is the time when the month restarts.
	Reset time.Time
}

func rateLimit(header http.Header) RateLimit {
	number := func(name string) *int {
		value, err := strconv.Atoi(header.Get("X-Ratelimit-" + name))
		if err != nil {
			return nil
		}
		return &value
	}
	limit := RateLimit{Resource: header.Get("X-Ratelimit-Resource"), Limit: number("Limit"), Remaining: number("Remaining"), Used: number("Used")}
	if reset := number("Reset"); reset != nil {
		limit.Reset = time.Unix(int64(*reset), 0)
	}
	return limit
}

// APIError is a request that the API refused. Compare Code, because it is stable.
type APIError struct {
	Status    int            `json:"-"`
	Code      APIErrorCode   `json:"code"`
	Message   string         `json:"message"`
	RequestID string         `json:"requestId"`
	Details   map[string]any `json:"details"`
	RateLimit RateLimit      `json:"-"`
}

func (e *APIError) Error() string {
	return fmt.Sprintf("strave: %s (%s, status %d, request %s)", e.Message, e.Code, e.Status, e.RequestID)
}

func apiError(response *http.Response) *APIError {
	defer response.Body.Close()
	var body struct{ Error APIError }
	// A proxy can answer with a body that is not JSON. The status then says enough.
	_ = json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&body)
	failure := &body.Error
	failure.Status = response.StatusCode
	failure.RateLimit = rateLimit(response.Header)
	if failure.Code == "" {
		failure.Code = APIErrorCodeInternalError
		failure.Message = http.StatusText(response.StatusCode)
		failure.RequestID = response.Header.Get("X-Request-Id")
	}
	return failure
}

// exchange returns a source that renews its token shortly before it expires.
func (c *Client) exchange(clientID string, scopes []string, credential func(context.Context, url.Values) error) TokenSource {
	var mutex sync.Mutex
	var token string
	var expires time.Time
	return func(ctx context.Context) (string, error) {
		mutex.Lock()
		defer mutex.Unlock()
		if time.Now().Before(expires) {
			return token, nil
		}
		form := url.Values{"grant_type": {"client_credentials"}, "client_id": {clientID}, "resource": {APIBaseURL}}
		if len(scopes) > 0 {
			form.Set("scope", strings.Join(scopes, " "))
		}
		if err := credential(ctx, form); err != nil {
			return "", err
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
		if err != nil {
			return "", err
		}
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		response, err := c.http.Do(request)
		if err != nil {
			return "", err
		}
		if response.StatusCode != http.StatusOK {
			failure := apiError(response)
			failure.Code, failure.Message = APIErrorCodeInvalidToken, "the token exchange failed"
			return "", failure
		}
		defer response.Body.Close()
		body := struct {
			AccessToken string `json:"access_token"`
			ExpiresIn   int    `json:"expires_in"`
		}{ExpiresIn: 900}
		if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
			return "", err
		}
		token = body.AccessToken
		expires = time.Now().Add(time.Duration(body.ExpiresIn-30) * time.Second)
		return token, nil
	}
}

func (c *Client) bearer(ctx context.Context) (string, error) {
	if c.IsSandbox() {
		return SandboxToken, nil
	}
	if c.token != nil {
		return c.token(ctx)
	}
	return c.apiKey, nil
}

// CommandOption changes one command.
type CommandOption func(*request)

// WithIdempotencyKey replaces the random key of a command. Store the key to
// repeat the command safely after a restart.
func WithIdempotencyKey(key string) CommandOption { return func(r *request) { r.key = key } }

type query map[string]any

type request struct {
	method, path, key string
	query             query
	body              any
	revision          int
	header            http.Header
	options           []CommandOption
}

func segment[T string | int](value T) string { return url.PathEscape(fmt.Sprint(value)) }

func (c *Client) send(ctx context.Context, r request) (*http.Response, error) {
	for _, option := range r.options {
		option(&r)
	}
	path := r.path
	if c.IsSandbox() {
		// The Sandbox helper routes are already below the Sandbox base URL.
		path = strings.TrimPrefix(path, "/sandbox")
	}
	values := url.Values{}
	for name, value := range r.query {
		if !reflect.ValueOf(value).IsZero() {
			values.Set(name, fmt.Sprint(value))
		}
	}
	target := c.baseURL + path
	if len(values) > 0 {
		target += "?" + values.Encode()
	}
	var body []byte
	if r.body != nil {
		var err error
		if body, err = json.Marshal(r.body); err != nil {
			return nil, err
		}
	}
	if r.key == "" {
		r.key = rand.Text()
	}
	// A repeated PUT, PATCH, or DELETE fails with revision_mismatch when the first one succeeded.
	repeatable := r.method == http.MethodGet || r.method == http.MethodPost

	for attempt := 0; ; attempt++ {
		sent, err := http.NewRequestWithContext(ctx, r.method, target, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		sent.Header.Set("Accept", "application/json")
		for name, value := range r.header {
			sent.Header[name] = value
		}
		if body != nil {
			sent.Header.Set("Content-Type", "application/json")
		}
		if c.installationID != "" {
			sent.Header.Set("Strave-Installation-Id", c.installationID)
		}
		if r.revision != 0 {
			sent.Header.Set("If-Match", fmt.Sprintf(`"%d"`, r.revision))
		}
		if r.method == http.MethodPost || r.method == http.MethodDelete {
			sent.Header.Set("Idempotency-Key", r.key)
		}
		token, err := c.bearer(ctx)
		if err != nil {
			return nil, err
		}
		if token != "" {
			sent.Header.Set("Authorization", "Bearer "+token)
		}

		delay := 500 * time.Millisecond << attempt
		transient := repeatable
		response, err := c.http.Do(sent)
		if err == nil {
			if response.StatusCode < 300 {
				return response, nil
			}
			failure := apiError(response)
			err = failure
			transient = failure.Code == APIErrorCodeRateLimited || (failure.Status == http.StatusServiceUnavailable && repeatable)
			if seconds, parseErr := strconv.Atoi(response.Header.Get("Retry-After")); parseErr == nil {
				delay = time.Duration(seconds) * time.Second
			}
		}
		if attempt >= c.maxRetries || !transient || delay > longestRetry || ctx.Err() != nil {
			return nil, err
		}
		if err := wait(ctx, delay); err != nil {
			return nil, err
		}
	}
}

func wait(ctx context.Context, delay time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(delay):
		return nil
	}
}

// Item is one resource, or the result of one command.
type Item[T any] struct {
	Data      T
	RequestID string
	RateLimit RateLimit
	// Replayed means that the API answered with the stored result of an earlier command.
	Replayed bool
}

// Page is one page of a list.
type Page[T any] struct {
	Data []T
	// NextCursor is empty on the last page.
	NextCursor string
	RequestID  string
	RateLimit  RateLimit
	client     *Client
	request    request
}

// ListOptions selects one page of a list. The zero value reads the first page.
type ListOptions struct {
	Cursor string
	Limit  int
}

func plain[T any](ctx context.Context, c *Client, r request) (*T, error) {
	response, err := c.send(ctx, r)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	var value T
	return &value, json.NewDecoder(response.Body).Decode(&value)
}

func item[T any](ctx context.Context, c *Client, r request) (*Item[T], error) {
	response, err := c.send(ctx, r)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	result := Item[T]{
		RequestID: response.Header.Get("X-Request-Id"),
		RateLimit: rateLimit(response.Header),
		Replayed:  response.Header.Get("Idempotency-Replayed") == "true",
	}
	return &result, json.NewDecoder(response.Body).Decode(&struct{ Data *T }{&result.Data})
}

func page[T any](ctx context.Context, c *Client, r request) (*Page[T], error) {
	response, err := c.send(ctx, r)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	var body struct {
		Data []T
		Meta struct {
			NextCursor string
			HasMore    bool
		}
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		return nil, err
	}
	result := Page[T]{Data: body.Data, RequestID: response.Header.Get("X-Request-Id"), RateLimit: rateLimit(response.Header), client: c, request: r}
	if body.Meta.HasMore {
		result.NextCursor = body.Meta.NextCursor
	}
	return &result, nil
}

// All reads the items of this page and of every page after it.
func (p *Page[T]) All(ctx context.Context) iter.Seq2[T, error] {
	return func(yield func(T, error) bool) {
		for current := p; ; {
			for _, value := range current.Data {
				if !yield(value, nil) {
					return
				}
			}
			if current.NextCursor == "" {
				return
			}
			next := current.request
			next.query = query{}
			for name, value := range current.request.query {
				next.query[name] = value
			}
			next.query["cursor"] = current.NextCursor
			following, err := page[T](ctx, current.client, next)
			if err != nil {
				var zero T
				yield(zero, err)
				return
			}
			current = following
		}
	}
}

// IsCode reports whether err is an APIError with this code.
func IsCode(err error, code APIErrorCode) bool {
	var failure *APIError
	return errors.As(err, &failure) && failure.Code == code
}
