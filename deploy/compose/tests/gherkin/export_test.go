package gherkin

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"net/http"
	"strings"

	"github.com/cucumber/godog"
	"github.com/google/uuid"
)

type exportScenario struct {
	membershipScenario
	child    string
	download response
	archive  *zip.Reader
}

func exportSteps(sc *godog.ScenarioContext) {
	s := &exportScenario{}
	sc.Before(func(ctx context.Context, _ *godog.Scenario) (context.Context, error) {
		*s = exportScenario{membershipScenario: membershipScenario{system: composeSystem()}}
		return ctx, nil
	})
	sc.Step(`^Alice is an Admin of "Research"$`, s.researchAdmin)
	sc.Step(`^Bob has the (\w+) role in "Research"$`, s.bobJoins)
	sc.Step(`^Bob adds a sub-page named "([^"]+)" to the root page$`, s.addSubPage)
	sc.Step(`^(Alice|Bob) exports "Research"$`, s.export)
	sc.Step(`^she receives a ZIP with one Markdown file per page$`, s.checkArchive)
	sc.Step(`^the link from the root page to "([^"]+)" works offline$`, s.checkLink)
	sc.Step(`^Gotion refuses the export and sends no archive$`, s.exportDenied)
}

func (s *exportScenario) addSubPage(ctx context.Context, title string) error {
	if err := s.findRootPage(ctx); err != nil {
		return err
	}
	s.child = uuid.NewString()
	if err := s.submitBlock(ctx, map[string]string{"type": "pageBlock", "subPage": s.child}); err != nil {
		return err
	}
	return s.command(ctx, s.bob, http.MethodPut, "/v1/pages/"+s.child+"/metadata", map[string]string{"title": title}, http.StatusNoContent)
}

func (s *exportScenario) export(ctx context.Context, name string) error {
	who := map[string]actor{"Alice": s.alice, "Bob": s.bob}[name]
	var err error
	s.download, err = s.call(ctx, who, http.MethodGet, s.workspacePath("/export"), nil)
	return err
}

func (s *exportScenario) checkArchive() error {
	if err := s.download.expect(http.StatusOK); err != nil {
		return err
	}
	for header, want := range map[string]string{
		"Content-Type":        "application/zip",
		"Content-Disposition": `attachment; filename="workspace-` + s.research + `.zip"`,
		"Cache-Control":       "private, no-store",
	} {
		if got := s.download.header.Get(header); got != want {
			return fmt.Errorf("%s is %q, want %q", header, got, want)
		}
	}
	body := s.download.body
	archive, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		return fmt.Errorf("open workspace ZIP: %w", err)
	}
	if len(archive.File) != 2 {
		return fmt.Errorf("got %d entries, want the root page and its sub-page", len(archive.File))
	}
	s.archive = archive
	return nil
}

func (s *exportScenario) checkLink(title string) error {
	root, err := fs.ReadFile(s.archive, s.page+".md")
	if err != nil {
		return err
	}
	path := s.child + ".md"
	link := "[" + title + "](" + path + ")"
	if !strings.HasPrefix(string(root), "# Untitled\n") || !strings.Contains(string(root), link) {
		return fmt.Errorf("expected a root heading and %q, got %q", link, root)
	}
	child, err := fs.ReadFile(s.archive, path)
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(child)) != "# "+title {
		return fmt.Errorf("%s contains %q, want a heading for %q", path, child, title)
	}
	return nil
}

func (s *exportScenario) exportDenied() error {
	if s.download.header.Get("Content-Disposition") != "" {
		return fmt.Errorf("refused export has a download filename")
	}
	var problem struct{ Status int }
	if err := s.download.json(http.StatusForbidden, &problem); err != nil {
		return err
	}
	if problem.Status != http.StatusForbidden {
		return fmt.Errorf("expected a forbidden problem, got %q", s.download.body)
	}
	return nil
}
