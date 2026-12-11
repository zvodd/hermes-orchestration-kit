# How these files were scrubbed

The skills in this kit are real working notes from a live install. Before they
were published, every text file was passed through a replacement pass. The
method is recorded here so you can repeat it if you fork the kit with your own
skills (and so you know what was deliberately changed).

## Replacements applied

**Identity and hosts**

| pattern | replacement |
|---|---|
| personal domains, bot handles, chat ids | `example.com`, `@your_bot`, `<CHAT_ID>` |
| forge / gateway URLs | `git.example.com`, `llm.example.com` |
| forge user names | `agent`, `piagent` |
| LAN addresses and node names | `<LAN>.<x>`, `<NODE_IP>`, `<node>` |
| SSH ports | `<ssh_port>` |
| storage / hypervisor product names | `<storage>`, `the host` |

**Filesystem**

| pattern | replacement |
|---|---|
| the install's home dir | `$HERMES_HOME` |
| the user's project home | `$HOME` |

**Projects and models**

Real project directories and their codenames were replaced with neutral
`proj_<kind>` names (`proj_game`, `proj_emu`, `proj_web`, `proj_index`, …).
Private model aliases were replaced with placeholders — `fast-model`,
`alt-model`, `zen-free-model`, `vendor/model-x`. **These are placeholders, not
real routes.** If you keep them, map them to whatever your own endpoints are
called; if you fork the kit, substitute your own names.

**Deletions**

Two whole classes of content were cut rather than scrubbed:

- *Task-specific sections* — passages that only mean anything for one game
  project's physics model, one emulator's netcode, one store's publishing
  quirks. Their general lesson survives in the surrounding text where it was
  transferable; the incident detail did not.
- *Bound-to-one-machine references* — a cluster skill, an intranet service map,
  and anything naming hardware only one person owns.

## What is deliberately still here

- Public product names (git forges, package managers, model vendors, search
  engines) — they are nobody's secret and the skills are useless without them.
- Concrete dated incident notes ("validated 2026-09-05") attached to lessons.
  They mark how a rule was learned, which is the difference between a rule you
  trust and a rule you argue with.
- Opinionated doctrine. These are working notes, not neutral documentation.
