# Strøm TV – Android TV and Samsung Tizen

The TV application connects to the current Strøm Windows media server. Configure media folders and metadata on that server; do not install or copy legacy server components.

## Build Android TV

From the repository root:

```sh
cd stromcinema-android/strom-tv
npm ci
npm run sync
npm run open
```

Use Android Studio and the SDK versions declared by the Gradle project. Keep release-signing credentials and local Android configuration outside Git.

## Build Samsung Tizen

From the same frontend folder:

```sh
npm run build:tizen
```

Use the local Tizen SDK, the application configuration in `tizen-workspace/`, and your own signing credentials to package and deploy. Do not commit generated signing files.

## LG webOS

The LG frontend is maintained in `stromcinema-lgapp/stromcinema-react/`:

```sh
cd stromcinema-lgapp/stromcinema-react
npm ci
npm run build:lg
```

Package the output with the webOS SDK and the configuration in `stromcinema-lgapp/StromCinema-webOS/`.

## Connecting

Use the current Strøm server on your local network. The app can discover it or accept a manually entered server address. If your server is too old for the TV app, update the Windows application.

For licenses and distribution requirements, see [third-party notices](../THIRD_PARTY_NOTICES.md).
