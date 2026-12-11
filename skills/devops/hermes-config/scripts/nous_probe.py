#!/usr/bin/env python3
"""Probe a Nous Portal subscription without touching Hermes config.

Run with the Hermes venv interpreter:
  cd /opt/hermes && /opt/hermes/.venv/bin/python <this file> [vendor/model]

Prints the inference base_url, catalog size + a filtered slice, then runs one
one-message completion (auth alone does not prove the sub serves requests).
"""
import json
import sys

sys.path.insert(0, "/opt/hermes")

from hermes_cli.auth_nous import (  # noqa: E402
    fetch_nous_models,
    resolve_nous_runtime_credentials,
)

FAMILIES = ("claude", "gpt-5", "gemini-3", "deepseek-v4", "hermes-4", "kimi", "glm", "grok", "qwen")

creds = resolve_nous_runtime_credentials()
base = creds["base_url"].rstrip("/")
key = creds["api_key"]
print("base_url:", base)

models = fetch_nous_models(inference_base_url=base, api_key=key)
print("catalog size:", len(models))
for name in sorted(models):
    if any(fam in name for fam in FAMILIES) and not name.endswith(":batch"):
        print("  ", name)

if len(sys.argv) > 1:
    import httpx

    model = sys.argv[1]
    resp = httpx.post(
        f"{base}/chat/completions",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        json={"model": model, "messages": [{"role": "user", "content": "Reply with exactly: PORTAL_OK"}], "max_tokens": 32},
        timeout=90,
    )
    print("completion status:", resp.status_code)
    if resp.status_code != 200:
        print(resp.text[:800])
        raise SystemExit(1)
    body = resp.json()
    print("model:", body.get("model"), "usage:", json.dumps(body.get("usage")))
    print("content:", (body["choices"][0]["message"].get("content") or "")[:200])
