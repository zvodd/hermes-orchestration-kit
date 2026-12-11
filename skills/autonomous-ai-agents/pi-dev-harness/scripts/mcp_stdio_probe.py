#!/usr/bin/env python3
"""Probe a stdio MCP server without a harness: prints its tool list.

Usage:
    python3 mcp_stdio_probe.py <command> [args...]
    python3 mcp_stdio_probe.py uv run --locked --directory /path/to/deploy/search shim.py

Exit 0 only when the server answers initialize AND tools/list. Use it before wiring a
server into mcp.json, and again after changing a profile's service list — it is the
cheapest way to see what the model will actually be offered.
"""
import json
import subprocess
import sys


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, bufsize=1)

    def send(obj):
        p.stdin.write(json.dumps(obj) + "\n")
        p.stdin.flush()

    send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
          "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                     "clientInfo": {"name": "probe", "version": "0"}}})
    init = p.stdout.readline()
    print("INIT:", init.strip()[:300])
    send({"jsonrpc": "2.0", "method": "notifications/initialized"})
    send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    line = p.stdout.readline()
    try:
        tools = [t["name"] for t in json.loads(line)["result"]["tools"]]
        print("TOOLS:", tools)
        ok = True
    except Exception as exc:  # noqa: BLE001 - probe: report, do not raise
        print("TOOLS RAW:", line.strip()[:500], exc)
        ok = False
    p.terminate()
    try:
        p.wait(timeout=5)
    except subprocess.TimeoutExpired:
        p.kill()
    err = p.stderr.read()[:500]
    if err:
        print("STDERR:", err)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
