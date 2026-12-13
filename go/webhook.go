package strave

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// The first three errors are reasons to answer a webhook request with status 401.
// ErrWebhookSecret means that your own secret is wrong.
var (
	ErrWebhookHeaders   = errors.New("strave: the request has no webhook headers")
	ErrWebhookExpired   = errors.New("strave: the webhook delivery is too old")
	ErrWebhookSignature = errors.New("strave: the webhook signature does not match the secret")
	ErrWebhookSecret    = errors.New("strave: the webhook secret is not whsec_ and Base64")
)

// DefaultWebhookTolerance is the largest age that a delivery should have.
const DefaultWebhookTolerance = 5 * time.Minute

// VerifiedWebhook is a delivery that Strave signed.
type VerifiedWebhook struct {
	// DeliveryID stays the same when Strave sends the delivery again. Use it to ignore repeats.
	DeliveryID string
	Event      WebhookEvent
}

// SignWebhook signs a body as Strave does (Standard Webhooks, v1,<base64>). Use it in tests.
func SignWebhook(secret, id, timestamp string, body []byte) (string, error) {
	key, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(secret, "whsec_"))
	if err != nil || len(key) == 0 {
		return "", ErrWebhookSecret
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(id + "." + timestamp + "."))
	mac.Write(body)
	return "v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil)), nil
}

// VerifyWebhook checks the signature and the age of a delivery. The body must
// be the raw request body. A tolerance of 0 accepts every age.
func VerifyWebhook(secret string, header http.Header, body []byte, tolerance time.Duration) (*VerifiedWebhook, error) {
	id := header.Get("Webhook-Id")
	timestamp := header.Get("Webhook-Timestamp")
	signatures := header.Get("Webhook-Signature")
	if id == "" || timestamp == "" || signatures == "" {
		return nil, ErrWebhookHeaders
	}
	if tolerance > 0 {
		seconds, err := strconv.ParseInt(timestamp, 10, 64)
		if err != nil || time.Since(time.Unix(seconds, 0)).Abs() > tolerance {
			return nil, ErrWebhookExpired
		}
	}
	expected, err := SignWebhook(secret, id, timestamp, body)
	if err != nil {
		return nil, err
	}
	// During a secret rotation, the header has one signature for each secret.
	for signature := range strings.FieldsSeq(signatures) {
		if hmac.Equal([]byte(expected), []byte(signature)) {
			delivery := &VerifiedWebhook{DeliveryID: id}
			return delivery, json.Unmarshal(body, &delivery.Event)
		}
	}
	return nil, ErrWebhookSignature
}
