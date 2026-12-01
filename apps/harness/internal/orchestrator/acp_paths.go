package orchestrator

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// sensitiveSegments name directories that hold credentials: a path through one is never read or edited without
// the user, even when a project folder contains it (a project opened at the home directory).
var sensitiveSegments = map[string]bool{
	".ssh": true, ".gnupg": true, ".aws": true, ".azure": true, ".kube": true, ".docker": true, ".password-store": true,
	".netrc": true, ".git-credentials": true, ".pgpass": true,
}

// sensitivePath reports a path with a credential segment (see sensitiveSegments).
func sensitivePath(p string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(p), "/") {
		if sensitiveSegments[strings.ToLower(seg)] {
			return true
		}
	}
	return false
}

// workDir is where a relative path of an agent's command or tool call is taken from: the first project folder.
func (rt *runtime) workDir() string {
	if len(rt.folders) == 0 {
		return ""
	}
	return rt.folders[0].Path
}

// readablePath reports whether p (absolute, or relative to the first folder) lies inside a project folder, symlinks
// followed, outside the harness data directory and outside credential directories. A folder root itself counts.
func (rt *runtime) readablePath(p string) bool {
	if p == "" {
		return false
	}
	if !filepath.IsAbs(p) {
		clean := filepath.Clean(p)
		if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) || rt.workDir() == "" {
			return false
		}
		p = filepath.Join(rt.workDir(), clean)
	}
	clean := filepath.Clean(p)
	if sensitivePath(clean) {
		return false
	}
	for _, f := range rt.folders {
		for _, base := range folderBases(f.Path) {
			rel, err := filepath.Rel(base, clean)
			if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				continue
			}
			if rel == "." {
				return true
			}
			if _, err := local.Resolve(base, rel); err == nil {
				return true
			}
		}
	}
	return false
}

// wordPath is readablePath for a word of a shell command: a leading ~ is the home directory (~user is refused).
func (rt *runtime) wordPath(w shellWord) bool {
	p := w.text
	if w.tilde {
		home, err := os.UserHomeDir()
		if err != nil || home == "" || (p != "~" && !strings.HasPrefix(p, "~/")) {
			return false
		}
		p = filepath.Join(home, strings.TrimPrefix(p, "~"))
	}
	return rt.readablePath(p)
}

// readOnlyCommand is ReadOnlyCommand that also keeps every path the command reads inside the project folders
// (S-2: cat ~/.ssh/id_rsa or the data directory's api-token is not read-only).
func (rt *runtime) readOnlyCommand(command string) bool {
	return readOnlyCommand(command, rt.wordPath)
}

// rawPaths are the paths an ACP tool call's raw input names under the keys agents use.
func rawPaths(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var in map[string]any
	if json.Unmarshal(raw, &in) != nil {
		return nil
	}
	var out []string
	for _, k := range []string{"path", "file_path", "filePath", "notebook_path", "dir", "directory", "absolute_path", "paths", "files"} {
		switch v := in[k].(type) {
		case string:
			if v = strings.TrimSpace(v); v != "" {
				out = append(out, v)
			}
		case []any:
			for _, x := range v {
				if s, ok := x.(string); ok && strings.TrimSpace(s) != "" {
					out = append(out, strings.TrimSpace(s))
				}
			}
		}
	}
	// A glob pattern that is itself a path (/home/me/.ssh/*, ~/...) names where it searches.
	for _, k := range []string{"pattern", "glob"} {
		if s, ok := in[k].(string); ok && (filepath.IsAbs(s) || strings.HasPrefix(s, "~") || strings.HasPrefix(s, "..")) {
			out = append(out, s)
		}
	}
	return out
}

// acpPathsReadable reports whether every path a read or search names (its locations and raw input) is readable
// (readablePath). A call that names no path works in the agent's folder, the project.
func (rt *runtime) acpPathsReadable(call acp.ToolCall) bool {
	var paths []string
	for _, l := range call.Locations {
		if p := strings.TrimSpace(l.Path); p != "" {
			paths = append(paths, p)
		}
	}
	paths = append(paths, rawPaths(call.RawInput)...)
	for _, p := range paths {
		if strings.HasPrefix(p, "~") {
			if !rt.wordPath(shellWord{text: p, tilde: true}) {
				return false
			}
			continue
		}
		if !rt.readablePath(p) {
			return false
		}
	}
	return true
}

// acpCwdReadable reports whether the working directory an execute call names, if any, is inside the project: a
// relative path of the command is read from there.
func (rt *runtime) acpCwdReadable(call acp.ToolCall) bool {
	if len(call.RawInput) == 0 {
		return true
	}
	var in map[string]any
	if json.Unmarshal(call.RawInput, &in) != nil {
		return true
	}
	for _, k := range []string{"cwd", "workdir", "working_directory", "workingDirectory", "dir", "directory"} {
		if s, ok := in[k].(string); ok && strings.TrimSpace(s) != "" && !rt.readablePath(strings.TrimSpace(s)) {
			return false
		}
	}
	return true
}

// editInsideProject reports whether an edit, delete or move names its paths and every one of them may be written:
// inside a project folder, symlinks followed, not in .git, the data directory or a credential directory (S-3).
func (rt *runtime) editInsideProject(call acp.ToolCall) bool {
	paths := toolCallPaths(call)
	if len(call.Locations) > 0 {
		paths = append(paths, rawPaths(call.RawInput)...)
	}
	if len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		if !filepath.IsAbs(p) || sensitivePath(p) {
			return false
		}
		root, _, rel, err := rt.locate(p)
		if err != nil {
			return false
		}
		if _, err := local.ResolveWritable(root, filepath.FromSlash(rel)); err != nil {
			return false
		}
	}
	return true
}
