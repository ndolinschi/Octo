# Octo's mark

Eight arms round an open centre, one of them live (UI decision 104).

| File | For |
| --- | --- |
| `octo-mark-light.svg`, `octo-mark-dark.svg` | The mark alone, on a light and on a dark page |
| `octo-app-icon.svg` | The desktop icon (a tile with a margin); `octo-app-icon-square.svg` is full-bleed, for iOS and the web app |
| `social.png` | The picture a link to the repository shows (Settings → General → Social preview) |

After a change to an icon, make the sets again from a 1024 px PNG of it: `pnpm --filter @octo/desktop tauri icon <png>`.
