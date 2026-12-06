package event

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/ThreeDotsLabs/watermill"
)

// NewEnvelope wraps body, the type generated from the schema of the event, in an envelope of version 1 of eventType for the aggregate, with a new identifier and the time now in UTC.
func NewEnvelope(eventType, aggregateID string, body any) (EventEnvelope, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return EventEnvelope{}, fmt.Errorf("encode the body of %s: %w", eventType, err)
	}
	var data EventEnvelopeData
	if err := json.Unmarshal(raw, &data); err != nil {
		return EventEnvelope{}, fmt.Errorf("encode the body of %s: %w", eventType, err)
	}
	return EventEnvelope{
		EventId:     watermill.NewUUID(),
		Type:        eventType,
		Version:     1,
		AggregateId: aggregateID,
		OccurredAt:  time.Now().UTC(),
		Data:        data,
	}, nil
}

// Read decodes data into body, the type generated from the schema of the producer, so it refuses what that type refuses.
// A consumer then reads the values by their exact names, as Decode reads the envelope: encoding/json matches a field whatever its case.
func Read(data EventEnvelopeData, body any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, body)
}

// ParseUUID takes a UUID in the form the schemas mean, with its hyphens, and returns it in lower case, so one UUID written in two cases names one thing.
func ParseUUID(value any) (string, error) {
	s, ok := value.(string)
	if !ok || !uuidPattern.MatchString(s) {
		return "", errors.New("not a UUID")
	}
	return strings.ToLower(s), nil
}
