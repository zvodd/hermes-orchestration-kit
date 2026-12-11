---
name: git-forge-publishing
description: "Use when pushing a project to a git forge (Gitea, etc.)."
version: 1.0.0
author: Hermes Agent
license: MIT
platforms: [linux, macos]
metadata:
  hermes:
    tags: [git, gitea, forge, repository, publishing, remote]
    related_skills: [expose-local-service, agent-setup-packaging]
---

# Publishing a local project to a git forge

Taking a finished project directory and putting it on a remote repo — and
proving it landed. The git hygiene below is forge-agnostic; the API calls are
written for Gitea's v1 REST API.

## When to Use

- The user says "push this to Gitea / GitHub" or "create a repo for this".
- You are about to make a project directory shareable or public.
- A repo exists but carries bloat that needs purging.

## 1. Pre-flight the tree before the first commit

The expensive mistake is committing a vendored toolchain binary. `git add -A`
does not distinguish your source from the 30-40 MB static binary you downloaded
into the project an hour ago, and once pushed the blob is in the forge's object
store for good.

```sh
git status --short          # untracked files you may not expect
du -sh <dir>/*              # eyeball sizes before adding
```

Ignore the whole tools directory and commit only its checksum:

```gitignore
build/
toolchain/*
!toolchain/*.sha256
```

A list of binary-name or `*.tar.gz` patterns is not enough — you will fetch the
next tool under a different name and it slips through. Directory-glob plus a
checksum negation is the durable form.

## 1b. Sweep for environment leaks before a public push

A repo built on one machine carries its layout: absolute paths, loopback/LAN addresses,
the operator's domain, credential variable names. Sweep **the tracked tree and the
history** — they are different queries and only the first is obvious.

```sh
# 1. tracked tree, excluding vendored/minified blobs that produce false hits
git grep -n -I -E '/opt/|/home/[a-z]|\.local/bin|localhost|127\.0\.0\.1|192\.168\.|
example\.com|sk-[A-Za-z0-9_-]{12,}' -- . ':!*/vendor/*' ':!dist/*'

# 2. commits that ever contained a needle (a clean HEAD is not a clean history)
for pat in '<domain>' '127.0.0.1' '$HERMES_HOME'; do
  echo -n "$pat: "; git log --all --oneline -S"$pat" | wc -l
done

# 3. generated artifacts that should not be tracked at all
git rm --cached <file> && printf '\n<file>\n' >> .gitignore
```

- **Scan minified/vendored JS out of the results.** Bundled libraries contain the word
  `credentials` and `localhost` legitimately and will bury the real hits in thousands of lines.
  Exclude `vendor/` and `dist/` paths, then read the remainder by hand.
- **`git log -S` is the only way to see what a fresh clone will actually contain.** A sanitized
  HEAD whose history still holds home paths and loopback addresses publishes them anyway.
- **Report history findings as a fact and offer the options; do not silently rewrite.** If the
owner says they already have their own history-rewrite or publish-branch tooling, hand them the
list of offending commits and stop — do not build an export they will not use.
- **Scrub the narrative, not just the addresses.** Notes written for the operator — credential
  state, which subscription is which, model ids, internal hostnames, debugging war stories —
  belong in the private ops repo. A public README describes the project to a stranger.
- **Re-run the sweep after the rewrite.** Grep the new tree again before pushing; a leak found
  in the second pass is cheap, one found after the push is not.

## 2. Create the repo, then grant the SSH identity write access

Two different identities are usually in play: the API token that creates the
repo, and the SSH key that pushes. They are often **not the same user**.

```sh
TOKEN=$(grep '^GITEA_API_TOKEN=' <env-file> | cut -d= -f2- | tr -d '"\r')

# 404 here means the name is free; check before creating so you do not fork the
# project across two repos.
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: token $TOKEN" \
  https://<forge>/api/v1/repos/<owner>/<repo>

curl -s -X POST -H "Authorization: token $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"<repo>","description":"...","private":false,"auto_init":false,"default_branch":"main"}' \
  https://<forge>/api/v1/user/repos

# Grant the SSH user write, or the push 403s. 204 = success.
curl -s -o /dev/null -w '%{http_code}\n' -X PUT -H "Authorization: token $TOKEN" \
  -H "Content-Type: application/json" -d '{"permission":"write"}' \
  https://<forge>/api/v1/repos/<owner>/<repo>/collaborators/<ssh-user>
```

Match the visibility convention of the user's existing repos rather than
guessing — list them (`GET /user/repos`) and copy the pattern. Then state which
you chose, so they can flip it in one click.

Register the remote through the ssh-config host alias (it carries the port and
user): `git remote add origin <ssh-config-host>:<owner>/<repo>.git`.

## 3. Push, then VERIFY BY READING BACK

A `git push` that reports success, and a `HEAD` sha that matches, do **not**
prove the remote tree is right. Fetch the remote tree and diff it against the
index:

```sh
export GITEA_TOKEN="$TOKEN"
git ls-files | sort > /tmp/local_files.txt
python3 - <<'PY'
import json, urllib.request, os
tok = os.environ["GITEA_TOKEN"]
base = "https://<forge>/api/v1/repos/<owner>/<repo>/git/trees/main?recursive=true"
paths, page = [], 1
while True:
    req = urllib.request.Request(f"{base}&page={page}&per_page=1000",
                                 headers={"Authorization": "token " + tok})
    d = json.load(urllib.request.urlopen(req, timeout=60))
    paths += [t["path"] for t in d.get("tree", []) if t["type"] == "blob"]
    if not d.get("truncated"):
        break
    page += 1
open("/tmp/remote_files.txt", "w").write("\n".join(sorted(paths)) + "\n")
PY
diff /tmp/local_files.txt /tmp/remote_files.txt && echo IDENTICAL
```

**The tree API paginates silently — a truncated listing diffs as a false MISMATCH.** The
response carries `truncated: true` and stops at the page size (1000 entries here), so a
correct push can read as a missing-file failure and send you hunting for a push that never
happened. Loop on `truncated` as above, or at minimum assert the two counts before believing
a mismatch. Conversely a matching branch SHA is the real verdict — it proves the trees are
identical — so treat SHA equality as decisive and a tree diff as advisory.

**Reconcile the file COUNT against what you predicted.** A count one higher than
expected is how a stray file gets caught — the sha can already match while the
tree is wrong. Also confirm the remote branch sha equals local `HEAD`, and that
`GET /repos/<owner>/<repo>` reports a sane `size` (KiB).

If the local branch is `master` while the repo's default is `main`, rename
before pushing (`git branch -m master main`) and push `HEAD:main` so local
tracking and the remote agree.

When the user says "pin it" or "freeze it", the annotated tag IS the
publishable artifact — a branch keeps moving, a tag does not:

```sh
git tag -a vX.Y.Z -m "<what shipped + the verified numbers>"
git push origin main --tags
git ls-remote origin refs/tags/vX.Y.Z     # read the tag's sha back; it is NOT
                                          # the branch sha
```

The tag message is the release note; put the verification results in it (test
pass counts, the measured numbers) rather than "initial release".

## 4. Purging a blob that already landed

`git rm --cached` + `--amend` removes the file from the *tree*, not from history.
The blob stays in the local object store and in the forge's, so the repo keeps
its inflated size and the fix looks like it failed.

**If the repo has not been pushed anywhere yet, purge locally — it keeps the
commit history** (note that undoing an `--amend` this way reclaims nothing on
its own: the blob stays reachable until the reflog lets go of it, so the expiry
and the gc are both required):

```sh
# 1. fix .gitignore so it cannot come back
# 2. drop it from the tree, then prune the object store
git rm -r --cached <path>
git add -A && git commit --amend --no-edit
git reflog expire --expire=now --all
git gc --prune=now
du -sh .git                 # verify: tens of MB -> tens of KB
```

**If the blob already reached the forge**, delete and recreate — that is the
clean purge:

1. Fix `.gitignore`, then `git rm --cached <path>`.
2. `rm -rf .git && git init -q -b main && git add -A && git commit` — local
   `.git` drops from tens of MB to tens of KB, at the cost of the old history.
3. `DELETE /repos/<owner>/<repo>`, re-create, re-grant the collaborator, push.

Prefer this over `push --force`, which leaves the orphaned object behind until
the forge runs a GC.

**Say so if the rewrite changed a sha you already reported to the user.** They
may quote it back.

## 5b. Release assets (Gitea): the multipart field is `attachment`, not `file`

`POST /repos/{owner}/{repo}/releases/{id}/assets` takes the file in the formData field named
**`attachment`** (plus optional `?name=`). Send `-F "file=@x.apk"` and Gitea answers **HTTP 500
with an empty message** — no hint, no 422 — and it fails identically for a 6-byte file and a 10 MB
APK, so it looks like a broken server or a full disk rather than your mistake. Measured 2026-11-25:
`-F "file=@…"` → 500 on every release; `-F "attachment=@…"` → HTTP 201 with the asset JSON.
Then download the asset URL back and compare sha256 before announcing the release.

## 6. Forge identity, repo lifecycle, issues, PRs

The GitHub-era skills were folded in here on 2026-10-17 (six skills → one). The forge on
this box is **Gitea**; `gh` is not installed and `GITHUB_TOKEN` in `.env` is empty. Depth
lives in `references/`:

| Reference | Covers |
|---|---|
| `references/forge-auth.md` | SSH key + API token setup; the token identity vs the pushing identity |
| `references/forge-repo-lifecycle.md` | create / clone / fork, remotes, releases, visibility |
| `references/forge-issues.md` | issues: create, label, assign, triage |
| `references/forge-issue-to-pr.md` | carrying an issue to a verified PR |
| `references/forge-code-review.md` | PR review: diffs, inline comments, honest CI state |
| `references/forge-cli-cheatsheet.md` | the `gh` command map, for translation only |
| `templates/pr-body-feature.md`, `templates/pr-body-bugfix.md` | PR body shapes |

Each reference opens with a provenance note: it was written for GitHub's `gh` CLI, which is
not installed here — the API shapes transfer to Gitea, the CLI one-liners do not.

The rule that survives from that set: **a forge claim is only as good as the state you read
back.** Never report a merge, a review, an issue closure or a CI pass you did not fetch.

## Pitfalls

- **"Bad owner or permissions on ~/.ssh/config" is a mode problem on this box, not a key problem.**
  The ssh config here is a symlink into the persisted home, and it drifts to group-writable (664)
  — OpenSSH then refuses to read it and every `git push` fails with `Could not read from remote
  repository`, which reads like an auth/network fault. `chmod 600` on the real file fixes it
  (`~/.ssh` itself must stay `700`); no key or token change is needed. Check the mode before
  re-authenticating or debugging the remote.
- **A commit written by a delegated agent can flip file MODES, and `git diff --stat` never shows
  it.** An agent editing scripts through an editor or a `write` tool that does not preserve the
  bit lands a `100755 => 100644` change that survives review because the diffstat reports only
  line counts. Check `git diff --summary <base> HEAD` — it is the only place the mode change
  appears (`mode change 100755 => 100644 tools/<script>`) — and check it BEFORE the push, when it
  is still an amend. Repair it in the index (`git update-index --chmod=+x <path>` then
  `git commit --amend --no-edit`) **and** `chmod +x` the file on disk: the index bit alone leaves
  the working tree dirty and the next `git status` shows a modification you did not make.
  Scripts invoked as `bash tools/x.sh` keep working either way, which is exactly why the mode
  drift goes unnoticed until something execs them directly.
- **Review the diffstat against what the agent SAID it changed, before pushing a delegated
  round.** The claimed file list and `git diff --stat` are two independent statements; when they
  disagree, the extra files are usually the agent's own untracked scratch (check their mtimes
  against the run start and whether `git ls-files` knows them) — but that is a hypothesis to
  check, not an assumption to wave through.

- **A public repo must not carry the operator's network identity.** Sample output
pasted into a README — an egress or home IP, a `host:port` on the LAN, an
ISP/ASN name, a traceroute — publishes where the operator lives and how their
network is laid out, and it is in the history from the very first push. Put
documentation addresses (`198.51.100.x`, `203.0.113.x`) in the committed sample,
note that they are placeholders, and give the user the real numbers in chat.
Sweep the same class of leak in `.env.example`, compose files and fixtures — a
probe's committed config often names the very host the sample output reveals.
- **"Public" on the forge does not mean anonymously reachable.** A repo created
with `private: false` can still 404/401 for an unauthenticated client when the
instance requires sign-in for web and git access — which silently breaks any
single-command fetch you document (`docker build <git-url>`, `curl <raw-url>`,
a plain `git clone https://…`). Verify before writing it down:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://<forge>/<owner>/<repo>          # page
curl -s -o /dev/null -w '%{http_code}\n' "https://<forge>/<owner>/<repo>.git/info/refs?service=git-upload-pack"
git -c credential.helper= -c core.askPass= clone --depth 1 <https-url> /tmp/probe
```

If any of those fail, the documented path must use the authenticated transport
(the ssh-config alias), not the anonymous URL.
- **A brand-new project directory has no git identity.** Existing repos carry a
  per-repo `user.name`/`user.email`; when there is no global config the first
  `git commit` dies with `Author identity unknown` and nothing is created. Set it
  when you `git init` (`git config user.name … && git config user.email …`), or pass
  `git -c user.name=… -c user.email=… commit` on the one-off commit.
- **When the owner asks whether a repo was pushed, answer the question before doing
  any pushing.** Say plainly that it was not pushed if that is the case, then create,
  push and verify — starting the work while still answering reads as ignoring him.
- **`git add -A` on a project directory that also holds scratch state.** It
picks up downloaded tools, browser workspace dumps, and logs. Add by path when
unsure.
- **`UNPROTECTED PRIVATE KEY FILE` / "Permissions are too open" is a local file
mode problem, not an auth problem.** `chmod 600 ~/.ssh/id_*` and `chmod 700
~/.ssh`, then re-test.
- **Test the SSH identity on its own before debugging the push**:
  `ssh -o BatchMode=yes <ssh-config-host>` greets you with `Hi there, <user>!`
  when the key is accepted. No `piagent`-style alias in ssh_config? Read the
  `Host` lines — the alias you remember may not exist.
- **Do not let `&&`/`||` after a pipeline report ssh success.** The pipeline
  exits with the *last* command's status, so `ssh ... | head && echo OK` prints
  OK even when ssh failed. Read the message, or check `$?` on its own line.
