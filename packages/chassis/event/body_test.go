package event_test

import (
	"testing"
	"time"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
)

type noteAdded struct {
	NoteId string `json:"noteId"`
	Text   string `json:"text"`
}

func TestNewEnvelopeWrapsTheBodyInAnEnvelopeOfVersionOne(t *testing.T) {
	t.Parallel()
	before := time.Now()
	e, err := event.NewEnvelope("NoteAdded", "0a1b2c3d-0000-4000-8000-000000000001", noteAdded{NoteId: "n1", Text: "hello"})
	if err != nil {
		t.Fatal(err)
	}
	if e.Type != "NoteAdded" || e.Version != 1 || e.AggregateId != "0a1b2c3d-0000-4000-8000-000000000001" {
		t.Errorf("envelope = %+v; want type NoteAdded, version 1 and the aggregate", e)
	}
	if _, err := event.ParseUUID(e.EventId); err != nil {
		t.Errorf("event id %q is not a UUID", e.EventId)
	}
	if e.OccurredAt.Before(before) || e.OccurredAt.Location() != time.UTC {
		t.Errorf("occurred at %v; want now, in UTC", e.OccurredAt)
	}
	if e.Data["noteId"] != "n1" || e.Data["text"] != "hello" {
		t.Errorf("data = %v; want the fields of the body by their JSON names", e.Data)
	}
}

func TestReadGivesBackTheBodyOfNewEnvelope(t *testing.T) {
	t.Parallel()
	e, err := event.NewEnvelope("NoteAdded", "0a1b2c3d-0000-4000-8000-000000000001", noteAdded{NoteId: "n1", Text: "hello"})
	if err != nil {
		t.Fatal(err)
	}
	var body noteAdded
	if err := event.Read(e.Data, &body); err != nil || body != (noteAdded{NoteId: "n1", Text: "hello"}) {
		t.Fatalf("Read = %+v, %v; want the body", body, err)
	}
	if err := event.Read(event.EventEnvelopeData{"text": 42}, &body); err == nil {
		t.Fatal("Read accepted data its type refuses")
	}
}

func TestParseUUIDTakesOnlyAUUIDWithItsHyphensAndLowersIt(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		value any
		want  string
	}{
		{"a UUID in upper case", "0A1B2C3D-0000-4000-8000-00000000000F", "0a1b2c3d-0000-4000-8000-00000000000f"},
		{"a UUID without hyphens", "0a1b2c3d000040008000000000000001", ""},
		{"a UUID in braces", "{0a1b2c3d-0000-4000-8000-000000000001}", ""},
		{"a word", "alice", ""},
		{"a number", 42.0, ""},
		{"nothing", nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := event.ParseUUID(tc.value)
			if got != tc.want || (err == nil) != (tc.want != "") {
				t.Errorf("ParseUUID(%v) = %q, %v; want %q", tc.value, got, err, tc.want)
			}
		})
	}
}
