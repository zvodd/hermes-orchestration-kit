#!/usr/bin/env python3
"""Tiny one-time code form. Binds to 127.0.0.1 and requires a random token in the URL.
A POSTed code is written into the termctl session inbox (typed into the program, then Enter).
Usage: codeform.py <session-id> <cwd> <port>
"""
import html
import http.server
import os
import secrets
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import termctl  # noqa: E402

sid, cwd, port = sys.argv[1], sys.argv[2], int(sys.argv[3])
sdir = termctl.resolve(sid, cwd)
TOKEN = secrets.token_urlsafe(24)
url = f"http://127.0.0.1:{port}/?t={TOKEN}"
open(os.path.join(sdir, "codeform.url"), "w").write(url + "\n")
os.chmod(os.path.join(sdir, "codeform.url"), 0o600)
print("url written to session dir", flush=True)


class H(http.server.BaseHTTPRequestHandler):
    def _ok(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        return q.get("t", [""])[0] == TOKEN

    def _page(self, msg=""):
        body = f"""<html><body style="font-family:sans-serif;max-width:420px;margin:40px auto">
<h3>Claude sign-in code</h3><p>{html.escape(msg)}</p>
<form method="post" action="/?t={TOKEN}"><input name="code" autofocus style="width:100%;padding:8px" autocomplete="off">
<br><br><button style="padding:8px 16px">Send</button></form></body></html>"""
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        if not self._ok():
            self.send_error(403)
            return
        self._page()

    def do_POST(self):
        if not self._ok():
            self.send_error(403)
            return
        n = int(self.headers.get("Content-Length", 0))
        form = urllib.parse.parse_qs(self.rfile.read(n).decode())
        code = form.get("code", [""])[0].strip()
        if not code:
            self._page("empty")
            return
        termctl.send_file(sdir, code + "\r")
        print("code delivered to inbox", flush=True)  # never log the code itself
        self._page("Sent to the session. You can close this tab.")

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
