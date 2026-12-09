package gherkin

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/cucumber/godog"
)

const requirements = "../../../../docs/_includes/functional-requirements.md"

func TestAcceptance(t *testing.T) {
	report, err := os.ReadFile(requirements)
	if err != nil {
		t.Fatal(err)
	}
	for _, feature := range []struct {
		id    string
		steps func(*godog.ScenarioContext)
	}{
		{"US-03", membershipSteps},
	} {
		t.Run(feature.id, func(t *testing.T) {
			options, err := featureOptions(string(report), feature.id)
			if err != nil {
				t.Fatal(err)
			}
			options.TestingT = t
			options.DefaultContext = t.Context()
			suite := godog.TestSuite{Name: feature.id, ScenarioInitializer: feature.steps, Options: options}
			if status := suite.Run(); status != 0 {
				t.Fatalf("Godog exited with status %d", status)
			}
		})
	}
}

func featureOptions(report, id string) (*godog.Options, error) {
	feature, err := extractFeature(report, id)
	if err != nil {
		return nil, err
	}
	path := id + ".feature"
	options := &godog.Options{
		Paths:    []string{path},
		FS:       fstest.MapFS{path: &fstest.MapFile{Data: []byte(feature)}},
		Format:   "pretty",
		Strict:   true,
		NoColors: true,
	}
	parsed, err := (godog.TestSuite{Options: options}).RetrieveFeatures()
	if err != nil {
		return nil, fmt.Errorf("parse %s from the report: %w", id, err)
	}
	if len(parsed) != 1 || len(parsed[0].Pickles) == 0 {
		return nil, fmt.Errorf("%s has no executable cases", id)
	}
	runnable := map[string]bool{}
	for _, scenario := range parsed[0].Pickles {
		source := parsed[0].FindScenario(scenario.AstNodeIds[0])
		if (source.Keyword == "Scenario Outline" || source.Keyword == "Scenario Template") && len(source.Examples) == 0 {
			return nil, fmt.Errorf("%s scenario outline %q has no executable cases", id, scenario.Name)
		}
		if len(scenario.Steps) == 0 {
			return nil, fmt.Errorf("%s scenario %q has no steps", id, scenario.Name)
		}
		runnable[source.Id] = true
	}
	for _, child := range parsed[0].Feature.Children {
		if s := child.Scenario; s != nil && !runnable[s.Id] {
			return nil, fmt.Errorf("%s scenario %q has no executable cases", id, s.Name)
		}
		if child.Rule != nil {
			for _, child := range child.Rule.Children {
				if s := child.Scenario; s != nil && !runnable[s.Id] {
					return nil, fmt.Errorf("%s scenario %q has no executable cases", id, s.Name)
				}
			}
		}
	}
	return options, nil
}

var markdownFence = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")

func extractFeature(report, id string) (string, error) {
	lines := strings.Split(strings.ReplaceAll(report, "\r\n", "\n"), "\n")
	var fence, feature string
	var gherkin, selected bool
	var start int
	for i, line := range lines {
		match := markdownFence.FindStringSubmatch(line)
		if fence == "" {
			if match != nil {
				fence, start = match[1], i+1
				gherkin = strings.TrimSpace(match[2]) == "gherkin"
			}
			continue
		}
		if match != nil && strings.HasPrefix(match[1], fence) && strings.TrimSpace(match[2]) == "" {
			if selected {
				if feature != "" {
					return "", fmt.Errorf("duplicate %s Gherkin block", id)
				}
				feature = strings.Join(lines[start:i], "\n") + "\n"
			}
			fence, selected = "", false
			continue
		}
		line = strings.TrimSpace(line)
		if gherkin && line != "" && !strings.HasPrefix(line, "#") && !strings.HasPrefix(line, "@") {
			heading, found := strings.CutPrefix(line, "Feature:")
			fields := strings.Fields(heading)
			selected = found && len(fields) > 0 && fields[0] == id
			gherkin = false
		}
	}
	if selected {
		return "", fmt.Errorf("unclosed %s Gherkin block", id)
	}
	if feature == "" {
		return "", fmt.Errorf("missing %s Gherkin block", id)
	}
	return feature, nil
}
