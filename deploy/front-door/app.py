#!/usr/bin/env python3
"""talos-edge — one Caddy block, every talos service, no per-service config.

The problem it kills: a manual reverse-proxy entry for every service on the node.
Instead, ONE wildcard block on the existing Caddy (which already holds the
`*.example.com` cert) points here, and this dispatcher decides where a request goes
from its **Host header** alone:

    openhands.example.com   -> Service default/openhands     :8000
    kfindex.example.com     -> Service default/kfindex       :80
    headlamp.example.com    -> Service headlamp/headlamp     :4466
    <anything>.example.com  -> whatever NodePort Service carries that name

Stand up a new Deployment + Service on the node and it answers at
`<name>.example.com` straight away — no Caddy edit, no DNS record, no restart here
(the Service list is re-read from the API every 10 s; a new service appears
without touching anything).

Requests are relayed at the byte level after the request line is rewritten, so
chunked bodies, SSE and WebSocket upgrades (KASM noVNC, OpenHands terminals)
pass through untouched. Backends are addressed by in-cluster DNS, never NodePorts.

stdlib only, mounted from a ConfigMap into python:3.13-slim — nothing to build.
"""

import json
import os
import socket
import ssl
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SA = "/var/run/secrets/kubernetes.io/serviceaccount"
DOMAIN = os.environ.get("EDGE_DOMAIN", "example.com").strip().lower()   # set this to YOUR zone
NS_ORDER = [n.strip() for n in os.environ.get("EDGE_NS_ORDER", "default").split(",") if n.strip()]

CACHE_SECONDS = 10
CONNECT_TIMEOUT = 5     # budget for one connect attempt (was 15, and it also governed recv)
CONNECT_ATTEMPTS = 2    # one retry covers a transient DNAT/conntrack miss
RELAY_TIMEOUT = 300     # idle budget while relaying: SSE streams sit quiet for a long time
DNS_TIMEOUT = 5         # explicit, so a slow resolver is reported as DNS and not as "connect"
HEAD_MAX = 1 << 20  # 1 MiB of response headers is already generous


def _resolve(host: str) -> list[str]:
    """Resolve *host* without mutating process-global socket defaults.

    Never call socket.setdefaulttimeout() inside a threaded server: two
    concurrent calls race on getdefaulttimeout()/setdefaulttimeout() and
    permanently poison every accepted client socket with a 5 s timeout,
    which kills idle WebSocket tunnels at 5.0 s.
    """
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise OSError(f"DNS resolution failed for {host}: {exc}") from exc
    addrs = sorted({str(i[4][0]) for i in infos})
    if not addrs:
        raise OSError(f"DNS returned no addresses for {host}")
    return addrs

_cache = {"at": 0.0, "map": {}}


def _api(path):
    with open(f"{SA}/token") as fh:
        token = fh.read().strip()
    req = urllib.request.Request(
        "https://kubernetes.default.svc" + path,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
    )
    ctx = ssl.create_default_context(cafile=f"{SA}/ca.crt")
    with urllib.request.urlopen(req, context=ctx, timeout=10) as resp:
        return json.loads(resp.read())


# Shared expose/exclude contract (same in servicedash/app.py):
#   talos.<EDGE_DOMAIN>/expose: "false" -> no DNS-name route; "true" overrides the denylist.
EXPOSE_ANN = f"talos.{DOMAIN}/expose"
BACKEND_ANN = f"talos.{DOMAIN}/backend"   # "http"|"https" for the backend hop


def _denied_by_default(name):
    n = name.lower()
    return (
        n in ("talos-edge", "kubernetes", "kube-dns")
        or n.endswith("-tcp")
        or n.startswith("egress-gateway")
    )


def is_exposed(service):
    """True if the Service may get a <name>.example.com route (pure, offline-testable)."""
    meta = service.get("metadata") or {}
    ann = meta.get("annotations") or {}
    flag = str(ann.get(EXPOSE_ANN, "")).strip().lower()
    if flag == "true":
        return True
    if flag == "false":
        return False
    return not _denied_by_default(meta.get("name", ""))


def routes():
    """label -> (fqdn, port) for every Service, refreshed every 10 s."""
    now = time.time()
    if now - _cache["at"] < CACHE_SECONDS and _cache["map"]:
        return _cache["map"]
    try:
        items = _api("/api/v1/services")["items"]
    except Exception:
        return _cache["map"]

    def rank(ns):
        return NS_ORDER.index(ns) if ns in NS_ORDER else len(NS_ORDER)

    m = {}
    for s in sorted(items, key=lambda s: rank(s["metadata"]["namespace"])):
        meta = s["metadata"]
        if not is_exposed(s):
            continue
        name = meta["name"].lower()
        ports = s["spec"].get("ports", [])
        if not ports:
            continue
        chosen = next(
            (p for p in ports if p.get("name") in ("http", "https")), ports[0]
        )
        port = chosen.get("port")
        if not port:
            continue
        ann = (meta.get("annotations") or {})
        # Backends that only speak TLS (KASM's 6901) opt in with an annotation.
        scheme = ann.get(BACKEND_ANN, "").strip().lower()
        if not scheme:
            scheme = "https-insecure" if chosen.get("name") == "https" else "http"
        fqdn = f"{meta['name']}.{meta['namespace']}.svc.cluster.local"
        m[name] = (fqdn, int(port), scheme)
        # tolerate the bare service name in any namespace too
        m.setdefault(name, m[name])
    _cache.update(at=now, map=m)
    return m


def label_for(host_header):
    """'kfindex.example.com:443' -> 'kfindex'; returns None when the host is foreign."""
    host = (host_header or "").split(":")[0].strip().lower().rstrip(".")
    if not host:
        return None
    if host == DOMAIN:
        return ""
    if host.endswith("." + DOMAIN):
        rest = host[: -(len(DOMAIN) + 1)]
        return rest.split(".")[0]  # a.b.example.com -> a
    return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _method(self):
        return self.command.upper()

    def _respond(self, code, body, ctype="text/html; charset=utf-8"):
        raw = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)
        self.close_connection = True

    def _index(self, note=""):
        m = routes()
        links = "".join(
            f'<li><a href="//{n}.{DOMAIN}/">{n}.{DOMAIN}</a></li>' for n in sorted(m)
        )
        return (
            "<!doctype html><meta charset=utf-8><title>talos-edge</title>"
            "<body style='font:14px ui-monospace,monospace;background:#0d1117;color:#e6edf3;padding:24px'>"
            f"<h3>talos-edge</h3><p style='color:#8b949e'>{note or 'services on this node'}</p>"
            f"<ul>{links}</ul></body>"
        )

    def do_GET(self):
        self._handle()

    def do_HEAD(self):
        self._handle()

    def do_POST(self):
        self._handle()

    def do_PUT(self):
        self._handle()

    def do_DELETE(self):
        self._handle()

    def do_PATCH(self):
        self._handle()

    def do_OPTIONS(self):
        self._handle()

    def _handle(self):
        if self.path == "/healthz":
            return self._respond(200, "ok", "text/plain")
        label = label_for(self.headers.get("Host", ""))
        target = routes().get(label) if label else None
        if target is None:
            note = (
                "no service named <code>%s</code>" % label
                if label
                else f"nothing served on the bare {DOMAIN} name"
            )
            return self._respond(404 if label else 200, self._index(note))
        fqdn, port, scheme = target
        self._relay(fqdn, port, scheme)

    def _relay(self, fqdn, port, scheme="http"):
        method = self.command
        upstream = None
        try:
            # Resolve and connect with SEPARATE, explicit budgets, and retry the connect
            # once. socket.create_connection(timeout=...) applies its timeout to EVERY
            # later operation on the socket too, so a single knob was both the connect
            # budget and the relay idle budget — a backend a moment slow to emit a byte
            # raised socket.timeout and got reported as "cannot reach <host>", which is
            # a lie that cost real debugging time. Connect fast, retry once, then RELAX
            # the timeout for the relay.
            addrs = _resolve(fqdn)
            last_exc: Exception | None = None
            for attempt in range(1, CONNECT_ATTEMPTS + 1):
                try:
                    upstream = socket.create_connection((addrs[0], port),
                                                        timeout=CONNECT_TIMEOUT)
                    break
                except OSError as exc:
                    last_exc = exc
                    if attempt == 1:
                        time.sleep(0.15)
                        continue
                    raise
            if upstream is None:  # pragma: no cover - defensive
                raise last_exc or OSError("connect failed")
            upstream.settimeout(RELAY_TIMEOUT)  # idle budget while streaming, not 15 s
            if scheme.startswith("https"):
                ctx = ssl.create_default_context()
                if scheme == "https-insecure":  # self-signed certs are the norm here
                    ctx.check_hostname = False
                    ctx.verify_mode = ssl.CERT_NONE
                upstream = ctx.wrap_socket(upstream, server_hostname=fqdn)
            head = [f"{method} {self.path} HTTP/1.1"]
            for k, v in self.headers.items():
                if k.lower() == "host":
                    continue  # re-added once, preserving the original
                head.append(f"{k}: {v}")
            head.append(f"Host: {self.headers.get('Host', fqdn)}")
            if "X-Forwarded-For" not in self.headers:
                head.append(f"X-Forwarded-For: {self.client_address[0]}")
            if "X-Forwarded-Proto" not in self.headers:
                head.append("X-Forwarded-Proto: https")
            upstream.sendall(("\r\n".join(head) + "\r\n\r\n").encode())

            # request body: exact length, or chunked framing relayed verbatim
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                self._relay_chunked_request(upstream)
            else:
                length = int(self.headers.get("Content-Length") or 0)
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(remaining, 1 << 16))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    upstream.sendall(chunk)

            # response: headers verbatim (101/Upgrade included), then raw bytes
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = upstream.recv(1 << 16)
                if not chunk:
                    break
                buf += chunk
                if len(buf) > HEAD_MAX:
                    break
            head_raw, sep, rest = buf.partition(b"\r\n\r\n")
            lines = head_raw.decode("latin-1").split("\r\n")
            status = 502
            try:
                status = int(lines[0].split(" ")[1])
            except Exception:
                pass
            self.wfile.write(f"HTTP/1.1 {status} {lines[0].split(' ', 2)[-1]}\r\n".encode())
            for ln in lines[1:]:
                if not ln.strip():
                    continue
                name = ln.split(":", 1)[0].strip().lower()
                # We always close after relaying (raw byte relay cannot re-frame
                # keep-alive), but the upstream's headers were forwarded verbatim —
                # including its `Connection: keep-alive`. That is a lie, and it costs
                # real requests: the client pools a connection we are about to close,
                # and Go's transport retries an idempotent GET on a dead pooled
                # connection but NEVER a POST. That is why GETs mostly worked while
                # MCP sessions (all POSTs) failed mid-flight through Caddy.
                # Tell the truth instead. EXCEPT on 101: an upgrade needs its
                # Connection/Upgrade headers intact or WebSockets die.
                if status != 101 and name in ("connection", "keep-alive", "proxy-connection"):
                    continue
                self.wfile.write(ln.encode("latin-1") + b"\r\n")
            if status != 101:
                self.wfile.write(b"Connection: close\r\n")
            self.wfile.write(b"\r\n")
            self.wfile.flush()

            if self.command != "HEAD":
                if sep and rest:
                    self.wfile.write(rest)
                    self.wfile.flush()
                if status == 101:
                    # Bidirectional relay after a protocol upgrade. Without this
                    # pump the tunnel is HALF-DUPLEX: upstream->client works,
                    # client->upstream is never read, so a WebSocket that sends
                    # anything is silently broken (measured on the Cua media
                    # plane: video arrived, every input frame vanished, no acks).
                    # Relax both sockets to 1h so passive/watching streams stay up.
                    self.connection.settimeout(3600)
                    upstream.settimeout(3600)
                    def _pump_client_to_upstream(rfile, sock):
                        try:
                            while True:
                                data = rfile.read1(1 << 16)
                                if not data:
                                    break
                                sock.sendall(data)
                        except Exception:
                            pass
                        finally:
                            try:
                                sock.shutdown(socket.SHUT_WR)
                            except Exception:
                                pass

                    threading.Thread(target=_pump_client_to_upstream,
                                     args=(self.rfile, upstream),
                                     daemon=True).start()
                while True:
                    chunk = upstream.recv(1 << 16)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            self.close_connection = True
        except Exception as exc:
            try:
                self._respond(502, f"talos-edge: cannot reach {fqdn}:{port} — {exc}", "text/plain")
            except Exception:
                pass
        finally:
            if upstream is not None:
                try:
                    upstream.close()
                except Exception:
                    pass

    def _relay_chunked_request(self, upstream):
        while True:
            size_line = self.rfile.readline(1024)
            if not size_line:
                return
            upstream.sendall(size_line)
            try:
                size = int(size_line.split(b";")[0].strip() or b"0", 16)
            except ValueError:
                return
            if size == 0:
                trailer = self.rfile.readline(1024)
                upstream.sendall(trailer)
                return
            remaining = size
            while remaining > 0:
                chunk = self.rfile.read(min(remaining, 1 << 16))
                if not chunk:
                    return
                remaining -= len(chunk)
                upstream.sendall(chunk)
            crlf = self.rfile.readline(2)
            upstream.sendall(crlf)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    print(f"talos-edge on :{port} for *.{DOMAIN}", flush=True)
    ThreadingHTTPServer(("", port), Handler).serve_forever()
