package extensions

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type zipEntrySpec struct {
	name    string
	content []byte
	mode    os.FileMode
	store   bool
}

func buildZipBytes(t *testing.T, entries []zipEntrySpec) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		hdr := &zip.FileHeader{
			Name:   e.name,
			Method: zip.Deflate,
		}
		if e.store {
			hdr.Method = zip.Store
		}
		if e.mode != 0 {
			hdr.SetMode(e.mode)
		} else if strings.HasSuffix(e.name, "/") {
			hdr.SetMode(os.ModeDir | 0o755)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(e.name, "/") && len(e.content) > 0 {
			if _, err := w.Write(e.content); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func validPluginEntries() []zipEntrySpec {
	return []zipEntrySpec{
		{
			name: "plugin.json",
			content: []byte(`{
				"apiVersion": "octo.plugin/v1",
				"id": "demo.plugin",
				"name": "Demo Plugin",
				"version": "1.0.0",
				"permissions": ["ui:slots", "config:read"],
				"backend": {
					"runtime": "process",
					"command": "backend/run.sh",
					"configSchema": "backend/schema.json"
				},
				"frontend": {
					"entry": "frontend/index.js",
					"styles": ["frontend/style.css"],
					"slots": ["header.actions"]
				}
			}`),
		},
		{name: "backend/run.sh", content: []byte("#!/bin/sh\n"), mode: 0o755},
		{name: "backend/schema.json", content: []byte(`{"type":"object","properties":{}}`)},
		{name: "frontend/index.js", content: []byte("export function activate() {}\n"), mode: 0o755},
		{name: "frontend/style.css", content: []byte(".x { color: red; }\n")},
	}
}

func TestExtractZipSuccessAndPermissions(t *testing.T) {
	z := buildZipBytes(t, validPluginEntries())
	staging := filepath.Join(t.TempDir(), "stage")
	res, err := ExtractZip(z, staging)
	if err != nil {
		t.Fatalf("ExtractZip: %v", err)
	}
	if res.Manifest.ID != "demo.plugin" || len(res.ConfigSchema) == 0 {
		t.Fatalf("unexpected result: %+v", res)
	}

	fiBackend, err := os.Stat(filepath.Join(staging, "backend", "run.sh"))
	if err != nil || fiBackend.Mode().Perm() != 0o700 {
		t.Fatalf("backend script mode = %v err=%v, want 0700", fiBackend.Mode().Perm(), err)
	}
	// Non-backend executable bit must be stripped to 0600.
	fiFront, err := os.Stat(filepath.Join(staging, "frontend", "index.js"))
	if err != nil || fiFront.Mode().Perm() != 0o600 {
		t.Fatalf("frontend js mode = %v err=%v, want 0600", fiFront.Mode().Perm(), err)
	}
}

func TestExtractZipSecurityRejections(t *testing.T) {
	t.Run("zip too large", func(t *testing.T) {
		big := make([]byte, MaxZipSize+1)
		_, err := ExtractZip(big, t.TempDir())
		if !errors.Is(err, ErrZipTooLarge) {
			t.Fatalf("err = %v, want ErrZipTooLarge", err)
		}
	})

	t.Run("invalid archive", func(t *testing.T) {
		_, err := ExtractZip([]byte("not a zip"), t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})

	t.Run("too many entries", func(t *testing.T) {
		entries := make([]zipEntrySpec, MaxEntries+1)
		for i := range entries {
			entries[i] = zipEntrySpec{name: fmt.Sprintf("f%d.txt", i), content: []byte("x")}
		}
		_, err := ExtractZip(buildZipBytes(t, entries), t.TempDir())
		if !errors.Is(err, ErrZipTooLarge) {
			t.Fatalf("err = %v, want ErrZipTooLarge", err)
		}
	})

	for _, badPath := range []string{
		"../escape.txt",
		"a/../../escape.txt",
		"/etc/passwd",
		`back\slash.txt`,
		"C:drive.txt",
		"bad\x00name.txt",
	} {
		t.Run("traversal "+badPath, func(t *testing.T) {
			z := buildZipBytes(t, []zipEntrySpec{{name: badPath, content: []byte("x")}})
			_, err := ExtractZip(z, t.TempDir())
			if !errors.Is(err, ErrZipPathTraversal) {
				t.Fatalf("path %q err = %v, want ErrZipPathTraversal", badPath, err)
			}
		})
	}

	t.Run("symlink rejected", func(t *testing.T) {
		z := buildZipBytes(t, []zipEntrySpec{{name: "link", content: []byte("/etc/passwd"), mode: os.ModeSymlink | 0o777}})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})

	t.Run("duplicate entry rejected", func(t *testing.T) {
		entries := append(validPluginEntries(), zipEntrySpec{name: "frontend/index.js", content: []byte("dup")})
		_, err := ExtractZip(buildZipBytes(t, entries), t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})

	t.Run("path depth exceeded", func(t *testing.T) {
		deep := strings.Repeat("a/", MaxPathDepth) + "file.txt"
		z := buildZipBytes(t, []zipEntrySpec{{name: deep, content: []byte("x")}})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})

	t.Run("zip bomb ratio rejected", func(t *testing.T) {
		// 2 MiB of zeros compresses > 1000:1, exceeding BombThreshold + MaxBombRatio.
		zeros := bytes.Repeat([]byte{0}, 2<<20)
		z := buildZipBytes(t, []zipEntrySpec{
			{name: "plugin.json", content: []byte(`{"apiVersion":"octo.plugin/v1","id":"bomb","name":"Bomb","version":"1.0.0"}`)},
			{name: "bomb.bin", content: zeros},
		})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrZipBomb) {
			t.Fatalf("err = %v, want ErrZipBomb", err)
		}
	})

	t.Run("missing plugin.json", func(t *testing.T) {
		z := buildZipBytes(t, []zipEntrySpec{{name: "readme.txt", content: []byte("hi")}})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrManifestInvalid) {
			t.Fatalf("err = %v, want ErrManifestInvalid", err)
		}
	})

	t.Run("file then nested dir collision", func(t *testing.T) {
		z := buildZipBytes(t, []zipEntrySpec{
			{name: "a", content: []byte("file")},
			{name: "a/b/", mode: os.ModeDir | 0o755},
		})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})

	t.Run("file then nested file collision", func(t *testing.T) {
		z := buildZipBytes(t, []zipEntrySpec{
			{name: "a", content: []byte("file")},
			{name: "a/b", content: []byte("nested")},
		})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})

	t.Run("dir then file collision", func(t *testing.T) {
		z := buildZipBytes(t, []zipEntrySpec{
			{name: "a/b/c/", mode: os.ModeDir | 0o755},
			{name: "a/b", content: []byte("file")},
		})
		_, err := ExtractZip(z, t.TempDir())
		if !errors.Is(err, ErrZipInvalid) {
			t.Fatalf("err = %v, want ErrZipInvalid", err)
		}
	})
}

func TestCheckLegacyConflict(t *testing.T) {
	dataDir := t.TempDir()
	if err := CheckLegacyConflict(dataDir, "my-plugin"); err != nil {
		t.Fatalf("unexpected conflict on clean dir: %v", err)
	}
	legacyDir := filepath.Join(dataDir, "plugins", "my-plugin")
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "plugin.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckLegacyConflict(dataDir, "my-plugin"); !errors.Is(err, ErrLegacyConflict) {
		t.Fatalf("err = %v, want ErrLegacyConflict", err)
	}
}
