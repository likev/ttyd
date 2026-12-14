# Future WebTransport & HTTP/3 Support Notes for `ttyd-v2` (`t.iread.fun`)

*Recorded: 2026-12-14*

---

## 1. Current HTTP/3 Status on `t.iread.fun`

- **Transport works:** Caddy (`v2.11.8-0.20261202162220-23ef0d17ecbf`, `quic-go v0.63.0`, `webtransport-go v0.13.0`) listens on `*:443` (UDP), UFW allows port `443` (TCP & UDP) from anywhere, and `curl --http3-only -I https://t.iread.fun` completes a QUIC/TLS 1.3 handshake (`HTTP/3 401`).
- **Browser discovery is missing:** `t.iread.fun` currently returns no `Alt-Svc` header on HTTP/1.1 or HTTP/2 responses and has no DNS `HTTPS` (SVCB) record, so browsers stay on HTTP/2 (TCP).
  - Adding `header Alt-Svc "h3=\":443\"; ma=2592000"` to the `t.iread.fun` block in `/root/caddy/Caddyfile` enables browser HTTP/3 discovery (matching `vm.pplx.io`).

---

## 2. WebSockets over HTTP/3 vs. WebTransport in Browsers

`ttyd` loads its initial page/assets over HTTP and runs all terminal I/O over WebSocket (`/ws`).

### WebSockets over HTTP/3 (RFC 9220)
- **Browser support:** Not shipped in production in any major browser yet.
  - **Chrome / Chromium:** In progress (Chromium issue `40210995`, WPT test infrastructure landing, not enabled in stable).
  - **Firefox:** Not shipped (only WPT sync and Necko plumbing bugs such as Bug `2046740` / `2071358`).
  - **Safari / WebKit:** Not supported.
- **WebSockets over HTTP/2 (RFC 8441):** Supported in Chrome (91+) and Firefox (114+), not Safari. (Requires `GODEBUG=http2xconnect=1` in Caddy.)
- **Caddy support (verified in commit `23ef0d17ecbf`):**
  - `modules/caddyhttp/reverseproxy/reverseproxy.go` (lines 686–705) and `streaming.go` (lines 156–182) already translate incoming HTTP/2 and HTTP/3 Extended `CONNECT` (`:protocol: websocket`) requests into HTTP/1.1 `Upgrade: websocket` requests (with generated `Sec-WebSocket-Key`) to the backend and bridge them via `extendedConnectReadWriteCloser`.
  - **Practical impact:** Even with `Alt-Svc` enabled, current browsers will still run `ttyd`'s `/ws` over TCP until they ship RFC 9220.

### WebTransport over HTTP/3
- **Browser support (Baseline 2026):** Shipped across all major browsers:
  - **Chrome / Edge:** 97+ (desktop & Android)
  - **Firefox:** 114+ (desktop & Android)
  - **Safari (macOS, iOS, iPadOS):** 26.4+ (March 2026)
  - **Opera:** 83+
- WebTransport is the only cross-browser way to run real-time bidirectional `ttyd` traffic over HTTP/3 (QUIC) today.

---

## 3. How Caddy Handles WebTransport

Global `servers { webtransport }` is already enabled in `/root/caddy/Caddyfile`. Verified against Caddy `23ef0d17ecbf` (`modules/caddyhttp/reverseproxy/webtransport_transport.go`):

- **Built-in `reverse_proxy` ("WebTransport passthrough"):**
  - Terminates the client's TLS/QUIC/WebTransport session (`wtServer.Upgrade`), dials a **new** HTTP/3 WebTransport session to the upstream (`dialUpstreamWebTransport`), and pumps streams and datagrams between them (`runWebTransportPump`).
  - **Requires a WebTransport (HTTP/3) upstream:** `transport http { versions 3 }` is mandatory (Caddy returns `502 Bad Gateway` otherwise). Built-in `reverse_proxy` does **not** translate WebTransport into WebSocket or HTTP/1.1.
  - Supports both verified upstream TLS (`tls_server_name t.iread.fun`) and self-signed upstream TLS (`tls_insecure_skip_verify`).
- **Direct termination inside Caddy:**
  - Not built into `reverse_proxy`, but `caddyhttp.Server.WebTransportServer()` is exported, so a custom Caddy Go plugin (via `xcaddy`) can terminate WebTransport directly inside Caddy on port `443` and bridge to `ws://127.0.0.1:7682/ws`.

---

## 4. Architecture for Dual WebSocket + WebTransport Support in `ttyd`

### Wire Protocol & Frontend (`html/`)
- `ttyd`'s protocol (`src/server.h`) is a compact 1-byte-prefixed message format:
  - Client → Server: `INPUT ('0')`, `RESIZE_TERMINAL ('1')`, `PAUSE ('2')`, `RESUME ('3')`, `JSON_DATA ('{')`
  - Server → Client: `OUTPUT ('0')`, `SET_WINDOW_TITLE ('1')`, `SET_PREFERENCES ('2')`
- Over a WebTransport bidirectional stream (which is an unframed byte stream), wrap each message with simple length-prefix framing (e.g., 4-byte uint32 length + payload). Optionally, control/input messages can use a separate stream to avoid head-of-line blocking behind large `OUTPUT` bursts.
- **Frontend fallback flow:**
  1. Check `typeof WebTransport !== 'undefined'`.
  2. Attempt WebTransport connection to `https://<host>/wt`.
  3. On failure (e.g., UDP/443 blocked by corporate firewall or older browser), transparently fall back to `wss://<host>/ws`.

### Backend Options

#### Option A: Standalone Go WebTransport-to-WebSocket Bridge (Recommended)
- Keep `ttyd-v2` unchanged on **TCP `0.0.0.0:7682`** (`/ws`).
- Run a lightweight Go bridge (`quic-go/webtransport-go`) listening on **UDP `:7682`** (`/wt`)—TCP and UDP port namespaces are independent on Linux, so both can share port `7682` without conflict.
- The bridge accepts WebTransport streams, translates framed messages to/from `ws://127.0.0.1:7682/ws`, and forwards auth headers/cookies.
- **TLS cert choices for the Go bridge:**
  - **Reuse Caddy's auto-TLS cert** from `/root/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/t.iread.fun/t.iread.fun.{crt,key}` using `tls.Config.GetCertificate` with file-`mtime` hot-reloading so automatic ~60-day renewals are picked up without restart. Works with verified TLS in Caddy (`tls_server_name t.iread.fun`) or even direct browser connections on `7682/udp` (if opened in UFW).
  - **Or ephemeral self-signed cert** in memory when sitting strictly behind Caddy on loopback (`tls_insecure_skip_verify` in Caddyfile).

#### Option B: Custom Caddy Plugin (`xcaddy`)
- Terminate WebTransport directly inside Caddy using `server.WebTransportServer()` and dial `ws://127.0.0.1:7682/ws`.
- Eliminates the extra Go process, UDP `7682` listener, and cert sharing—at the cost of maintaining a custom Caddy plugin build.

#### Option C: Native C Support Inside `ttyd` (`libwebsockets`)
- Newer `libwebsockets` supports QUIC/HTTP/3/WebTransport (`-DLWS_WITH_HTTP3=ON`), but the system's installed `libwebsockets 4.3.5` (`/usr/include/lws_config.h`) does not have HTTP/3 enabled.
- Requires compiling newer `libwebsockets` from source against a QUIC-capable TLS library (BoringSSL, AWS-LC, wolfSSL, or GnuTLS—not stock OpenSSL), adding TLS configuration to `ttyd`, and extending `src/protocol.c`.

---

## 5. Reference Caddyfile Configuration (Option A)

```caddyfile
t.iread.fun {
	header Alt-Svc "h3=\":443\"; ma=2592000"

	@wt path /wt /wt/*
	handle @wt {
		reverse_proxy https://127.0.0.1:7682 {
			transport http {
				versions 3
				tls_server_name t.iread.fun   # or: tls_insecure_skip_verify
			}
		}
	}

	# ...existing /radar, /music, /code, /downloads routes...

	reverse_proxy http://localhost:7682
}
```
