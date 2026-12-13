package strave

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"iter"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// StreamEvent is one change of a live event. The snapshot comes first and
// holds the full state. Type is one of snapshot, event.updated, match.updated,
// broadcast.updated, and playday.updated.
type StreamEvent struct {
	ID         string          `json:"id"`
	Type       string          `json:"type"`
	EventID    string          `json:"eventId"`
	OccurredAt string          `json:"occurredAt"`
	Revision   int             `json:"revision"`
	Data       json.RawMessage `json:"data"`
}

// Stream sends the live changes of one event and reconnects by itself. To
// continue an earlier stream, pass the ID of its last event. Works in Sandbox.
func (s *EventsService) Stream(ctx context.Context, eventID, lastEventID string) iter.Seq2[StreamEvent, error] {
	return func(yield func(StreamEvent, error) bool) {
		delay := time.Second
		for {
			header := http.Header{"Accept": {"text/event-stream"}}
			if lastEventID != "" {
				header.Set("Last-Event-Id", lastEventID)
			}
			response, err := s.client.send(ctx, request{method: http.MethodGet, path: "/events/" + segment(eventID) + "/stream", header: header})
			if err != nil {
				yield(StreamEvent{}, err)
				return
			}
			again, err := readEvents(response, &lastEventID, &delay, yield)
			response.Body.Close()
			if err != nil {
				yield(StreamEvent{}, err)
				return
			}
			if !again {
				return
			}
			if err := wait(ctx, delay); err != nil {
				yield(StreamEvent{}, err)
				return
			}
		}
	}
}

var errInvalidEvent = errors.New("strave: the stream sent an event that is not valid JSON")

// readEvents reads one connection and reports whether to open the next one.
func readEvents(response *http.Response, lastEventID *string, delay *time.Duration, yield func(StreamEvent, error) bool) (bool, error) {
	lines := bufio.NewScanner(response.Body)
	// A snapshot holds every match of the event in one line.
	lines.Buffer(nil, 64<<20)
	var data strings.Builder
	again := false
	for lines.Scan() {
		name, value, _ := strings.Cut(lines.Text(), ":")
		value = strings.TrimPrefix(value, " ")
		switch name {
		case "id":
			*lastEventID = value
		case "data":
			if data.Len() > 0 {
				data.WriteByte('\n')
			}
			data.WriteString(value)
		case "retry":
			if milliseconds, err := strconv.Atoi(value); err == nil {
				*delay = time.Duration(milliseconds) * time.Millisecond
			}
		case "":
			// A line that starts with a colon is a heartbeat.
			if data.Len() == 0 || lines.Text() != "" {
				continue
			}
			var event StreamEvent
			if err := json.Unmarshal([]byte(data.String()), &event); err != nil {
				return false, errInvalidEvent
			}
			data.Reset()
			// Only a reconnect event asks for a new connection. Any other end is final.
			again = event.Type == "reconnect"
			if !again && !yield(event, nil) {
				return false, nil
			}
		}
	}
	if errors.Is(lines.Err(), bufio.ErrTooLong) {
		return false, lines.Err()
	}
	return again || lines.Err() != nil, nil
}
