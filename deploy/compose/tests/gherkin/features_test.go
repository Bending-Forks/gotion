package gherkin

import (
	"strings"
	"testing"
	"testing/fstest"

	"github.com/cucumber/godog"
)

func TestExportCases(t *testing.T) {
	options, err := featureOptions(features, "US-02")
	if err != nil {
		t.Fatal(err)
	}
	options.Tags = exportTag
	selected, err := (godog.TestSuite{Options: options}).RetrieveFeatures()
	if err != nil {
		t.Fatal(err)
	}
	if len(selected) != 1 || len(selected[0].Pickles) < 3 {
		t.Fatal("expected export scenarios for an Admin, an Editor and a Viewer")
	}
}

func TestFeatureOptions(t *testing.T) {
	const heading = "Feature: US-03 Manage workspace members\n"
	const scenario = "  Scenario: Invite\n    Given a registered user\n"
	const emptyExamples = "  Scenario Outline: Invite by role\n    Given a <role>\n    Examples:\n      | role |\n"
	tests := []struct {
		name    string
		feature string
		want    string
	}{
		{"one case", heading + scenario, ""},
		{"invalid Gherkin", heading + scenario + "  Feature: another feature\n", "parse"},
		{"feature with no scenarios", heading, "no executable cases"},
		{"outline with no examples", heading + "  Scenario Outline: Invite\n    Given a <role>\n", "no executable cases"},
		{"outline with no examples rows", heading + emptyExamples, "no executable cases"},
		{"outline with no rows alongside a runnable case", heading + scenario + emptyExamples, "no executable cases"},
		{"scenario with no steps", heading + "  Scenario: Empty\n", "no steps"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := featureOptions(fstest.MapFS{"US-03.feature": {Data: []byte(test.feature)}}, "US-03")
			if test.want == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v, want an error containing %q", err, test.want)
			}
		})
	}
	if _, err := featureOptions(fstest.MapFS{}, "US-03"); err == nil {
		t.Fatal("a missing feature file was accepted")
	}
}
