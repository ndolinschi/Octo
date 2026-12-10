package codemode

import (
	"fmt"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

// TranspileTS strips TypeScript types from a snippet body and wraps it in an
// immediately invoked async arrow expression that evaluates to a Promise.
// Top-level static import/export statements fail compilation here by design.
func TranspileTS(code string) (string, error) {
	if strings.TrimSpace(code) == "" {
		return "(async () => {\n})()", nil
	}
	// Wrap in an async arrow function so top-level await and return are valid
	// while static import/export declarations are rejected at compile time.
	wrapped := "(async () => {\n\"use strict\";\n" + code + "\n})()\n"
	res := api.Transform(wrapped, api.TransformOptions{
		Loader:     api.LoaderTS,
		Target:     api.ES2022,
		Format:     api.FormatDefault,
		Sourcefile: "snippet.ts",
	})
	if len(res.Errors) > 0 {
		return "", fmt.Errorf("%w: %s", ErrCompile, formatTransformErrors(res.Errors))
	}
	js := strings.TrimSpace(string(res.Code))
	if js == "" {
		return "(async () => {\n})()", nil
	}
	return js, nil
}

func formatTransformErrors(errs []api.Message) string {
	parts := make([]string, 0, min(len(errs), 4))
	for i, m := range errs {
		if i >= 4 {
			parts = append(parts, fmt.Sprintf("... (%d more errors)", len(errs)-i))
			break
		}
		if m.Location != nil {
			// Subtract the 2 wrapper header lines so locations match the user snippet.
			line := m.Location.Line - 2
			if line < 1 {
				line = 1
			}
			parts = append(parts, fmt.Sprintf("line %d:%d: %s", line, m.Location.Column+1, m.Text))
		} else {
			parts = append(parts, m.Text)
		}
	}
	return strings.Join(parts, "; ")
}
