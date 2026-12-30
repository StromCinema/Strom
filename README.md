# Strøm

Free media server for Windows, with apps for Android TV, Samsung (Tizen), LG (webOS), and browser access through Strøm Web.

## Platforms

- Windows
- Android TV
- Samsung (Tizen)
- LG (webOS)
- Strøm Web

## Repository structure

| Folder | Description |
|---|---|
| `stromcinema-win/` | Windows application, Electron, Express server, mpv and settings interface |
| `stromcinema-android/strom-tv/` | React-based interface for Android TV, Samsung Tizen and the Windows shelf |
| `stromcinema-lgapp/stromcinema-react/` | React-based interface for LG webOS |
| `stromcinema-lgapp/StromCinema-webOS/` | Packaged LG webOS application snapshot |
| `tizen-workspace/` | Samsung Tizen application configuration and icon |

## Build and development

Use the current Windows server in `stromcinema-win/`. The former Android-side server is not supported or included. See the [TV app build instructions](stromcinema-android/README.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## License

The original Strøm code is publicly viewable, with copyright retained. See [LICENSE](LICENSE). Third-party code and assets remain under their respective licenses.

## Strøm Cloud

Strøm Cloud is a separately maintained service. Its server-side source code is not included in this repository.

The client-side integrations required to communicate with Strøm Cloud are included.

- Website: https://strom-cloud.stromweb.workers.dev/
- Strøm Web: https://strom-cloud.stromweb.workers.dev/app/
- Privacy policy: https://strom-cloud.stromweb.workers.dev/privacy/

## Local configuration and sensitive files

Private configuration, installation identities, credentials, signing certificates, local databases, user data and development-specific settings must not be committed.

See `.gitignore` for exclusion rules.

## Tests

Run the Windows application and server tests:

```sh
cd stromcinema-win
npm ci
node --test --test-concurrency=1 "test/*.test.cjs"
```

Some integration tests require FFmpeg, ffprobe and/or dovi_tool. Optional private Dolby Vision test media is not part of this repository; see [test fixture instructions](stromcinema-win/test/fixtures/README.md). Missing private fixtures cause explicit test skips.
