# Strøm

Free media server for Windows, with apps for Android TV, Samsung (Tizen), LG (webOS), a browser app (Strøm Web) and Strøm Cloud.

## Folders

| Folder | What it is | On the PC |
|---|---|---|
| `stromcinema-win/` | Windows app: Electron + Express server, mpv, settings page | `stromcinema-win/` |
| `stromcinema-android/strom-tv/` | React shelf for Android TV, Samsung (Tizen) and the Windows shelf | `stromcinema-android/strom-tv/` |
| `stromcinema-lgapp/stromcinema-react/` | LG (webOS) copy of the shelf | `stromcinema-lgapp/stromcinema-react/` |
| `stromcinema-cloud/` | Strøm Cloud (Cloudflare Worker), the website and Strøm Web | your cloud folder |
| `tizen-workspace/` | Samsung `config.xml` and icon (the build is copied here to make the .wgt) | `tizen-workspace/` |
| `stromcinema-android/server-old/` | Old server code, kept for reference | |

## Never in git

See `.gitignore`: `wrangler.toml`, `.wrangler/`, signing certificates (`*.p12`), `strom-identity.json`, `strom-config.json`, `plexus-config.json`, `local.properties`, user data (`data/`), `node_modules/` and build output (`dist/`, `release/`, `*.apk`, `*.wgt`, `*.ipk`).

## Tests

```
cd stromcinema-win
node --test "test/*.test.cjs"
```

```
cd stromcinema-cloud
node --test "test/*.test.*"
```
