#!/usr/bin/env python3
"""termctl: persistent, turn-based driver for interactive terminal programs.

Each session is a daemon that owns a PTY running the target program, plus a
unix socket for requests. State lives outside any repo:

  $XDG_CONFIG_HOME/termctl/sessions/  (default ~/.config/termctl/sessions/)
    <encoded-cwd>/<session-id>/
      session.lock    daemon pid, socket path, command, cwd
      control.sock    unix socket
      config.json     start parameters
      output.log      raw PTY bytes
      daemon.log      daemon stderr

<encoded-cwd> follows pi's scheme: /opt/x/y -> --opt-x-y--

Run as MCP server (default), or as a CLI for debugging:
  termctl.py serve
  termctl.py start "opencode" [--cwd DIR] [--id ID]
  termctl.py screen | send TEXT | keys ENTER ctrl-c ... | wait | list | stop
"""
import argparse
import datetime
import fcntl
import json
import os
import pty
import re
import shlex
import shutil
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import termios
import threading
import time
import uuid

import pyte

SELF = os.path.abspath(__file__)

KEYS = {
    "enter": "\r", "return": "\r", "tab": "\t", "esc": "\x1b", "escape": "\x1b",
    "backspace": "\x7f", "space": " ", "up": "\x1b[A", "down": "\x1b[B",
    "right": "\x1b[C", "left": "\x1b[D", "home": "\x1b[H", "end": "\x1b[F",
    "pageup": "\x1b[5~", "pagedown": "\x1b[6~", "delete": "\x1b[3~",
    "insert": "\x1b[2~", "f1": "\x1bOP", "f2": "\x1bOQ", "f3": "\x1bOR",
    "f4": "\x1bOS",
}


def key_bytes(k):
    kl = k.lower()
    if kl in KEYS:
        return KEYS[kl]
    m = re.fullmatch(r"ctrl-([a-z])", kl)
    if m:
        return chr(ord(m.group(1)) & 0x1F)
    m = re.fullmatch(r"alt-(.)", kl)
    if m:
        return "\x1b" + m.group(1)
    if len(k) == 1:
        return k
    raise ValueError(f"unknown key {k!r}")


# ---------------------------------------------------------------- paths

def sessions_root():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, "termctl", "sessions")


def encode_cwd(path):
    p = os.path.abspath(path)
    if p.startswith("/"):
        p = p[1:]
    return "--" + p.replace("/", "-") + "--"


def cwd_dir(cwd):
    return os.path.join(sessions_root(), encode_cwd(cwd))


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


# ---------------------------------------------------------------- history

HISTORY_DIR = os.path.join(os.path.dirname(sessions_root()), "history")  # ~/.config/termctl/history
LOG_CAP = 256 * 1024  # keep the last 256 KB of output in history
ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")


def slug(text, n=60):
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:n].rstrip("-") or "session"


def archive(sdir, reason, exit_status):
    """Write <base>.json (meta) and <base>.log (ANSI-stripped, truncated) to history."""
    with open(os.path.join(sdir, "config.json")) as f:
        cfg = json.load(f)
    try:
        started = read_lock(sdir).get("started")
    except (OSError, json.JSONDecodeError):
        started = None
    now = datetime.datetime.now()
    os.makedirs(HISTORY_DIR, exist_ok=True)
    base = f"{now.strftime('%Y%m%d_%H%M%S')}_{slug(cfg['command'])}"
    if os.path.exists(os.path.join(HISTORY_DIR, base + ".json")):
        base += f"-{cfg['id']}"

    try:
        with open(os.path.join(sdir, "output.log"), "rb") as f:
            raw = f.read()
    except OSError:
        raw = b""
    truncated = len(raw) > LOG_CAP
    text = ANSI_RE.sub("", raw[-LOG_CAP:].decode("utf-8", "replace"))
    text = text.replace("\r\n", "\n").replace("\r", "")
    if truncated:
        text = f"[... truncated to last {LOG_CAP // 1024} KB ...]\n" + text

    meta = {
        "id": cfg["id"],
        "command": cfg["command"],
        "cwd": cfg["cwd"],
        "started": started,
        "ended": now.isoformat(timespec="seconds"),
        "reason": reason,
        "exit_status": exit_status,
        "log_truncated": truncated,
        "log_bytes": len(raw),
    }
    with open(os.path.join(HISTORY_DIR, base + ".json"), "w") as f:
        json.dump(meta, f, indent=2)
    with open(os.path.join(HISTORY_DIR, base + ".log"), "w") as f:
        f.write(text)
    return os.path.join(HISTORY_DIR, base + ".json")


# ---------------------------------------------------------------- daemon

class Daemon:
    def __init__(self, sdir, on_exit=None):
        self.sdir = sdir
        self.on_exit = on_exit
        with open(os.path.join(sdir, "config.json")) as f:
            self.cfg = json.load(f)
        self.rows, self.cols = self.cfg["rows"], self.cfg["cols"]
        self.screen = pyte.Screen(self.cols, self.rows)
        self.stream = pyte.ByteStream(self.screen)
        self.lock = threading.Lock()
        self.last_output = time.monotonic()
        self.exited = False
        self.exit_status = None
        self.stop_requested = False
        self.log = open(os.path.join(sdir, "output.log"), "ab")
        self.subs = []  # attached client sockets
        self.subs_lock = threading.Lock()
        argv = shlex.split(self.cfg["command"])
        self.pid, self.fd = pty.fork()
        if self.pid == 0:  # child
            try:
                os.chdir(self.cfg["cwd"])
                env = dict(os.environ, TERM="xterm-256color",
                           COLUMNS=str(self.cols), LINES=str(self.rows))
                os.execvpe(argv[0], argv, env)
            except Exception as e:  # noqa: BLE001
                os.write(2, f"termctl: exec failed: {e}\n".encode())
                os._exit(127)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ,
                    struct.pack("HHHH", self.rows, self.cols, 0, 0))
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self):
        while True:
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                data = b""
            if not data:
                break
            self.log.write(data)
            self.log.flush()
            with self.subs_lock:
                with self.lock:
                    self.stream.feed(data)
                    self.last_output = time.monotonic()
                for s in list(self.subs):
                    try:
                        s.sendall(data)
                    except OSError:
                        self.subs.remove(s)
        try:
            _, st = os.waitpid(self.pid, 0)
            self.exit_status = os.waitstatus_to_exitcode(st)
        except ChildProcessError:
            pass
        with self.lock:
            self.exited = True
            self.last_output = time.monotonic()
        if self.on_exit:
            self.on_exit()

    def repaint(self):
        """Bytes that redraw the current screen for a newly attached client."""
        with self.lock:
            rows = [line.rstrip() for line in self.screen.display]
            cx, cy = self.screen.cursor.x, self.screen.cursor.y
        return f"\x1b[H\x1b[2J{chr(10).join(r.replace(chr(10), '') for r in rows)}\x1b[{cy + 1};{cx + 1}H".replace(chr(10), "\r\n").encode()

    def snapshot(self):
        with self.lock:
            lines = [line.rstrip() for line in self.screen.display]
            while lines and not lines[-1]:
                lines.pop()
            return {
                "screen": "\n".join(lines),
                "rows": self.rows,
                "cols": self.cols,
                "cursor": {"row": self.screen.cursor.y, "col": self.screen.cursor.x},
                "running": not self.exited,
                "exit_status": self.exit_status,
            }

    def write(self, data):
        if not self.exited:
            os.write(self.fd, data.encode())
        with self.lock:
            self.last_output = time.monotonic()  # input counts as activity

    def wait_quiet(self, quiet_ms, timeout):
        """Block until no output for quiet_ms. Returns True if timed out."""
        deadline = time.monotonic() + timeout
        while True:
            with self.lock:
                idle_ms = (time.monotonic() - self.last_output) * 1000
            if idle_ms >= quiet_ms or self.exited:
                return False
            if time.monotonic() >= deadline:
                return True
            time.sleep(0.05)

    def settle(self, req):
        quiet = int(req.get("quiet_ms", 600))
        timeout = float(req.get("timeout_s", 20))
        timed_out = self.wait_quiet(quiet, timeout)
        snap = self.snapshot()
        snap["timed_out"] = timed_out
        return snap

    def dispatch(self, req, shutdown):
        action = req.get("action")
        if action == "status":
            return self.snapshot()
        if action == "send":
            self.write(req.get("text", ""))
            return self.settle(req)
        if action == "keys":
            self.write("".join(key_bytes(k) for k in req.get("keys", [])))
            return self.settle(req)
        if action == "wait":
            return self.settle(req)
        if action == "stop":
            self.stop_requested = True
            if not self.exited:
                try:
                    os.kill(self.pid, signal.SIGHUP)
                except ProcessLookupError:
                    pass
            shutdown()
            return {"stopped": True}
        return {"error": f"unknown action {action!r}"}


def run_daemon(sdir):
    srv_holder = {}

    def shutdown():
        if "srv" in srv_holder and not srv_holder.get("down"):
            srv_holder["down"] = True
            threading.Thread(target=srv_holder["srv"].shutdown, daemon=True).start()

    # Child exit also tears the session down, so the dead program is archived.
    d = Daemon(sdir, on_exit=shutdown)
    sock_path = os.path.join(sdir, "control.sock")
    if os.path.exists(sock_path):
        os.unlink(sock_path)

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            line = self.rfile.readline()
            try:
                resp = d.dispatch(json.loads(line), shutdown)
            except Exception as e:  # noqa: BLE001
                resp = {"error": str(e)}
            self.wfile.write((json.dumps(resp) + "\n").encode())

    srv = socketserver.ThreadingUnixStreamServer(sock_path, Handler)
    srv_holder["srv"] = srv
    attach_path = os.path.join(sdir, "attach.sock")
    if os.path.exists(attach_path):
        os.unlink(attach_path)
    with open(os.path.join(sdir, "session.lock.tmp"), "w") as f:
        json.dump({
            "pid": os.getpid(),
            "child_pid": d.pid,
            "socket": sock_path,
            "attach_socket": attach_path,
            "command": d.cfg["command"],
            "cwd": d.cfg["cwd"],
            "id": d.cfg["id"],
            "started": datetime.datetime.now().isoformat(timespec="seconds"),
        }, f, indent=2)
    os.replace(os.path.join(sdir, "session.lock.tmp"), os.path.join(sdir, "session.lock"))

    class AttachHandler(socketserver.BaseRequestHandler):
        def handle(self):
            conn = self.request
            with d.subs_lock:
                conn.sendall(d.repaint())
                d.subs.append(conn)
            try:
                while True:
                    data = conn.recv(4096)
                    if not data:
                        break
                    if not d.exited:
                        os.write(d.fd, data)
            except OSError:
                pass
            finally:
                with d.subs_lock:
                    if conn in d.subs:
                        d.subs.remove(conn)

    attach_srv = socketserver.ThreadingUnixStreamServer(attach_path, AttachHandler)
    threading.Thread(target=attach_srv.serve_forever, daemon=True).start()

    # Inbox: anything written to <sdir>/inbox is typed into the program, then removed.
    # Lets a human feed input from their own shell without it passing through chat.
    inbox = os.path.join(sdir, "inbox")

    def watch_inbox():
        while not d.exited:
            if os.path.exists(inbox):
                try:
                    with open(inbox, "rb") as f:
                        data = f.read()
                    os.unlink(inbox)
                    if data:
                        d.write(data.decode("utf-8", "replace"))
                except OSError:
                    pass
            time.sleep(0.2)

    threading.Thread(target=watch_inbox, daemon=True).start()

    try:
        srv.serve_forever()
    finally:
        reason = "stopped" if d.stop_requested else "exited"
        if not d.exited:
            try:
                os.kill(d.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            d.log.flush()
        srv.server_close()
        try:
            time.sleep(0.2)  # let the reader thread drain the last bytes
            archive(sdir, reason, d.exit_status)
        except Exception as e:  # noqa: BLE001
            print(f"termctl: archive failed: {e}", file=sys.stderr)
        shutil.rmtree(sdir, ignore_errors=True)
        try:  # drop the cwd bucket once its last session is gone
            os.rmdir(os.path.dirname(sdir))
        except OSError:
            pass


# ---------------------------------------------------------------- client

def read_lock(sdir):
    with open(os.path.join(sdir, "session.lock")) as f:
        return json.load(f)


def request(sdir, req, timeout=60):
    lock = read_lock(sdir)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.connect(lock["socket"])
    s.sendall((json.dumps(req) + "\n").encode())
    buf = b""
    while not buf.endswith(b"\n"):
        chunk = s.recv(65536)
        if not chunk:
            break
        buf += chunk
    s.close()
    return json.loads(buf)


def live_sessions(cwd=None):
    """Return [(sdir, lock)] for live sessions under cwd (or all cwds if None)."""
    root = sessions_root()
    if cwd is not None:
        dirs = [cwd_dir(cwd)]
    else:
        dirs = [os.path.join(root, d) for d in os.listdir(root)] if os.path.isdir(root) else []
    out = []
    for cd in dirs:
        if not os.path.isdir(cd):
            continue
        for sid in os.listdir(cd):
            sdir = os.path.join(cd, sid)
            try:
                lock = read_lock(sdir)
            except (OSError, json.JSONDecodeError):
                continue
            if pid_alive(lock["pid"]) and os.path.exists(lock["socket"]):
                out.append((sdir, lock))
            else:  # stale
                shutil.rmtree(sdir, ignore_errors=True)
    return out


def describe_live(cwd=None):
    """Human-readable list of live sessions, for error messages."""
    rows = list_sessions(None if cwd == "all" else (cwd or os.getcwd()))
    where = f"under {cwd or os.getcwd()}" if cwd != "all" else "in all cwds"
    if not rows:
        return f"live sessions {where}: none (root {sessions_root()})"
    lines = [f"live sessions {where}:"]
    lines += [f"  {r['id']}  pid={r['pid']}  {r['command']}  ({r['cwd']})" for r in rows]
    return "\n".join(lines)


def resolve(session="", cwd=None):
    """Find a session dir by id (any cwd), or the single live session in cwd."""
    if session:
        matches = [(s, l) for s, l in live_sessions() if l["id"] == session]
        if not matches:
            raise SystemExit(f"no live session with id {session!r}\n" + describe_live(cwd))
        if cwd:
            for s, l in matches:
                if os.path.abspath(cwd) == l["cwd"]:
                    return s
        return matches[0][0]
    found = live_sessions(cwd or os.getcwd())
    if not found:
        raise SystemExit(f"no live sessions for cwd {cwd or os.getcwd()}\n" + describe_live(cwd))
    if len(found) > 1:
        ids = ", ".join(l["id"] for _, l in found)
        raise SystemExit(f"several sessions here, pass session id: {ids}")
    return found[0][0]


def attach(session="", cwd=None):
    """Connect this terminal to a live session. Ctrl-] detaches."""
    sdir = resolve(session, cwd)
    lock = read_lock(sdir)
    if "attach_socket" not in lock:
        raise SystemExit("session predates attach support; restart it")
    fd = sys.stdin.fileno()
    if not os.isatty(fd):
        raise SystemExit("attach needs an interactive terminal (run it in your own shell)")
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(lock["attach_socket"])
    import select
    import tty
    old = termios.tcgetattr(fd)
    sys.stderr.write(f"attached to {lock['id']} (detach: Ctrl-])\r\n")
    sys.stderr.flush()
    tty.setraw(fd)
    try:
        while True:
            r, _, _ = select.select([fd, s], [], [])
            if fd in r:
                data = os.read(fd, 1024)
                if not data or b"\x1d" in data:
                    break
                s.sendall(data)
            if s in r:
                data = s.recv(65536)
                if not data:
                    break
                os.write(1, data)
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old)
        s.close()
        sys.stderr.write("\r\n[detached]\n")


def send_file(sdir, text):
    """Drop text into the session inbox; the daemon types it into the program."""
    tmp = os.path.join(sdir, "inbox.tmp")
    with open(tmp, "w") as f:
        f.write(text)
    os.replace(tmp, os.path.join(sdir, "inbox"))


def start(command, cwd=None, rows=40, cols=120, sid=None):
    cwd = os.path.abspath(cwd or os.getcwd())
    sid = sid or uuid.uuid4().hex[:8]
    sdir = os.path.join(cwd_dir(cwd), sid)
    if os.path.exists(sdir):
        raise SystemExit(f"session id {sid!r} already exists in {cwd}")
    os.makedirs(sdir)
    with open(os.path.join(sdir, "config.json"), "w") as f:
        json.dump({"command": command, "cwd": cwd, "rows": rows, "cols": cols, "id": sid}, f)
    errlog = open(os.path.join(sdir, "daemon.log"), "w")
    subprocess.Popen([sys.executable, SELF, "_daemon", sdir], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=errlog, stderr=errlog, close_fds=True)
    for _ in range(100):
        if os.path.exists(os.path.join(sdir, "session.lock")):
            try:
                snap = request(sdir, {"action": "status"})
                snap["id"] = sid
                snap["cwd"] = cwd
                return snap
            except OSError:
                pass
        time.sleep(0.1)
    # The session may have exited and been archived before we could read it.
    if os.path.exists(os.path.join(sdir, "daemon.log")):
        with open(os.path.join(sdir, "daemon.log")) as f:
            raise SystemExit(f"daemon failed to start:\n{f.read()}")
    raise SystemExit(f"session {sid} ended before it could be read; see {HISTORY_DIR}")


def list_sessions(cwd=None):
    return [{"id": l["id"], "cwd": l["cwd"], "command": l["command"], "pid": l["pid"],
             "started": l["started"]} for _, l in live_sessions(cwd)]


# ---------------------------------------------------------------- MCP server

def serve_mcp():
    from mcp.server.mcpserver import MCPServer as FastMCP

    mcp = FastMCP("termctl")

    def call(action, session="", cwd="", **kw):
        sdir = resolve(session, cwd or None)
        snap = request(sdir, {"action": action, **kw},
                       timeout=float(kw.get("timeout_s", 20)) + 15)
        snap["id"] = read_lock(sdir)["id"]
        return snap

    @mcp.tool()
    def term_start(command: str, cwd: str = "", rows: int = 40, cols: int = 120,
                   session_id: str = "") -> dict:
        """Start an interactive program in a PTY and return its first screen.
        command: the shell-style command line (e.g. "opencode"). cwd: working dir
        (defaults to the server's cwd); sessions are scoped to this dir."""
        return start(command, cwd or None, rows, cols, session_id or None)

    @mcp.tool()
    def term_screen(session: str = "", cwd: str = "") -> dict:
        """Snapshot the current screen as text, with cursor position."""
        return call("status", session, cwd)

    @mcp.tool()
    def term_send(text: str, session: str = "", cwd: str = "", quiet_ms: int = 600,
                  timeout_s: float = 20) -> dict:
        """Type text (no Enter added), then wait for the screen to be quiet for
        quiet_ms, then return the screen. Use term_keys for Enter/Ctrl/arrows."""
        return call("send", session, cwd, text=text, quiet_ms=quiet_ms, timeout_s=timeout_s)

    @mcp.tool()
    def term_keys(keys: list[str], session: str = "", cwd: str = "", quiet_ms: int = 600,
                  timeout_s: float = 20) -> dict:
        """Press named keys in order, then settle and return the screen.
        Names: enter, tab, esc, backspace, space, up, down, left, right, home, end,
        pageup, pagedown, delete, f1-f4, ctrl-<letter>, alt-<char>, or a single char."""
        return call("keys", session, cwd, keys=keys, quiet_ms=quiet_ms, timeout_s=timeout_s)

    @mcp.tool()
    def term_wait(session: str = "", cwd: str = "", quiet_ms: int = 800,
                  timeout_s: float = 30) -> dict:
        """Wait until the screen has been quiet for quiet_ms (or timeout), then
        return the screen. Use to check in on a long-running turn."""
        return call("wait", session, cwd, quiet_ms=quiet_ms, timeout_s=timeout_s)

    @mcp.tool()
    def term_list(cwd: str = "") -> list:
        """List live sessions for cwd (or all sessions if cwd is "all")."""
        return list_sessions(None if cwd == "all" else (cwd or os.getcwd()))

    @mcp.tool()
    def term_stop(session: str = "", cwd: str = "") -> dict:
        """Kill the program and tear down the session."""
        sdir = resolve(session, cwd or None)
        return request(sdir, {"action": "stop"})

    mcp.run()


# ---------------------------------------------------------------- CLI

def _print_snap(snap):
    if "error" in snap:
        raise SystemExit(snap["error"])
    print(snap.get("screen", ""))
    c = snap.get("cursor", {})
    state = "running" if snap.get("running") else f"exited({snap.get('exit_status')})"
    extra = " TIMED-OUT" if snap.get("timed_out") else ""
    print(f"-- [{snap.get('id', '')}] {state} cursor=({c.get('row')},{c.get('col')}){extra}")


def main(argv=None):
    if argv is None:
        argv = sys.argv[1:]
    if argv and argv[0] == "_daemon":
        run_daemon(argv[1])
        return
    if not argv or argv[0] == "serve":
        serve_mcp()
        return

    p = argparse.ArgumentParser(prog="termctl")
    p.add_argument("--list", action="store_true",
                   help="list live sessions under --cwd (default: current dir) and exit")
    p.add_argument("--cwd", dest="top_cwd", help=argparse.SUPPRESS)
    sub = p.add_subparsers(dest="cmd")
    s = sub.add_parser("start"); s.add_argument("command"); s.add_argument("--cwd")
    s.add_argument("--id", dest="sid"); s.add_argument("--rows", type=int, default=40)
    s.add_argument("--cols", type=int, default=120)
    for name in ("screen", "wait", "stop"):
        x = sub.add_parser(name); x.add_argument("--session", default=""); x.add_argument("--cwd")
    x = sub.add_parser("send"); x.add_argument("text"); x.add_argument("--session", default="")
    x.add_argument("--cwd")
    x = sub.add_parser("keys"); x.add_argument("keys", nargs="+"); x.add_argument("--session", default="")
    x.add_argument("--cwd")
    x = sub.add_parser("list"); x.add_argument("--cwd")
    x = sub.add_parser("attach"); x.add_argument("--session", default=""); x.add_argument("--cwd")
    x = sub.add_parser("inbox"); x.add_argument("--session", default=""); x.add_argument("--cwd")
    x.add_argument("--text", help="text to type; omit to read it from stdin")
    x.add_argument("--enter", action="store_true", help="press Enter after the text")
    a = p.parse_args(argv)
    if a.list or a.cmd is None:
        print(describe_live(a.top_cwd or os.getcwd()))
        return
    if a.cmd == "start":
        _print_snap(start(a.command, a.cwd, a.rows, a.cols, a.sid))
    elif a.cmd == "list":
        for row in list_sessions(a.cwd or os.getcwd()):
            print(json.dumps(row))
    elif a.cmd == "stop":
        print(request(resolve(a.session, a.cwd), {"action": "stop"}))
    elif a.cmd == "attach":
        attach(a.session, a.cwd)
    elif a.cmd == "inbox":
        sdir = resolve(a.session, a.cwd)
        text = a.text if a.text is not None else sys.stdin.read()
        if a.enter:
            text += "\r"
        send_file(sdir, text)
        print(f"queued {len(text)} chars into {read_lock(sdir)['id']}")
    else:
        sdir = resolve(a.session, a.cwd)
        req = {"screen": {"action": "status"}, "wait": {"action": "wait"},
               "send": {"action": "send", "text": getattr(a, "text", "")},
               "keys": {"action": "keys", "keys": getattr(a, "keys", [])}}[a.cmd]
        snap = request(sdir, req, timeout=50)
        snap["id"] = read_lock(sdir)["id"]
        _print_snap(snap)


if __name__ == "__main__":
    main()
