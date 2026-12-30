// The open-source components that come with Strøm: shown at /licenses (Settings → Open-source licences) and written
// as licenses\README.txt into the Microsoft Store package by installer/make-msix.cjs.
'use strict';
const LICENSE_README = `Strøm – open-source components and their licences
===================================================

Strøm itself is free. It ships with these programs and libraries, each under its own licence:

  mpv          plays the films           GPL-2.0-or-later / LGPL-2.1-or-later   source: https://github.com/mpv-player/mpv
  FFmpeg       converts video and sound  GPL (the build in this package)         source: https://ffmpeg.org/download.html
  dovi_tool    Dolby Vision conversion   MIT                                     source: https://github.com/quietvoid/dovi_tool
  Electron     the app window            MIT (Chromium: BSD and others)          source: https://github.com/electron/electron
  Node.js      the server                MIT                                     source: https://github.com/nodejs/node
  Express, axios, cors, bonjour-service  MIT
  node-datachannel                     MPL-2.0                                 source: https://github.com/murat-dogan/node-datachannel
  React                                  MIT
  Instrument Sans, Big Shoulders (fonts) SIL Open Font License 1.1

The upstream links identify the projects. Exact licences, copyright and notice files for the shipped builds must
accompany each distribution. The corresponding source for applicable GPL/LGPL components must be made available
in accordance with their licences. Strøm starts mpv and FFmpeg as separate programs.
The SIL Open Font License and font copyright notices are included with the web assets.
Native dependencies and Chromium have additional third-party notices.
`;

module.exports = { LICENSE_README };
