# Third-party notices and distribution

Strøm uses independently licensed software, fonts and media. Their respective licenses apply; the project's own code license does not override them.

## Software

| Component | License information | Upstream |
|---|---|---|
| Electron | MIT; Chromium and other bundled components have their own notices | https://github.com/electron/electron |
| Node.js | MIT plus bundled component licenses | https://github.com/nodejs/node |
| React, React DOM, Express, Axios, CORS, Bonjour Service, Capacitor | MIT according to the package lockfiles | See each installed package's license |
| node-datachannel | MPL-2.0 according to the package lockfile; bundled native dependencies have their own licenses | https://github.com/murat-dogan/node-datachannel |
| AndroidX / Media3 ExoPlayer | Apache 2.0; check other resolved Android dependencies separately | https://github.com/androidx/media |
| LG webOSTV.js 1.2.13 | Apache 2.0; license in the packaged LG directory | https://webostv.developer.lge.com/ |
| mpv | GPL or LGPL depending on the exact build and linked components | https://github.com/mpv-player/mpv |
| FFmpeg | LGPL or GPL depending on build configuration; this project's installer expects a GPL build | https://ffmpeg.org/legal.html |
| dovi_tool | MIT; bundled dependencies must be checked separately | https://github.com/quietvoid/dovi_tool |

The bundled JavaScript runtime notices are in [third-party/JAVASCRIPT-NOTICES.txt](third-party/JAVASCRIPT-NOTICES.txt) and the platform license directories. Retain the exact dependency license files and build-time third-party notices when creating new bundles. The Android Gradle wrapper JAR includes its Apache 2.0 license in META-INF.

The lockfiles record package versions and some license identifiers. They are not a complete set of attribution or license texts. Preserve original copyright, license and NOTICE files for all shipped dependencies, including native dependencies.

For binary distribution, record exact builds of mpv, FFmpeg and dovi_tool, retain their original notices and verify their licenses and corresponding-source obligations (including sources of applicable linked libraries, patches and build configuration). Generic upstream links alone do not establish compliance. Vendor binaries are not included in this source checkout. Verify the actual installer, portable build, APK, WGT and IPK before distributing them.

## Fonts

Instrument Sans and Big Shoulders Display are under the SIL Open Font License 1.1. The accompanying font notice contains copyright statements from the native font metadata and the license. Check notices against the exact Fontsource packages and any modified font builds before distribution.

- Instrument Sans: https://github.com/Instrument/instrument-sans
- Big Shoulders: https://github.com/xotypeco/big_shoulders
- SIL OFL: https://openfontlicense.org/

## Media

Media assets are not covered by the original Strøm code license. Verify provenance and terms independently before redistribution. This includes demo clips, their audio and artwork, video test fixtures, icons and store graphics. Do not assume a repository's code license covers media in that repository.

Strøm is a player and media server, not a content provider. Users supply their own media and are responsible for rights to that media.

See [demo and test media notices](third-party/MEDIA-NOTICES.md) for the
individual film credits, source links, license versions, remaining asset-specific documentation and the exclusion of private Dolby Vision fixtures.
