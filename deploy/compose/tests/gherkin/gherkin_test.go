package gherkin

import (
	"fmt"
	"io/fs"
	"os"
	"testing"

	"github.com/cucumber/godog"
)

// The report includes the same files, so both read one copy of the scenarios.
var features = os.DirFS("../../../../docs/_includes/features")

const exportTag = "@export"

func TestAcceptance(t *testing.T) {
	for _, feature := range []struct {
		id, tags string
		steps    func(*godog.ScenarioContext)
	}{
		{"US-02", exportTag, exportSteps},
		{"US-03", "", membershipSteps},
	} {
		t.Run(feature.id, func(t *testing.T) {
			options, err := featureOptions(features, feature.id)
			if err != nil {
				t.Fatal(err)
			}
			// Validate the whole feature before selecting the cases with automated steps.
			options.Tags = feature.tags
			options.TestingT = t
			options.DefaultContext = t.Context()
			suite := godog.TestSuite{Name: feature.id, ScenarioInitializer: feature.steps, Options: options}
			if status := suite.Run(); status != 0 {
				t.Fatalf("Godog exited with status %d", status)
			}
		})
	}
}

func featureOptions(fsys fs.FS, id string) (*godog.Options, error) {
	options := &godog.Options{
		Paths:    []string{id + ".feature"},
		FS:       fsys,
		Format:   "pretty",
		Strict:   true,
		NoColors: true,
	}
	parsed, err := (godog.TestSuite{Options: options}).RetrieveFeatures()
	if err != nil {
		return nil, fmt.Errorf("parse %s: %w", id, err)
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
