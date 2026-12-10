# Octo Mods Pack (`octo.mods-pack`)

Example declarative Octo plugin (`octo.plugin/v1`) with no backend process or frontend bundle — it contributes three specialist **Mods** directly through `plugin.json`:

| Mod ID | Name | Base mode | Policy summary |
| --- | --- | --- | --- |
| `reviewer` | Reviewer | `plan` | Read-only (`read`/`search` allowed; `write`/`edit`/`exec` denied; `fetch` asks) with a structured code-review prompt |
| `docs-writer` | Docs writer | `accept_edits` | `write`/`edit` allowed only for `*.md` files at any directory depth; all other writes/edits and `exec` denied |
| `test-fixer` | Test fixer | `default` | `write`/`edit` allowed only for `*_test.*` files at any directory depth; `exec` prompts for confirmation; non-test edits denied |

## How `toolPolicy` precedence works

Octo evaluates `toolPolicy` specificity-first:

1. Path-scoped entries (`paths: ["*.md"]`, `paths: ["*_test.*"]`) beat unscoped entries for the same `toolKind`.
2. Specific `toolKind` entries beat wildcard `"*"` entries.
3. Ties at the same specificity resolve `deny` > `ask` > `allow`.
4. Unmatched calls fall back to `baseMode`.

Patterns without a `/` match both relative paths and basenames, so `*.md` matches `README.md` and `docs/guide.md`, and `*_test.*` matches `pkg/foo_test.go` and `src/util_test.ts`.

## Packaging & installing

```bash
cd examples/plugins/mods-pack
zip -r /tmp/mods-pack.zip plugin.json
```

Upload `/tmp/mods-pack.zip` in **Settings → Plugins** (or `POST /v1/extensions/install?enable=true`). Once enabled, all three modes appear under **Mods** in the composer mode picker.
