package remoteaccess

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// CSP is the Content-Security-Policy of the web app's pages: its own scripts only, inline styles (React's style
// attributes), images and fonts from itself or data:/blob:, workers from itself (the editor), no framing. Images
// may come from https: only because Markdown loads a remote image when the person presses "Load image" (it never
// loads one by itself). apps/web's build carries the same policy as a <meta> (apps/web/vite.config.ts, which a
// test compares with this one).
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; " +
	"font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; " +
	"base-uri 'none'; form-action 'none'; object-src 'none'"

const missingPage = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Octo</title><body style="font:16px system-ui;margin:2rem;max-width:30rem">
<h1 style="font-size:1.25rem">Octo is reachable, but its phone app is not installed here.</h1>
<p>On the computer, build it with <code>pnpm --filter @octo/web build</code> and start the harness with
<code>HARNESS_REMOTE_WEB_DIR</code> pointing at <code>apps/web/dist</code>.</p></body>`

const maxDecompressedAssetBytes = 64 << 20

// static serves the mobile web app: from WebDir (unknown paths without an extension get index.html, so the app's
// own routes load), proxied to WebProxy in development, or a one-paragraph page saying it is not installed.
func (m *Manager) static() http.Handler {
	if m.o.WebProxy != "" {
		if u, err := url.Parse(m.o.WebProxy); err == nil {
			rp := httputil.NewSingleHostReverseProxy(u)
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				r.Header.Del("Authorization")
				rp.ServeHTTP(w, r)
			})
		}
	}
	dir := m.o.WebDir
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			noStore(w)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if dir == "" {
			htmlHeaders(w)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(missingPage))
			return
		}
		clean := path.Clean("/" + r.URL.Path)
		file := filepath.Join(dir, filepath.FromSlash(clean))
		if !hidden(clean) {
			if isPreGzippedAsset(clean) {
				if served := serveAsset(w, r, file, clean); served {
					return
				}
			} else if fi, err := os.Stat(file); err == nil && !fi.IsDir() {
				serveFile(w, r, file, clean)
				return
			}
		}
		if path.Ext(clean) != "" {
			noStore(w)
			http.NotFound(w, r)
			return
		}
		serveFile(w, r, filepath.Join(dir, "index.html"), "/index.html")
	})
}

func hidden(p string) bool {
	for _, s := range strings.Split(p, "/") {
		if strings.HasPrefix(s, ".") {
			return true
		}
	}
	return false
}

func isPreGzippedAsset(clean string) bool {
	return strings.HasPrefix(clean, "/assets/") &&
		(strings.HasSuffix(clean, ".js") || strings.HasSuffix(clean, ".css"))
}

func assetContentType(clean string) string {
	switch {
	case strings.HasSuffix(clean, ".js"):
		return "application/javascript; charset=utf-8"
	case strings.HasSuffix(clean, ".css"):
		return "text/css; charset=utf-8"
	default:
		return ""
	}
}

func serveAsset(w http.ResponseWriter, r *http.Request, file, clean string) bool {
	rawFI, rawErr := os.Stat(file)
	rawOK := rawErr == nil && !rawFI.IsDir()
	gzFI, gzErr := os.Stat(file + ".gz")
	gzOK := gzErr == nil && !gzFI.IsDir()
	if !rawOK && !gzOK {
		return false
	}

	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	if ct := assetContentType(clean); ct != "" {
		w.Header().Set("Content-Type", ct)
	}

	if gzOK {
		addVaryAcceptEncoding(w.Header())
		if acceptsGzip(r.Header.Get("Accept-Encoding")) {
			f, err := os.Open(file + ".gz")
			if err != nil {
				return false
			}
			defer f.Close()
			w.Header().Set("Content-Encoding", "gzip")
			http.ServeContent(w, r, path.Base(clean), gzFI.ModTime(), f)
			return true
		}
		if rawOK {
			f, err := os.Open(file)
			if err != nil {
				return false
			}
			defer f.Close()
			http.ServeContent(w, r, path.Base(clean), rawFI.ModTime(), f)
			return true
		}
		serveGunzipped(w, r, file+".gz", path.Base(clean), gzFI.ModTime())
		return true
	}

	f, err := os.Open(file)
	if err != nil {
		return false
	}
	defer f.Close()
	http.ServeContent(w, r, path.Base(clean), rawFI.ModTime(), f)
	return true
}

func serveGunzipped(w http.ResponseWriter, r *http.Request, gzFile, name string, modTime time.Time) {
	f, err := os.Open(gzFile)
	if err != nil {
		noStore(w)
		http.Error(w, "asset unavailable", http.StatusInternalServerError)
		return
	}
	defer f.Close()
	gr, err := gzip.NewReader(f)
	if err != nil {
		noStore(w)
		http.Error(w, "corrupt asset", http.StatusInternalServerError)
		return
	}
	data, readErr := io.ReadAll(io.LimitReader(gr, maxDecompressedAssetBytes+1))
	closeErr := gr.Close()
	if readErr != nil || closeErr != nil || len(data) > maxDecompressedAssetBytes {
		noStore(w)
		http.Error(w, "corrupt asset", http.StatusInternalServerError)
		return
	}
	http.ServeContent(w, r, name, modTime, bytes.NewReader(data))
}

func acceptsGzip(hdr string) bool {
	if hdr == "" {
		return false
	}
	for _, part := range strings.Split(hdr, ",") {
		name, params, hasParams := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if !hasParams {
			return true
		}
		rejected := false
		for _, p := range strings.Split(params, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
			if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
					rejected = true
					break
				}
			}
		}
		if !rejected {
			return true
		}
	}
	return false
}

func addVaryAcceptEncoding(h http.Header) {
	for _, v := range h.Values("Vary") {
		for _, part := range strings.Split(v, ",") {
			p := strings.TrimSpace(part)
			if p == "*" || strings.EqualFold(p, "Accept-Encoding") {
				return
			}
		}
	}
	h.Add("Vary", "Accept-Encoding")
}

func htmlHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Content-Security-Policy", CSP)
	h.Set("Cache-Control", "no-cache")
	h.Set("Content-Type", "text/html; charset=utf-8")
}

func serveFile(w http.ResponseWriter, r *http.Request, file, clean string) {
	switch {
	case strings.HasSuffix(clean, ".html"):
		htmlHeaders(w)
	case strings.HasPrefix(clean, "/assets/"):
		// Vite's hashed files never change under one name.
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	default:
		w.Header().Set("Cache-Control", "no-cache")
	}
	if strings.HasSuffix(clean, ".webmanifest") {
		w.Header().Set("Content-Type", "application/manifest+json")
	}
	http.ServeFile(w, r, file)
}
