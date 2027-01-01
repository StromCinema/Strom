# Strøm

**One library. Multiple platforms. One cinema.**

A free personal media server and player for Windows, with clients for Android TV, Samsung Tizen, LG webOS and Strøm Web. Built for your own movies and TV series, at home or with approved remote access.

[Website](https://strom-cloud.stromweb.workers.dev/) · [Strøm Web](https://strom-cloud.stromweb.workers.dev/app/) · [Security & privacy](#strøm-cloud--security--privacy) · [Privacy policy](https://strom-cloud.stromweb.workers.dev/privacy/)

![Strøm Fan view with an example movie library](docs/images/strom-fan.jpg)

## Your library, your way

| Shelf view | Grid view |
| --- | --- |
| ![Strøm Shelf view](docs/images/strom-shelf.jpg) | ![Strøm Grid view](docs/images/strom-grid.jpg) |
| Browse your collection like a physical media shelf. | See more of your collection at a glance. |

*The images use illustrative movie artwork to demonstrate the interface. Strøm is a personal media player and server, not a content provider.*

- **At home:** use your Windows PC as a player, media server, or both, and access your library from compatible TV clients on your trusted home network.
- **Away from home:** optional Strøm Cloud enables Strøm Web and library sharing with approved friends.
- **Try it first:** explore the built-in demo before setting up your own media folders.

## Strøm Cloud — security & privacy

**Your media library is hosted on your computer. Remote playback uses a direct, encrypted connection between your server and an approved friend or browser. Strøm Cloud is not a media hosting or streaming relay service.**

### How it works

```mermaid
flowchart TD
    C["Strøm Cloud · Cloudflare Workers"]
    A["Your Strøm server · Windows PC"]
    B["Approved friend or Strøm Web browser"]
    A <-->|HTTPS / WSS · signalling| C
    B <-->|HTTPS / WSS · signalling| C
    A <-->|Direct encrypted WebRTC · media| B
```

- **Registration:** each installation receives an ID and a separate secret. The ID identifies the server and is not a password. The Windows application uses Electron's system-backed encryption to protect the saved secret when available; the standalone Node server can store it unencrypted.
- **Signalling:** Strøm Cloud helps peers find each other and negotiate a direct connection. Registered servers authenticate to the service and normally send a heartbeat every six hours.
- **Sharing:** friends must be approved by the owner. Access is restricted to the library categories that the owner shares, and the server checks permissions on requests.
- **Strøm Web:** the owner approves a browser by comparing a pairing code. The browser uses its own cryptographic key to sign connection offers. Access can be time-limited (24 hours) or revoked.
- **Transport:** WebRTC data channels use DTLS encryption. There is no TURN media relay in the current implementation; if a direct connection cannot be established, remote playback may be unavailable.

### Network access and router ports

| Port / protocol | Purpose |
|---|---|
| TCP 5000 (default) | Local media server. **Do not forward this port to the internet.** |
| TCP 443 (outbound) | HTTPS / secure WebSocket communication with Strøm Cloud. |
| UDP 3478 / 19302 (outbound) | Cloudflare and Google STUN services, used to discover network addresses for direct connections. |
| UDP 46100–46109 (default) | Configurable port range for direct connections. Optional UPnP can map these ports on a compatible router. |

UPnP is used to request the UDP mappings, not to expose the local HTTP server. The server attempts to remove its mappings when port forwarding is disabled or the server shuts down normally. Router behaviour, NAT and carrier-grade NAT (CGNAT) can affect connectivity. Opening ports increases network exposure; leave automatic forwarding disabled if you do not need it. Never place the server in a router DMZ.

### Frequently asked questions

**Can someone access my library if they know my Strøm ID?**  
Not through the intended sharing flow. An installation ID alone is not an access credential. The owner must grant access, and the server enforces the applicable permissions.

**Does Cloudflare receive my films?**  
Media is transferred directly to the approved peer, rather than routed through Strøm Cloud. The cloud service handles registration, connection signalling and related service requests. This does not mean that no information leaves your network: network addresses and connection metadata are involved, and Cloudflare and other service providers may process them. When using the shared TMDB service, movie title and year queries may be sent through Strøm Cloud; using your own TMDB key sends those requests directly to TMDB.

**Can I use Strøm without the cloud?**  
Yes. In the current Windows settings, clear the Strøm cloud address and save to disable cloud registration, Strøm Web, remote sharing and shared TMDB access. You can also disable automatic router port forwarding separately. Local playback and TV apps remain available on your trusted home network. If you want new TMDB metadata with Cloud disabled, use your own TMDB API key. New installations start with Cloud and automatic port forwarding disabled. During first setup, you can choose remote access and optionally UPnP; enable or disable them later under Settings → Strøm Cloud. Existing installations retain their saved settings.

**Is Strøm safe for family and friend sharing?**  
Strøm uses authenticated signalling, encrypted peer-to-peer transport, local approval and server-side permission checks. These are designed to support ordinary sharing among trusted people. No internet-connected software is risk-free: bugs, compromised devices or services, abused credentials, and denial-of-service remain possible. The signalling service is part of the trust model. Approved recipients can also record or copy media they receive. Strøm has not been independently security-certified or penetration-tested. Keep the software updated, use a trusted home network (local HTTP access is not individually authenticated or encrypted), and only share media you are entitled to share.

The Strøm Cloud backend is separately maintained and its server-side source code is not included in this repository. The Windows client/server integrations, sharing permissions and P2P implementation are included for inspection. This description is based on the client/server implementation in this repository; it is not an independent audit of the live cloud deployment.

- [Strøm website](https://strom-cloud.stromweb.workers.dev/)
- [Strøm Web](https://strom-cloud.stromweb.workers.dev/app/)
- [Privacy policy](https://strom-cloud.stromweb.workers.dev/privacy/)
- [WebRTC security architecture (RFC 8827)](https://www.rfc-editor.org/rfc/rfc8827.html)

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
