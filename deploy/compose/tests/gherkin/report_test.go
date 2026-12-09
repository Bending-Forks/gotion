package gherkin

import (
	"strings"
	"testing"
)

func TestReportFeature(t *testing.T) {
	const heading = "Feature: US-03 Manage workspace members\n"
	const scenario = "  Scenario: Invite\n    Given a registered user\n"
	const emptyExamples = "  Scenario Outline: Invite by role\n    Given a <role>\n    Examples:\n      | role |\n"
	const feature = heading + scenario
	fence := func(body string) string { return "```gherkin\n" + body + "```\n" }
	tests := []struct {
		name   string
		report string
		want   string
	}{
		{"one case", fence(strings.Replace(feature, "US-03", "US-030", 1)) + fence(feature), ""},
		{"long fences and CRLF", strings.ReplaceAll("````gherkin\n"+feature+"````\n", "\n", "\r\n"), ""},
		{"missing", fence(strings.Replace(feature, "US-03", "US-030", 1)), "missing"},
		{"inside another fence", "````text\n" + fence(feature) + "````\n", "missing"},
		{"duplicate", fence(feature) + fence(feature), "duplicate"},
		{"unclosed fence", "```gherkin\n" + feature, "unclosed"},
		{"invalid Gherkin", fence(feature + "  Feature: another feature\n"), "parse"},
		{"feature with no scenarios", fence(heading), "no executable cases"},
		{"outline with no examples", fence(heading + "  Scenario Outline: Invite\n    Given a <role>\n"), "no executable cases"},
		{"outline with no examples rows", fence(heading + emptyExamples), "no executable cases"},
		{"outline with no rows alongside a runnable case", fence(feature + emptyExamples), "no executable cases"},
		{"scenario with no steps", fence(heading + "  Scenario: Empty\n"), "no steps"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := featureOptions(test.report, "US-03")
			if test.want == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v, want an error containing %q", err, test.want)
			}
		})
	}
}
