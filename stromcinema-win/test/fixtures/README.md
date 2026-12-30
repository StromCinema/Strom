# Test fixtures

The three Dolby Vision integration-test files are optional and are not distributed
with the public repository. All unit tests remain available without them.
Tests that require the files report an explicit skip if they are absent.

For private development, use your existing authorized copies, either in this
directory (ignored by Git) or in a separate directory indicated by the
environment variable `STROM_DV_FIXTURES_DIR`:

- `dv-p5.mkv`: the original profile 5 regression fixture.
- `dv-p7.mkv`: the original profile 7 MEL regression fixture.
- `dv-p8.mkv`: the original profile 8 regression fixture.

The integration tests require the original fixture characteristics (not
arbitrary files with the same names), compatible FFmpeg and ffprobe on PATH,
and, for profile 7 conversion, dovi_tool on PATH or `STROM_DOVI_TOOL`.
Some process-pause tests additionally require Linux /proc.
Never commit private copies or force-add these files. The storage and posters
integration test generates its own synthetic video and silent audio.
