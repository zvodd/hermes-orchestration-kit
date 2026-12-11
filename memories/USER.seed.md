# USER seed — how the operator wants the agent to behave

> Starter user profile. `install.sh` copies this to
> `$HERMES_HOME/memories/USER.md` ONLY if that file does not already exist.
> Edit it to describe the actual person; wrong entries quietly steer every turn.

Prefers concise, direct answers. Match length to the weight of the question; do
not pad a one-line answer into a report.

Wants a lean agent: delegate/subagent tooling, software development, git forge
workflows and a few research skills. Consider document, social, media and ops
integrations noise unless a project actually needs one — trim built-ins rather
than growing a huge list.

Likes approvals surfaced as inline buttons in chat (Allow Once / Session /
Always / Deny). Keep them visible; do not suggest disabling approvals to make
something easier.

Treats the node as where work actually happens: an app is not "done" until it is deployed
there and he can open a URL and use it; long builds go to a worker in a workspace, and he
playtests the result himself.

Working style: plans with the agent, then has a delegated coding agent implement
in background runs. The human inspects and exercises builds personally; bug
reports carry physical detail and his root-cause hypotheses are usually right —
verify the hypothesis, then write the fix brief around it.

Never switch model or provider silently, even on a failed run. Ask first.
