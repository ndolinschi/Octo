package orchestrator

import (
	"path"
	"strings"
)

// The read-only command check of Ask and Plan (ReadOnlyCommand) is an
// allow-list of programs and, per program, of the options it may take: an
// option that is not listed refuses the command. A deny-list missed options
// that run a program or write a file (sort --compress-program, uniq IN OUT,
// date -s, du --files0-from, git --textconv), so only options known to only
// read are listed here.

// argKind says what an option takes.
type argKind uint8

const (
	argNone     argKind = iota // a switch
	argValue                   // a value that is not a path (a count, a pattern, a format)
	argPath                    // a path the program reads (checked like a positional path)
	argOptValue                // an optional value, only as --opt=value or glued to a short option
)

// cmdSpec is what one read-only program may be given.
type cmdSpec struct {
	short map[byte]argKind   // single-letter options (-n, clustered as -rn)
	long  map[string]argKind // long options without the leading "--"
	// numeric allows -NUM (head -20, grep -3, git log -5).
	numeric bool
	// patternFirst: the first positional is a pattern, not a path, unless -e names one (grep, rg).
	patternFirst bool
	// noPaths: positionals are not paths (echo, basename, tr).
	noPaths bool
	// maxPositional caps the positionals (-1: any number). uniq IN OUT writes OUT.
	maxPositional int
	// positional checks each positional word (nil: any).
	positional func(string) bool
}

func shorts(kind argKind, letters string) map[byte]argKind {
	m := map[byte]argKind{}
	for i := 0; i < len(letters); i++ {
		m[letters[i]] = kind
	}
	return m
}

func merge[K comparable](ms ...map[K]argKind) map[K]argKind {
	out := map[K]argKind{}
	for _, m := range ms {
		for k, v := range m {
			out[k] = v
		}
	}
	return out
}

func longs(kind argKind, names ...string) map[string]argKind {
	m := map[string]argKind{}
	for _, n := range names {
		m[n] = kind
	}
	return m
}

// readOnlySpecs: the programs ReadOnlyCommand runs, and their options. --help and --version are allowed everywhere.
var readOnlySpecs = map[string]cmdSpec{
	"ls": {
		short: merge(shorts(argNone, "aAlhRtrS1dFpisGnogcuXvmxCLHBNQqUfZ"), shorts(argValue, "IwT")),
		long: merge(longs(argNone, "all", "almost-all", "human-readable", "recursive", "reverse", "classify", "directory", "inode",
			"size", "full-time", "group-directories-first", "dereference", "numeric-uid-gid", "no-group", "si", "literal",
			"escape", "quote-name", "ignore-backups", "author", "context"),
			longs(argOptValue, "color", "colour", "hyperlink", "indicator-style", "time-style", "sort", "time", "format", "quoting-style"),
			longs(argValue, "ignore", "hide", "width", "tabsize", "block-size")),
		maxPositional: -1,
	},
	"cat": {
		short:         shorts(argNone, "nbAETvset"),
		long:          longs(argNone, "number", "number-nonblank", "show-all", "show-ends", "show-tabs", "squeeze-blank", "show-nonprinting"),
		maxPositional: -1,
	},
	"head": {
		short:         merge(shorts(argNone, "qvz"), shorts(argValue, "nc")),
		long:          merge(longs(argNone, "quiet", "silent", "verbose", "zero-terminated"), longs(argValue, "lines", "bytes")),
		numeric:       true,
		maxPositional: -1,
	},
	"tail": { // no -f/--follow: it never ends
		short:         merge(shorts(argNone, "qvz"), shorts(argValue, "nc")),
		long:          merge(longs(argNone, "quiet", "silent", "verbose", "zero-terminated"), longs(argValue, "lines", "bytes")),
		numeric:       true,
		maxPositional: -1,
	},
	"wc": { // no --files0-from
		short:         shorts(argNone, "lwcmL"),
		long:          longs(argNone, "lines", "words", "bytes", "chars", "max-line-length"),
		maxPositional: -1,
	},
	"pwd":  {short: shorts(argNone, "LP"), maxPositional: 0},
	"echo": {short: shorts(argNone, "neE"), noPaths: true, maxPositional: -1},
	"grep": { // no -f/--file (patterns from any file), no --exclude-from
		short: merge(shorts(argNone, "rRniIlLcvwxEFGPohHsqazZbTU"), shorts(argValue, "ABCme")),
		long: merge(longs(argNone, "recursive", "dereference-recursive", "line-number", "ignore-case", "no-ignore-case",
			"files-with-matches", "files-without-match", "count", "invert-match", "word-regexp", "line-regexp", "extended-regexp",
			"fixed-strings", "basic-regexp", "perl-regexp", "only-matching", "no-filename", "with-filename", "no-messages", "quiet",
			"silent", "text", "null", "null-data", "byte-offset", "initial-tab", "line-buffered"),
			longs(argOptValue, "color", "colour"),
			longs(argValue, "after-context", "before-context", "context", "max-count", "regexp", "include", "exclude", "exclude-dir",
				"binary-files", "label", "devices", "directories")),
		numeric:       true,
		patternFirst:  true,
		maxPositional: -1,
	},
	"rg": { // no --pre, --hostname-bin, -z/--search-zip (runs decompressors), -f/--file, --ignore-file
		short: merge(shorts(argNone, "niSslcvwxFuLHIoqaUP0.NV"), shorts(argValue, "ABCmegtTrMjd")),
		long: merge(longs(argNone, "line-number", "no-line-number", "ignore-case", "smart-case", "case-sensitive", "files",
			"files-with-matches", "files-without-match", "count", "count-matches", "invert-match", "word-regexp", "line-regexp",
			"fixed-strings", "hidden", "no-ignore", "no-ignore-vcs", "no-ignore-dot", "no-ignore-global", "no-ignore-parent",
			"follow", "with-filename", "no-filename", "heading", "no-heading", "vimgrep", "json", "only-matching", "quiet",
			"text", "multiline", "multiline-dotall", "pcre2", "column", "no-column", "trim", "stats", "null", "type-list",
			"glob-case-insensitive", "no-messages", "no-config", "unrestricted", "byte-offset", "passthru", "no-unicode", "crlf",
			"one-file-system", "binary", "no-binary", "invert-match", "max-columns-preview", "debug", "pretty"),
			longs(argOptValue, "color", "colors"),
			longs(argValue, "after-context", "before-context", "context", "max-count", "regexp", "glob", "iglob", "type",
				"type-not", "type-add", "replace", "max-columns", "max-depth", "max-filesize", "sort", "sortr", "threads",
				"context-separator", "field-match-separator", "field-context-separator", "path-separator", "encoding", "engine")),
		patternFirst:  true,
		maxPositional: -1,
	},
	"which": {short: shorts(argNone, "as"), noPaths: true, maxPositional: -1},
	"file":  {short: shorts(argNone, "biLhkNnrz0"), long: longs(argNone, "brief", "mime", "mime-type", "mime-encoding", "dereference", "no-dereference", "keep-going"), maxPositional: -1},
	"stat":  {short: merge(shorts(argNone, "fLt"), shorts(argValue, "c")), long: merge(longs(argNone, "file-system", "dereference", "terse"), longs(argValue, "format", "printf")), maxPositional: -1},
	"tree":  {short: merge(shorts(argNone, "adfisughDCnpFlxAQNv"), shorts(argValue, "LIP")), long: longs(argNone, "noreport", "dirsfirst", "gitignore", "prune", "matchdirs", "ignore-case"), maxPositional: -1}, // no -o (writes), -R/-H (writes HTML)
	"sort": { // no -o, -T, --compress-program, --files0-from, --random-source
		short: merge(shorts(argNone, "rnufhVbdgiMRszcC"), shorts(argValue, "kt")),
		long: merge(longs(argNone, "reverse", "numeric-sort", "unique", "ignore-case", "human-numeric-sort", "version-sort",
			"ignore-leading-blanks", "dictionary-order", "general-numeric-sort", "ignore-nonprinting", "month-sort", "random-sort",
			"stable", "zero-terminated", "debug"),
			longs(argOptValue, "check"),
			longs(argValue, "key", "field-separator", "sort")),
		maxPositional: -1,
	},
	"uniq": { // at most one positional: uniq IN OUT writes OUT
		short:         merge(shorts(argNone, "cduiDz"), shorts(argValue, "fsw")),
		long:          merge(longs(argNone, "count", "repeated", "unique", "ignore-case", "zero-terminated"), longs(argOptValue, "all-repeated", "group"), longs(argValue, "skip-fields", "skip-chars", "check-chars")),
		maxPositional: 1,
	},
	"diff": { // no --from-file/--to-file/-X
		short: merge(shorts(argNone, "urNqiwbByctsaEZpdTl"), shorts(argValue, "UCxIWS")),
		long: merge(longs(argNone, "recursive", "new-file", "brief", "ignore-case", "ignore-all-space", "ignore-space-change",
			"ignore-blank-lines", "side-by-side", "report-identical-files", "text", "suppress-common-lines", "minimal", "expand-tabs",
			"ignore-tab-expansion", "ignore-trailing-space", "strip-trailing-cr", "show-c-function", "no-dereference", "normal"),
			longs(argOptValue, "unified", "context", "color"),
			longs(argValue, "exclude", "ignore-matching-lines", "width", "label", "show-function-line")),
		maxPositional: -1,
	},
	"basename": {short: merge(shorts(argNone, "az"), shorts(argValue, "s")), long: merge(longs(argNone, "multiple", "zero"), longs(argValue, "suffix")), noPaths: true, maxPositional: -1},
	"dirname":  {short: shorts(argNone, "z"), long: longs(argNone, "zero"), noPaths: true, maxPositional: -1},
	"date": { // no -s/--set, -f/--file; a positional other than +FORMAT sets the clock
		short:         merge(shorts(argNone, "uR"), shorts(argValue, "d"), shorts(argOptValue, "I")),
		long:          merge(longs(argNone, "utc", "universal", "rfc-email", "debug"), longs(argOptValue, "iso-8601"), longs(argValue, "date", "rfc-3339")),
		noPaths:       true,
		maxPositional: 1,
		positional:    func(w string) bool { return strings.HasPrefix(w, "+") },
	},
	"du": { // no --files0-from, -X/--exclude-from
		short: merge(shorts(argNone, "shacbkmxLlPS0D"), shorts(argValue, "dBt")),
		long: merge(longs(argNone, "summarize", "human-readable", "all", "total", "bytes", "apparent-size", "one-file-system",
			"dereference", "count-links", "si", "separate-dirs", "null", "inodes", "no-dereference"),
			longs(argOptValue, "time"),
			longs(argValue, "max-depth", "exclude", "block-size", "threshold", "time-style")),
		maxPositional: -1,
	},
	"df": {
		short:         merge(shorts(argNone, "hHkTilaP"), shorts(argValue, "tBx")),
		long:          merge(longs(argNone, "human-readable", "si", "print-type", "inodes", "local", "all", "portability", "total", "no-sync", "sync"), longs(argOptValue, "output"), longs(argValue, "type", "exclude-type", "block-size")),
		maxPositional: -1,
	},
	"cut": {
		short:         merge(shorts(argNone, "snz"), shorts(argValue, "dfcb")),
		long:          merge(longs(argNone, "only-delimited", "complement", "zero-terminated"), longs(argValue, "delimiter", "fields", "characters", "bytes", "output-delimiter")),
		maxPositional: -1,
	},
	"tr": {short: shorts(argNone, "dscCt"), long: longs(argNone, "delete", "squeeze-repeats", "complement", "truncate-set1"), noPaths: true, maxPositional: 2},
	"nl": {
		short:         merge(shorts(argNone, "p"), shorts(argValue, "bnwsvidfhl")),
		long:          merge(longs(argNone, "no-renumber"), longs(argValue, "body-numbering", "number-format", "number-width", "number-separator", "starting-line-number", "line-increment", "section-delimiter", "footer-numbering", "header-numbering", "join-blank-lines")),
		maxPositional: -1,
	},
}

// gitSpec is the options every read-only git subcommand may take (after the subcommand; options before it, such as
// -c or -C, refuse the command). Not listed, so refused: --output, --ext-diff, --textconv, --filters, --contents,
// --no-index (reads any file), --exec-path, --upload-pack and the like.
var gitSpec = cmdSpec{
	short: merge(shorts(argNone, "pPsbwlcdomtrzeuaqhWRDvF"), shorts(argValue, "nUGLS"), shorts(argPath, "O"), shorts(argOptValue, "MCB")),
	long: merge(longs(argNone, "oneline", "shortstat", "numstat", "name-only", "name-status", "graph", "all", "patch",
		"no-patch", "cached", "staged", "branch", "abbrev-commit", "no-abbrev-commit", "no-color", "follow",
		"reverse", "first-parent", "merges", "no-merges", "summary", "ignore-all-space", "ignore-space-change", "relative-date",
		"topo-order", "date-order", "author-date-order", "left-right", "cherry-pick", "cherry-mark", "no-ext-diff", "no-textconv",
		"show-toplevel", "show-prefix", "show-cdup", "git-dir", "git-common-dir", "is-inside-work-tree", "is-inside-git-dir",
		"is-bare-repository", "absolute-git-dir", "verify", "symbolic-full-name", "tags", "always", "long", "others",
		"exclude-standard", "modified", "deleted", "stage", "full-name", "full-tree", "error-unmatch", "line-porcelain", "numbered",
		"email", "show-signature", "no-renames", "full-index", "binary", "minimal", "patience", "histogram", "raw", "pretty",
		"no-prefix", "ita-invisible-in-index", "exit-code", "quiet", "check", "parents", "children", "boundary", "full-history",
		"simplify-by-decoration", "source", "use-mailmap", "mailmap", "ignored", "directory", "no-empty-directory", "killed",
		"unmerged", "eol", "deduplicate", "contains", "exists", "show-stash", "ahead-behind", "no-ahead-behind", "remotes",
		"no-walk", "dirstat", "compact-summary", "irreversible-delete", "show-name", "show-email", "show-number", "root",
		"incremental", "local", "null", "sq", "not", "verbose", "batch-check", "batch-all-objects",
		"buffer", "unordered", "follow-symlinks", "mode", "sparse", "recurse-submodules", "debug"),
		longs(argOptValue, "decorate", "color", "word-diff", "abbrev", "abbrev-ref", "date", "format", "pretty", "untracked-files",
			"find-renames", "find-copies", "unified", "relative", "diff-merges", "show-current-patch", "batch", "dirstat",
			"submodule", "ignore-submodules", "branches", "remotes", "glob", "column", "ignored", "short", "porcelain",
			"inter-hunk-context", "function-context", "stat", "renames", "break-rewrites"),
		longs(argValue, "max-count", "skip", "since", "after", "until", "before", "author", "committer", "grep", "diff-filter",
			"since-as-filter", "exclude", "encoding", "max-parents", "min-parents", "group", "anchored", "word-diff-regex",
			"diff-algorithm", "stat-width", "stat-name-width", "stat-count", "line-prefix", "src-prefix", "dst-prefix",
			"output-indicator-new", "output-indicator-old", "output-indicator-context", "reference", "match", "candidates",
			"pickaxe-regex", "x-ignore", "ignore-regex", "ignore-matching-lines", "with-tree")),
	numeric:       true,
	maxPositional: -1,
}

// shellWord is a word of a simple command with what the shell would expand in it: an unquoted ~ at its start, an
// unquoted glob character, an unquoted brace.
type shellWord struct {
	text               string
	tilde, glob, brace bool
	// tildeLater: an unquoted ~ after = or : (bash expands it in an assignment-like word).
	tildeLater bool
}

// shellWords splits a stage that approval.Tokens accepted (no expansion, operator or redirection) into words,
// noting what the shell expands unquoted.
func shellWords(stage string) []shellWord {
	var out []shellWord
	var cur shellWord
	var b strings.Builder
	have := false
	var prev rune
	flush := func() {
		if have {
			cur.text = b.String()
			out = append(out, cur)
		}
		cur, have, prev = shellWord{}, false, 0
		b.Reset()
	}
	rs := []rune(stage)
	for i := 0; i < len(rs); i++ {
		c := rs[i]
		switch {
		case c == '\'':
			j := i + 1
			for j < len(rs) && rs[j] != '\'' {
				j++
			}
			if j > len(rs) {
				j = len(rs)
			}
			b.WriteString(string(rs[i+1 : min(j, len(rs))]))
			have, i, prev = true, j, 'q'
		case c == '"':
			j := i + 1
			for ; j < len(rs) && rs[j] != '"'; j++ {
				if rs[j] == '\\' && j+1 < len(rs) && strings.ContainsRune("\"\\", rs[j+1]) {
					j++
				}
				b.WriteRune(rs[j])
			}
			have, i, prev = true, j, 'q'
		case c == '\\':
			if i+1 < len(rs) {
				i++
				b.WriteRune(rs[i])
			}
			have, prev = true, 'q'
		case c == ' ' || c == '\t':
			flush()
		default:
			switch c {
			case '~':
				if !have {
					cur.tilde = true
				} else if prev == '=' || prev == ':' {
					cur.tildeLater = true
				}
			case '*', '?', '[':
				cur.glob = true
			case '{':
				cur.brace = true
			}
			b.WriteRune(c)
			have, prev = true, c
		}
	}
	flush()
	return out
}

// pathCheck says whether a word that names a path may be read (nil: any).
type pathCheck func(w shellWord) bool

// specAllows checks the arguments of one read-only command against its spec. paths, when set, checks every path
// the command would read (positionals and path-valued options).
func specAllows(spec cmdSpec, args []shellWord, paths pathCheck) bool {
	pathOK := func(w shellWord) bool { return paths == nil || paths(w) }
	positionals := 0
	patternSeen := !spec.patternFirst
	endOfOpts := false
	for i := 0; i < len(args); i++ {
		w := args[i]
		a := w.text
		if !endOfOpts && a == "--" {
			endOfOpts = true
			continue
		}
		if !endOfOpts && strings.HasPrefix(a, "--") {
			name, val, hasVal := strings.Cut(a[2:], "=")
			if name == "help" || name == "version" {
				continue
			}
			kind, ok := spec.long[name]
			if !ok {
				return false
			}
			switch kind {
			case argNone:
				if hasVal {
					return false
				}
			case argValue, argPath:
				if !hasVal {
					if i+1 >= len(args) {
						return false
					}
					i++
					val, w = args[i].text, args[i]
				} else {
					w = shellWord{text: val, tilde: strings.HasPrefix(val, "~"), glob: w.glob, brace: w.brace}
				}
				if kind == argPath && !pathOK(w) {
					return false
				}
				if name == "regexp" {
					patternSeen = true
				}
			}
			continue
		}
		if !endOfOpts && len(a) > 1 && a[0] == '-' {
			if spec.numeric && isDigits(a[1:]) {
				continue
			}
			for j := 1; j < len(a); j++ {
				kind, ok := spec.short[a[j]]
				if !ok {
					return false
				}
				if kind == argNone {
					continue
				}
				if kind == argOptValue {
					break // the rest of the cluster is the value
				}
				if a[j] == 'e' && spec.patternFirst {
					patternSeen = true
				}
				var vw shellWord
				if j+1 < len(a) {
					vw = shellWord{text: a[j+1:], glob: w.glob, brace: w.brace}
				} else {
					if i+1 >= len(args) {
						return false
					}
					i++
					vw = args[i]
				}
				if kind == argPath && !pathOK(vw) {
					return false
				}
				break
			}
			continue
		}
		// A positional.
		if !patternSeen {
			patternSeen = true
			continue
		}
		positionals++
		if spec.maxPositional >= 0 && positionals > spec.maxPositional {
			return false
		}
		if spec.positional != nil && !spec.positional(a) {
			return false
		}
		if spec.noPaths {
			continue
		}
		if !pathOK(w) {
			return false
		}
	}
	return true
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// findPredicates are the find tests and actions that only read, with how many arguments each takes. Not listed, so
// refused: -exec, -execdir, -ok, -okdir, -delete, -fprint*, -fls, -newer* with a path outside the project is
// checked as a path.
var findPredicates = map[string]int{
	"-name": 1, "-iname": 1, "-path": 1, "-ipath": 1, "-wholename": 1, "-iwholename": 1, "-regex": 1, "-iregex": 1,
	"-type": 1, "-xtype": 1, "-maxdepth": 1, "-mindepth": 1, "-size": 1, "-mtime": 1, "-mmin": 1, "-atime": 1, "-amin": 1,
	"-ctime": 1, "-cmin": 1, "-perm": 1, "-user": 1, "-group": 1, "-uid": 1, "-gid": 1, "-links": 1, "-inum": 1,
	"-regextype": 1, "-printf": 1, "-lname": 1, "-ilname": 1, "-used": 1,
	"-print": 0, "-print0": 0, "-ls": 0, "-prune": 0, "-empty": 0, "-readable": 0, "-writable": 0, "-executable": 0,
	"-not": 0, "-o": 0, "-a": 0, "-or": 0, "-and": 0, "!": 0, "(": 0, ")": 0, "-true": 0, "-false": 0, "-depth": 0,
	"-mount": 0, "-xdev": 0, "-follow": 0, "-nouser": 0, "-nogroup": 0, "-quit": 0, "-daystart": 0, "-noleaf": 0,
	"-ignore_readdir_race": 0, "-L": 0, "-H": 0, "-P": 0,
}

var findPathPredicates = map[string]bool{"-newer": true, "-anewer": true, "-cnewer": true, "-samefile": true}

func findAllows(args []shellWord, paths pathCheck) bool {
	inExpr := false
	for i := 0; i < len(args); i++ {
		w := args[i]
		a := w.text
		if findPathPredicates[a] || (strings.HasPrefix(a, "-newer") && len(a) == len("-newerXY")) {
			if i+1 >= len(args) || (paths != nil && !paths(args[i+1])) {
				return false
			}
			inExpr, i = true, i+1
			continue
		}
		if n, ok := findPredicates[a]; ok {
			if a != "-L" && a != "-H" && a != "-P" {
				inExpr = true
			}
			if i+n >= len(args) {
				return false
			}
			i += n
			continue
		}
		if strings.HasPrefix(a, "-") || inExpr {
			return false
		}
		// A starting point.
		if paths != nil && !paths(w) {
			return false
		}
	}
	return true
}

// readOnlyWords checks one simple command, already split into words.
func readOnlyWords(words []shellWord, paths pathCheck) bool {
	if len(words) == 0 {
		return false
	}
	prog := path.Base(words[0].text)
	args := words[1:]
	if paths != nil && !expansionsAllowed(args, paths) {
		return false
	}
	switch prog {
	case "git":
		if len(args) == 0 || !readOnlyGit[args[0].text] {
			return false
		}
		return specAllows(gitSpec, args[1:], paths)
	case "find":
		return findAllows(args, paths)
	}
	spec, ok := readOnlySpecs[prog]
	if !ok {
		return false
	}
	return specAllows(spec, args, paths)
}

// expansionsAllowed checks what the shell would expand in any word, an option's value or a pattern included: a
// brace (it can turn one word into a path and a pattern), a ~ after = or :, a glob that could match . or .. (.*), and
// a word with a leading ~ or a glob, which must pass as a path itself.
func expansionsAllowed(args []shellWord, paths pathCheck) bool {
	for _, w := range args {
		if w.brace || w.tildeLater || (w.glob && dotGlob(w.text)) {
			return false
		}
		if (w.glob || w.tilde) && !paths(w) {
			return false
		}
	}
	return true
}

// dotGlob reports a glob with a path segment that starts with a dot and has a glob character: it can match . and
// .. and so reach outside the folder.
func dotGlob(s string) bool {
	for _, seg := range strings.Split(s, "/") {
		if strings.HasPrefix(seg, ".") && strings.ContainsAny(seg, "*?[") {
			return true
		}
	}
	return false
}
