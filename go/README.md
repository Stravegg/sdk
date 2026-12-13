# Strave SDK for Go

The official Go SDK for [Strave API v2](https://strave.gg/docs/api). It uses only the standard library.

```sh
go get github.com/Stravegg/sdk/go
```

```go
import strave "github.com/Stravegg/sdk/go"

// The Sandbox needs no account. Without options, the client reads STRAVE_SANDBOX and STRAVE_API_KEY.
client := strave.New(strave.WithSandbox(true))

event, err := client.Events.Get(ctx, "event_sbx_eml_s7")
if err != nil {
	return err
}
matches, err := client.Events.ListMatches(ctx, event.Data.ID, strave.ListEventMatchesOptions{Status: "completed"})
if err != nil {
	return err
}
for match, err := range matches.All(ctx) { // Reads every page.
	if err != nil {
		return err
	}
	fmt.Println(match.ID, match.Status)
}
```

## Change data

Writes need the revision that you read. If another person changed the resource, the API answers
with `revision_mismatch`.

```go
playday, err := client.Playdays.Get(ctx, eventID, playdayID)
if err != nil {
	return err
}
_, err = client.Playdays.Activate(ctx, eventID, playdayID, playday.Data.Revision)
if strave.IsCode(err, strave.APIErrorCodeRevisionMismatch) {
	// Read the playday again and decide.
}
```

Optional fields are pointers, and `strave.Ptr` makes one. A field that you can also clear is a
`Nullable`: use `strave.Set(value)` or `strave.Null[string]()`.

## Follow a live event

```go
for change, err := range client.Events.Stream(ctx, eventID, "") {
	if err != nil {
		return err
	}
	fmt.Println(change.Type, string(change.Data))
}
```

## Receive webhooks

```go
delivery, err := strave.VerifyWebhook(secret, request.Header, body, strave.DefaultWebhookTolerance)
if err != nil {
	http.Error(writer, "invalid signature", http.StatusUnauthorized)
	return
}
fmt.Println(delivery.DeliveryID, delivery.Event.Type)
```

## Sign in

```go
strave.New(strave.WithAPIKey("strave_sk_..."))
strave.New(strave.WithTokenSource(readToken))
strave.New(strave.WithClientCredentials("app_...", secret, "event:read"))
strave.New(strave.WithOIDCWorkload("app_...", assertion, "event:read"))
```
