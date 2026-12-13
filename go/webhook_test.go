package strave_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	strave "github.com/Stravegg/sdk/go"
)

func TestVerifyWebhook(t *testing.T) {
	var vector struct {
		Secret, ID, RawBody, Signature string
		Timestamp                      int64
	}
	file, err := os.ReadFile("../fixtures/webhook.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(file, &vector); err != nil {
		t.Fatal(err)
	}
	if got, err := strave.SignWebhook(vector.Secret, vector.ID, strconv.FormatInt(vector.Timestamp, 10), []byte(vector.RawBody)); err != nil || got != vector.Signature {
		t.Fatalf("the SDKs do not share one signature: %s, %v", got, err)
	}

	synctest.Test(t, func(t *testing.T) {
		timestamp := strconv.FormatInt(time.Now().Unix(), 10)
		// The header has two signatures during a secret rotation.
		signature, err := strave.SignWebhook(vector.Secret, vector.ID, timestamp, []byte(vector.RawBody))
		if err != nil {
			t.Fatal(err)
		}
		signature = "v1," + strings.Repeat("A", 43) + "= " + signature
		verify := func(secret, body, timestamp string) error {
			header := http.Header{}
			header.Set("Webhook-Id", vector.ID)
			header.Set("Webhook-Timestamp", timestamp)
			header.Set("Webhook-Signature", signature)
			delivery, err := strave.VerifyWebhook(secret, header, []byte(body), strave.DefaultWebhookTolerance)
			if err == nil && (delivery.DeliveryID != vector.ID || delivery.Event.Type != strave.WebhookEventTypeMatchResultAccepted) {
				t.Errorf("unexpected delivery %+v", delivery)
			}
			return err
		}
		check := func(name string, got, want error) {
			if !errors.Is(got, want) {
				t.Errorf("%s: got %v, want %v", name, got, want)
			}
		}
		check("valid", verify(vector.Secret, vector.RawBody, timestamp), nil)
		check("changed body", verify(vector.Secret, vector.RawBody+" ", timestamp), strave.ErrWebhookSignature)
		check("another secret", verify("whsec_b3RoZXI=", vector.RawBody, timestamp), strave.ErrWebhookSignature)
		check("no Base64", verify("whsec_not base64", vector.RawBody, timestamp), strave.ErrWebhookSecret)
		check("no number", verify(vector.Secret, vector.RawBody, "soon"), strave.ErrWebhookExpired)
		check("missing headers", verify(vector.Secret, vector.RawBody, ""), strave.ErrWebhookHeaders)
		time.Sleep(strave.DefaultWebhookTolerance + time.Second)
		check("old delivery", verify(vector.Secret, vector.RawBody, timestamp), strave.ErrWebhookExpired)
	})
}
