# Devloop

Devloop runs a Linear ticket or a task description through implementation, independent review, local verification, and GitHub pull request handoff. It runs on one Mac or Linux machine. A person makes the final decisions and merges the PR.

**Before starting a run** — Devloop pushes commits and opens a draft PR before independent review or human QA. This may start repository automation. Set `manualQA: true` to hold readiness for human approval. Devloop does not submit approving GitHub reviews or merge PRs.

## Setup with an agent

Copy this prompt into your coding agent from any directory.

```text
Help me install and configure Devloop. Its clone URL is https://www.github.com/samh0lmes/devloop.

Reuse my existing Devloop checkout (check ~/devloop first) if its origin
matches the URL, and update it with git pull --ff-only. Otherwise clone it
into ~/devloop or another unused directory. Read Local setup and Providers in
README.md, including Linear tickets and Verify your setup. Use
examples/config.example.json as the starting point.

If the project repository contains .devloop/SETUP.md, read it and follow its
project-specific setup (image, checks, browser QA, guidance files) in addition
to this prompt. Do not copy another person's private config; use it only as a
reference and substitute my own paths, GitHub account and environment variables.
If I give you an organization-specific setup guide, follow it as well. Where it
conflicts with this prompt or with the README's local browser environment
instructions (for example, an external browser environment), the guide takes
precedence.

Check Node, Git, Docker, gh, and the coding agent I want to use. Reuse the
existing CLI sign-ins. If sign-in is needed, guide me through gh auth login,
codex login, or claude auth login in an interactive terminal. For Linear
tickets, reuse the named Linear MCP server in my selected coding CLI, or
guide me through adding and signing into the official Linear MCP server.
Use Claude by default. Explain Codex's broader filesystem reads and shell access
before selecting it. Set acknowledgeCodexReads only with my explicit consent.
Keep credentials in their respective tools. Never ask for credential values.

Run npm ci, npm link, and build or select my project’s verification image.
Use devloop init only if my private config does not exist. Preserve all
existing projects and run history in $DEVLOOP_HOME or ~/.devloop. Configure
the repository, expected GitHub account, verification commands, and the
Linear workspace and prefixes if I want ticket runs. Keep the agent’s CLI
model defaults unless I choose overrides. For scripted browser QA, explain that
Claude Code is optional and keep the flow scripted unless I request a QA agent.

If my project uses external browser QA, explain that it currently requires
Claude Code even if Codex handles implementation and review. Verify that
Claude Code is installed and signed in, and set models.qa.provider to claude.
If Claude Code is unavailable, report external browser QA as Blocked and
explain how to install Claude Code or sign in with claude auth login.

Before starting my first run, report this checklist as Verified, Blocked,
or Not used. For a blocker, name the next step and who can resolve it.

- Access. Check the intended GitHub account, target repo and branch, and
  when using Linear, one ticket in the configured workspace and team.
- Runner. Check that Docker can start the chosen image and that the image
  matches the project dependencies and native tooling. Run a small
  project-appropriate check in that image using test-only settings.
- Browser QA, if used. Confirm that the app and fixtures share a disposable
  database with its schema, required seeds, and backfills. Verify loopback
  startup and run one synthetic browser assertion. Identify any checks that
  require a separate provider sandbox. Record them as blocked until tested.
- CI, if used. Check that the configured workflow exists in the target
  repository and supports workflow_dispatch. Ask before dispatching it.

Use devloop doctor --project <project> with my approval for an inference
probe. To verify Linear, add --linear-ticket <a ticket I can read>.
Doctor checks access and runner prerequisites. Report which app checks
actually ran. Keep project-specific config, logs, and credentials private.

Set up browser QA as part of setup for any project with a web UI; do not
skip it or leave it for later. Add the project's browser section (paths, start
command, loopback readyUrl, flows, and isolated services and prepare commands
when the app needs a database, schema, seeds or built assets). Make sure the
verification image has Chromium and the app's toolchain. Write a minimal flow
script that loads the app and emits evidence for one synthetic scenario, and
run it in the image to prove it works. If something cannot be completed, list
it as Blocked with the next step and who owns it. Only if the project has no
web UI, or I decline, leave the browser section out. A browser section that
has no working flow blocks handoff for UI changes.

Then ask whether I want any optional settings, one short question at a time,
and apply only what I choose (see Optional settings in README.md): PR
description format, automatic handling of PR review comments, reviewer and
implementation guidance files, and default budgets.

Run devloop ui and give me the exact local URL it prints. Leave it running
and show me how to open New Run. Ask before starting the first workflow.

Finish with a short primer, tailored to my project and settings: what Devloop
does at each stage (fetch the ticket, implement, review, verify, open a draft
PR), what I decide versus what it does, how to start my first run from New Run
or devloop run, where to watch progress and answer questions, and how to
cancel or resume.
```

## Open the dashboard

After setup, run `devloop ui` and open the URL it prints. The default is [http://127.0.0.1:4317](http://127.0.0.1:4317). Select **New Run** to choose a project and enter a Linear ticket or a task description.

In **New run**, choose an **Execution preset** and expand **Workflow overrides** to change individual limits, test scope or validation stages. The preview updates as you edit. Blank limits and Default selections inherit the selected preset and project settings. **Reset overrides** keeps the preset. **Copy run command** includes the same options as **Start run**.

Open a run card to see its saved plan, completed and skipped stages, iteration counts, check results and unresolved findings. If the server was already running during an upgrade, restart it and refresh the page to load the new controls.

If port 4317 is in use, run `devloop ui --port 4318` and open [http://127.0.0.1:4318](http://127.0.0.1:4318).

## Local setup

Install Node 24.12+, Git, GitHub CLI, Docker, and at least one of Codex CLI or Claude Code. Reuse an authenticated CLI session or sign in with `gh auth login --hostname github.com` and either `codex login` or `claude auth login`. Use your organization’s approved sign-in and configuration for managed accounts.

```sh
# Skip the clone if ~/devloop already exists with this origin; update it instead:
#   git -C ~/devloop pull --ff-only
git clone https://www.github.com/samh0lmes/devloop ~/devloop
cd ~/devloop
npm ci
npm link
docker build -t devloop-runner:local .
devloop init
```

### Sign in and configure one project

Run the commands from the same user account and terminal environment you’ll use to start Devloop. For an existing login, the status commands are enough.

```sh
gh auth status --hostname github.com
gh api --hostname github.com user --jq .login

# If needed, sign in to GitHub in your browser
gh auth login --hostname github.com --web
```

Use one coding agent to start. Run its login command if the status command shows you’re signed out. Choose your organization’s approved sign-in method for managed accounts.

| Agent | Check sign-in | Sign in |
| --- | --- | --- |
| Codex | `codex login status` | `codex login` |
| Claude Code | `claude auth status` | `claude auth login` |

Edit the private config at `~/.devloop/config.json` or `$DEVLOOP_HOME/config.json` using the [fictional example](examples/config.example.json). Keep `demo` as the project name for the commands below, or replace it with your project name throughout.

- Set `projects.demo.repoPath` to the absolute path of a local checkout of the **project you want Devloop to change**. Set `github.repo` to that checkout’s GitHub `owner/repo`, `github.account` to the login printed by `gh api`, and `base` to the PR target branch, typically `main`. Your GitHub account needs access to the repository and permission to push a branch and open a PR.
- Set `projects.demo.models.implementation.provider` to `codex` or `claude`. Leave model and effort unset to use the selected CLI’s defaults. Review and remediation inherit the implementation provider unless you configure them separately.
- Set `image`, `setup`, and `checks` for your project. The example image includes Node. For an npm project with a lockfile, set `"setup": [["npm", "ci"]]` and use `npm test` as a check. Projects that need other tools, services, or browsers need a verification image and commands that provide them. Use `checkEnv` to reference app test environment variables by name.

- To run GitHub Actions before handoff, optionally set `projects.demo.github.workflow` in your private config to a workflow filename such as `verify.yml`. The target repository must define that workflow in `.github/workflows/` with a `workflow_dispatch` trigger. Devloop dispatches it on the run branch and checks the result for the reviewed commit. Omit the setting to use your local `checks` without dispatching a GitHub workflow.

### Linear tickets

Devloop reads Linear tickets through MCP in the **implementation agent’s local CLI**. If the server is already configured and signed in there, reuse its name. Task descriptions work without Linear.

Ticket intake supports Linear’s `RetrieveEntities` and `DescribeEntityTypes` tools and the older `get_issue` and `list_comments` pair. Codex uses the configured MCP server directly for intake. Devloop checks the issue identity and requires complete comment pages, including confirmation when there are no comments. If a fetch reports missing tool results, check which tools that server exposes before signing in again.

**Codex**

```sh
codex mcp list
codex mcp add linear --url https://mcp.linear.app/mcp
# If adding the server didn't open sign-in, or you need to sign in again
codex mcp login linear
```

**Claude Code**

```sh
claude mcp list
claude mcp add --transport http --scope user linear https://mcp.linear.app/mcp
claude
```

In the interactive Claude Code session, run `/mcp`, select the Linear server, and follow the browser sign-in prompts. User scope makes that server available in Devloop’s separate worktrees. For either provider, authorize the Linear account and workspace with access to your tickets. [Linear MCP setup](https://linear.app/docs/mcp) · [Claude Code MCP scopes](https://code.claude.com/docs/en/mcp#user-scope)

For a ticket URL like `https://linear.app/example-workspace/issue/DEMO-123/example-ticket`, set the project’s Linear fields as follows:

```json
{
  "workspace": "example-workspace",
  "prefixes": ["DEMO"],
  "mcp": "linear"
}
```

Use the workspace slug from your ticket URL, add each allowed ticket prefix to `prefixes`, and set `mcp` to the server name you see in the CLI. Configure Linear in each provider you plan to use for implementation on ticket runs. Review and remediation receive the saved ticket context from Devloop.

### Verify your setup

```sh
devloop doctor --project demo
# For Linear workflows, replace DEMO-123 with a ticket you can open
devloop doctor --project demo --linear-ticket DEMO-123
devloop ui
```

`doctor` checks GitHub repository access, the local verification image, available browser prerequisites, and headless execution for the configured providers. It makes a small inference call. With `--linear-ticket`, look for **Linear MCP** to report **operational**. This confirms the CLI could read the issue and comments and that the ticket matches the configured workspace. If it reports a sign-in or access problem, check that you authenticated Linear in the selected CLI under the correct workspace, then rerun the probe. If your organization restricts headless use, follow its policy.

Once the checks pass, open [the dashboard](#open-the-dashboard) and choose **New Run**. You can also start from the terminal. Add `--foreground` to wait there.

```sh
devloop run DEMO-123 --project demo
devloop run --project demo --task "Add a filter for exhibits currently on display."
```

Ticket intake uses one structured agent invocation to retrieve requirements, comments, and linked context through the existing CLI OAuth connection. Devloop has no separate Linear API client or OAuth token store. Before this change, its direct Linear API usage was read-only ticket intake. Branch checks, duplicate PR detection, CI, and handoff remain deterministic Git and GitHub CLI operations. Devloop currently makes no Linear ticket updates.

## Update Devloop

Let active runs finish or pause them in the dashboard. From the checkout you installed, pull the latest changes and refresh dependencies.

```sh
cd ~/devloop
git pull --ff-only
npm ci
```

Restart the dashboard to load the updated server. If it runs in a terminal, stop it with Ctrl+C. If it runs in the background, use `lsof -nP -iTCP:4317 -sTCP:LISTEN` to find the listener, confirm its PID belongs to Devloop with `ps -p PID -o command=`, and stop it with `kill PID`. Substitute your dashboard port if you changed it. Then run `devloop ui` and open the address it prints.

If you installed from a ZIP, follow [Local setup](#local-setup) to clone the repository into a new directory and link the CLI from that checkout. Keep the same `DEVLOOP_HOME` (default `~/.devloop`) and project names to carry over your settings and run history. The Git checkout can then receive future updates with `git pull --ff-only`.

### Upgrading from the container-based agents

Old provider credential fields and `linear.authEnv` are accepted in version 1 config but unused. Remove them after setting up CLI sign-in and MCP. Existing run records, worktrees, response counts, and old transcripts stay in place. When an old container session cannot be continued by the native CLI, Devloop starts a new session with the stored ticket context, decisions, and existing worktree. Native sessions continue by exact ID. `init` refuses to overwrite an existing profile.

Keep Devloop config, SQLite databases, logs, worktrees, and artifacts in the owner-only `DEVLOOP_HOME` outside Git. Native transcripts stay in the provider’s local session store under its retention rules. Deleting a Devloop run does not delete provider-owned transcripts.

## Providers

Devloop invokes **Codex** with `codex exec --json` and **Claude Code** with `claude -p --output-format stream-json`. Both reuse the CLI’s existing sign-in. Devloop does not copy auth files or export provider API keys to agents or verification containers. Managed settings and approval requirements still apply. [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode) · [Claude Code headless mode](https://code.claude.com/docs/en/headless)

Set the provider, model, and optional reasoning effort for implementation, review, remediation, or QA. Omit model and effort to use CLI defaults. Select `--provider claude` for a Claude workflow. Review inherits the implementation **provider** unless you configure it separately. Remediation inherits implementation settings and resumes the same session when the provider and settings match.

```sh
devloop run DEMO-123 --project demo --provider codex --model astra --effort high --review-provider claude
```

**Headless permissions.** New configurations use Claude. Claude implementation receives Read, Glob, Grep and worktree-scoped edit permissions with no Bash tool. Devloop denies reads of selected credential paths and its private config and state. Review and QA receive read tools. Native CLI settings, managed policies, hooks, plugins and provider transcripts remain part of the trust boundary. Review these before use.

Codex has a sandboxed shell. Devloop requests workspace writes for implementation, read-only access for other stages, no sandbox network and no shell environment inheritance. Codex may read files outside the worktree, including your private config. Accept that risk explicitly by setting `"acknowledgeCodexReads": true` on the project before selecting Codex for any stage, including resuming older runs. Changing provider defaults does not migrate saved sessions.

Linear intake permits `get_issue`, `list_comments`, `get_team`, `list_teams` and `get_document`. Claude uses the named official HTTP endpoint in a strict MCP config with user setting sources excluded during intake. Codex filters the configured server and disables other enumerated MCP servers. Use a read-only account and check the named connection with `doctor --linear-ticket`. These controls depend on native CLI enforcement. Tool descriptions can remain visible even when calls require permission. Interactive **Resume Agent** uses native settings, permissions and tools outside the headless restrictions.

Run `node test/native-canary.ts` with both CLIs installed to exercise their tool dispatch against a loopback model and a synthetic MCP server. The test uses disposable homes, synthetic files and no live model account. It checks one denied Claude read, reports Codex read behavior and tries one allowed and one unapproved MCP tool. It cannot establish how your signed-in profile or managed hooks behave.

Browser QA runs the configured scripts and requires scenario evidence. An optional QA agent assesses the recorded observations in a separate read-only session. Use `--scripted-qa` to keep the default scripted-only behavior. Run budgets preserve per-response usage from the local Codex rollout and streamed Claude output.

## Rebase a stopped run

Use `devloop rebase DEMO-123 --project demo` when the target branch has advanced and the run has yet to publish a branch or PR. Devloop rebases the saved commits and current edits in a separate worktree. It keeps the previous worktree and switches the run to the new one after the rebase succeeds. If Git reports conflicts, the error shows where to inspect the candidate. The saved run keeps its previous checkpoint.

If you already have a conflict-resolved patch containing the entire ticket diff against the current target branch, pass it with `--patch FILE --patch-base FULL-SHA`. Resume the run after rebasing to rerun setup, independent review, and verification. Decisions, history, and accumulated usage carry forward.

## Concurrency and verification

Set `concurrency` in the private config. The default is 2 active workers across projects in an installation. At capacity, a start or resume returns an error and can be retried when a slot is free. Each run has its own Git repository, worktree, branch, container name, sessions, usage and state. A worker exclusively owns its ticket, and another profile for the same GitHub repository cannot execute that ticket simultaneously.

Use `{changed}` as a separate argument to run a host or container check on changed files. The optional `paths` list accepts Git pathspecs, and `extensions` filters by file extension. Devloop records the check as skipped when no files match.

For example, this check runs only changed Rails specs in the project's test container.

```json
{
  "name": "Related backend specs",
  "kind": "test",
  "paths": [":(glob)spec/**/*_spec.rb"],
  "argv": ["bundle", "exec", "rspec", "{changed}"]
}
```

Each container verification command has a fresh Docker container with its own filesystem mounts and loopback. App servers and browsers for one check share its container and use an in-container ready URL such as `http://127.0.0.1:3000`. Use a fresh browser context or profile for each flow. Devloop does not publish those ports on the host.

PostgreSQL, Redis and other services reached through configured environment references can be shared, including across projects. Devloop serializes setup, verification probes, checks, browser QA and teardown across the installation. Use dedicated test services and idempotent hooks. Scope persistent fixtures, caches, and test namespaces with `DEVLOOP_RUN_ID` or reset them within a serialized stage. The lease protects overlapping stages. External users of a shared service and separate Devloop installations need their own isolation.

Name each check and supply an argument vector. Setup and teardown also take argument vectors. Containers start in the run worktree. Bake project tooling into the configured image or install dependencies into the worktree during setup. The browser configuration includes path and label triggers, app startup commands, a loopback readiness URL and flow commands. Devloop substitutes `{ticket}` in flow arguments and supplies the reviewed scenarios as `DEVLOOP_QA_SCENARIOS`. Emit evidence for each scenario and use a nonzero exit for flow failures. Write screenshots and reports to `DEVLOOP_ARTIFACTS_DIR`, which points to that run’s private artifacts directory.

### Host checks and deployed revisions

`host: true` runs trusted commands directly on the host from the isolated run worktree. Host commands and external browser preparation get PATH, HOME, LANG and explicit environment references such as `"hostEnv": {"PROFILE": "TEST_PROFILE"}`. They run with your OS account and may access files under HOME. Treat configured programs and any repository code they load as trusted.

Set `remoteRevision` on each remote check or on `browser.external` to run from the primary checkout. For example, use `"remoteRevision": ["previewctl", "deployed-sha", "--pr", "{pr}"]` with a trusted adapter that looks up the actual deployed revision by PR or branch and prints only its full SHA. Do not echo the requested SHA. Each remote command must target that deployment explicitly, for example `["previewctl", "lint", "--pr", "{pr}", "{changed}"]`. Devloop compares the probe result with the run commit before and after execution. A deployment can still change between observations. A green check, commit-shaped URL or HTTP 200 alone establishes no revision identity.

### Disposable browser databases

Set `browser.isolated` when the app and fixtures need fresh services on
loopback. Devloop starts the configured local images in a private network
namespace and waits for their TCP ports. It runs `prepare` in the browser
container before starting the app. Use those commands to migrate the database,
seed reference data, or build assets. The app, fixtures and browser share the
same loopback network. The namespace has no external network connection.
Devloop removes the services and their data after the run.

Merge this example into a project's existing `browser` settings. Set the
environment variables in the shell that starts Devloop. Define
`DEMO_BROWSER_DATABASE_URL` with host `127.0.0.1`, port `5432`, and the
disposable database and password. Keep `prepare` commands runnable offline.

```json
{
  "isolated": {
    "services": [
      {
        "image": "postgres:16",
        "port": 5432,
        "env": {
          "POSTGRES_DB": "DEMO_BROWSER_DB",
          "POSTGRES_PASSWORD": "DEMO_BROWSER_PASSWORD"
        }
      }
    ],
    "env": {
      "DATABASE_URL": "DEMO_BROWSER_DATABASE_URL"
    },
    "prepare": [["npm", "run", "db:migrate"]]
  }
}
```

For a frontend configured at build time, include its loopback API URL in
`isolated.env` and run the build in `prepare`. This browser environment is
configured separately from `checkEnv`, which supplies ordinary checks.

### Pull request review and screenshots

Devloop opens a draft PR after the first implementation commit and pushes
each later implementation commit to that same draft before independent review.
GitHub may run your repository’s push or pull request workflows as those commits
arrive. Devloop dispatches its configured workflow after review and local
verification pass. It marks the draft ready only after the required checks
pass for the current commit. A cancelled or paused run can leave a draft open.

Implementation derives functional acceptance criteria before edits and adds
coverage at the lowest reliable testing layer. Independent review maps each
criterion to the assertion in a configured check or browser scenario. The PR
and `verification.json` report passed, failed, and unverified criteria for the
tested revision. Material verification gaps block handoff. External QA requires the independent deployment probe described above.

Devloop updates its generated PR sections when it verifies a new revision.
The manual checklist is editable in GitHub. Keep its HTML markers when
editing an item so Devloop can carry the edit and checkbox state forward.

Use `devloop status DEMO-123 --project demo` to locate the private verification
directory. Its `verification.json` and browser log retain reviewed scenario IDs,
steps, observations, and command output. A blocked check stays visible in the
PR. Provide missing runner dependencies in the image, setup commands, or
local project config. For a draft blocked at handoff, run
`devloop retry DEMO-123 --stage handoff --project demo` to reload verification
settings and rerun setup and checks on the same reviewed revision. Use isolated
test services and install native dependencies for the verification image's OS
and architecture. For checks requiring a live provider, use a separately
configured test sandbox. A synthetic browser assertion alone cannot complete
provider verification.

Screenshots are temporary aids for visual verification. A browser flow may
capture up to five PNG, JPEG, or WebP images in `DEVLOOP_ARTIFACTS_DIR` and emit
one line per image, using synthetic accounts and fixtures with sensitive content
masked. A scenario passes on its recorded observation, not on a stored image.
External agent screenshots are temporary and discarded on exit. Scripted screenshots survive a successful check only with a configured publisher. The script supplies a sanitization declaration. Devloop checks image format, location and digest, and cannot determine whether the pixels contain private data. Inspect every retained image before approving publication. Devloop never requires a screenshot to complete a run. If a ticket requests one, you can attach it separately.

```text
DEVLOOP_SCREENSHOT {"scenario":"activity-desktop","label":"Activity page on desktop","file":"activity.png","sanitized":true}
```

The PR description follows the project's template: Description, Reason/Reference,
Testing (preview environment link, browser QA, acceptance and checks), an optional manual QA checklist
and an AI attribution line. Progress, review round counts, agent continuation
prompts and run metadata stay in the dashboard under **Progress & handoff**.

To retain scripted screenshots, optionally set `browser.screenshotPublisher`. No automatic upload occurs. Inspect the images in the dashboard or the verification directory, then run `devloop publish-screenshots DEMO-123 --revision FULL_SHA --confirm` to approve all eligible images of that verified revision. The command prints the returned URLs for manual attachment. Approving QA alone never authorizes publication.

```json
{
  "screenshotPublisher": {
    "argv": ["/absolute/path/to/your-screenshot-publisher"],
    "origin": "https://qa-images.example.com"
  }
}
```

Use a trusted local executable connected to your team's image storage. It runs
in the private screenshot directory and receives JSON on stdin with
`repository`, `run`, `head`, and `images`. Each image has `scenario`, `label`,
`file`, and a SHA-256 `digest`. Use the revision and digest in the storage key
so a retry is safe. The executable should return a JSON object on stdout that
maps filenames to permanent HTTPS URLs on the configured origin. URLs must
serve the image to GitHub's image proxy and support an unauthenticated HTTP
HEAD request with the correct image content type. The command reports upload issues. Saved images remain private locally until cleanup. Keep
publisher credentials in the local credential store.

## Workspaces and manual QA

Choose **Mark complete** under **Ready for human review** to move a run to **Finished runs** permanently. This stops automatic review handling for the run, keeps its history and worktree, and leaves QA results and the GitHub PR unchanged. Any running development environment stays up. The CLI equivalent is `devloop complete TICKET --confirm`.

Click a run card to open its workspace. Open its exact worktree in VS Code
or a terminal, copy the path, or open its PR. **Resume Agent** opens a native
Codex or Claude Code CLI session with the saved conversation when the local
transcript is available in the current CLI profile. Interactive CLI usage is
managed by that CLI. Feedback submitted through Devloop stays in the run's
usage ledger. While Devloop has the editing lock, the card shows which stage
is active and the run's editing actions are unavailable.

Set `manualQA: true` in the private project profile to require manual approval
after automated checks. A configured `development` environment also enables
manual QA by default. After verification, the worker stops. The draft appears under **Ready for human review** with an **Awaiting manual QA** badge. Inspect the running app, recorded evidence, screenshots, and the
manual checklist. The checklist focuses on visual quality, copy, interaction
quality, and product judgment. An explicitly documented functional exception
includes the reason it cannot reasonably be automated and remains visible as a
verification gap. **Send feedback & resume** reuses the run's branch, draft,
and implementation session when available. It stops the preview before
giving the agent the worktree, then repeats verification on the next commit.
Start the preview again when you want to review that revision. **Approve
revision** checks that the tested commit still matches the worktree and PR
before marking the draft ready. Merge remains a separate action on GitHub.
For Codex, you can attach one PNG or JPEG of up to 2 MB to a feedback
message. Devloop stores it privately and sends it with that implementation
turn. Claude feedback in the dashboard uses text. Browser screenshots are
shown from the private run artifacts.

Configure a `development` section to enable **Start environment**, **Open
App**, **Restart environment**, and **Stop environment**. The following example
assumes the project's start script accepts a listen address and port.

```json
{
  "manualQA": true,
  "development": {
    "port": 3000,
    "readyPath": "/health",
    "start": ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "3000"]
  }
}
```

The app runs in the project image. Install its dependencies in the run
worktree during setup. The app binds its container port and Docker allocates
an available host port on `127.0.0.1`. The launcher supplies the resulting
origin as `DEVLOOP_APP_URL`. Use optional `prepare` commands for builds,
migrations, and synthetic fixtures. Add project-owned test service images
under `services` using the same `image`, `port`, and `env` fields as
`browser.isolated`. These services use the app container's loopback network.
Define connection settings using `env` references to test-only values.
Put backend processes that must share the lifecycle under the configured
start command, for example through the project's process manager. Use
`DEVLOOP_WORKSPACE_DIR` for mutable preview data outside the worktree.

Environments start on demand and remain available when Devloop is restarted,
as long as Docker still has their containers. A stale or stopped preview can
be restarted from the workspace. Stop, cancellation, and deletion remove
only the workspace's labeled containers, anonymous service volumes, and
network. The worktree and Git branch are retained. Restart creates fresh
test services. Automated browser QA uses a separate runtime.

## Recover a blocked run

**Continue fixing** and **Add tests and continue** show what remains and the proposed limits before you start. It keeps the branch, draft and review cap. It uses the saved allowance when fixes remain. On an exhausted fix budget it authorizes up to four additional passes (100 total maximum). An enabled browser stage with fewer than three allowed runs gets a total of three. If an additional per-finding attempt is necessary it is shown on the card. Disabled stages stay off. Use `devloop retry DEMO-123 --stage implement --continue-to-handoff` (or `--stage checks` for missing coverage). When a run reaches a budget limit, **Raise limit and resume** shows the proposed increase on the card.

When the only remaining blockers are test findings marked unresolved before their cited tests ran, DevLoop can collect evidence automatically once per revision. All cited checks must pass on that revision and include eligible test evidence. This uses one read-only agent turn within the existing budget. The agent must identify the exercised assertions. Missing evidence still blocks handoff.

**Retry verification** reruns the current project checks on the saved final commit, using the run's existing test scope. When they pass, a single read-only agent turn collects missing evidence for the tracked findings and remaining acceptance gaps. This uses the existing agent budget, leaves the review and fix counts unchanged, and never grants independent approval. Missing or failing proof still blocks handoff. The CLI equivalent is `devloop retry DEMO-123 --stage checks --revalidate-fixes --revision FULL_SHA`.

The **Allow one more fix & resume** action in the run's review details increases an exhausted fix limit by one and continues on the same branch and draft PR. It preserves review, per-finding and browser limits. For a run stopped before implementation at two fixes, use `devloop retry DEMO-123 --stage implement --max-fixes 3`. If a failed final check also exhausted the per-finding limit, **Raise both limits & resume** explicitly adds one to each displayed limit. The CLI requires both overrides, for example `devloop retry DEMO-123 --stage checks --max-fixes 3 --limit findingAttempts=3`. Save any additional instructions before choosing recovery.

## When to increase a run budget

The dashboard shows a suggested next step alongside the limit that stopped the
run. Increase that limit when the run has made progress and you can identify
the next fix or check. Increase the review limit only if you want another independent review. If CI fails, open the failing jobs first and decide whether
the failure needs a code fix or test environment repair.

For missing sign-in, an unavailable runner, an unprepared database, or a
missing provider sandbox, resolve the prerequisite and retry at the existing
budget. Cleanup suggestions can wait. If another round repeats the same
finding without progress, inspect the run details before adding more budget.

## Execution presets

Use a preset on a new ticket or local task. A plain run uses standard mode.

```sh
devloop run DEMO-1 --preset lightweight
devloop run DEMO-2 --max-reviews 1 --no-browser-qa
devloop run DEMO-3 --preset standard --no-browser-qa
devloop run DEMO-4 --preset lightweight --browser-qa
devloop run DEMO-5 --preset high-assurance --max-fixes 3 --max-browser-iterations 2
devloop run --project demo --task "Update the help text" --test-scope relevant --no-optional-validation
```

The same first four requests work as short instructions. Pass the instruction separately from the ticket or task. Devloop rejects unknown phrases and never interprets issue text as execution settings.

```sh
devloop run DEMO-1 --execution "Run DevLoop in lightweight mode."
devloop run DEMO-2 --execution "Run DevLoop with one code review and no browser QA."
devloop run DEMO-3 --execution "Run DevLoop in standard mode but skip browser QA."
devloop run DEMO-4 --execution "Run DevLoop in lightweight mode with browser QA enabled."
```

| Preset | Review cap | Fix cap | Browser QA | Tests |
| --- | --- | --- | --- | --- |
| lightweight | 1 | 5 | Off, up to 3 attempts if enabled | Relevant |
| standard | Existing review budget (normally 3) | Existing budgets | Existing applicability and budgets | All configured |
| high-assurance | 5 | 5 | Existing applicability, up to 3 attempts | All configured, rerun after review |

High assurance requests a second independent opinion if the first review is clean and the cap allows it. Later rounds verify fixes. Every preset enables optional validation by default. Existing per-finding, consecutive check failure, time, token and agent budgets still apply.

Set defaults in a project's `execution` object, for example `"execution": {"preset":"standard","browserIterations":2}`. The selected preset supplies defaults. Explicit project fields override those defaults, then `--execution` instructions override project fields, then individual flags win. The plan is saved with the run. No complexity estimate selects or changes a preset.

| Run flag | Project field | Meaning |
| --- | --- | --- |
| `--preset` | `preset` | One of the three names above |
| `--max-reviews N` | `reviews` | 1–20 independent review rounds. The existing `--limit reviews=N` also works. Supply one or the other. |
| `--max-fixes N` | `fixes` | 0–100 remediation attempts across review, checks, browser and CI combined |
| `--browser-qa` / `--no-browser-qa` | `browserQA` | Enable the configured browser workflow when applicable or skip it entirely. Enabling requires a browser configuration. |
| `--max-browser-iterations N` | `browserIterations` | 1–100 browser passes across revisions, including explicit reruns |
| `--tests` / `--no-tests` | `tests` | Enable or skip automated test commands |
| `--test-scope relevant\|all` | `testScope` | Relevant excludes test commands marked `"extended": true`. All includes them. Existing changed-file filters still apply. |
| `--optional-validation` / `--no-optional-validation` | `optionalValidation` | Enable or skip optional commands and optional browser evidence assessment |

Each project check defaults to `"kind":"test"`. Mark required non-test checks such as lint with `"kind":"validation"` and discretionary checks with `"kind":"optional"`. Keep separate commands for independently controlled checks. Devloop does not guess what a command runs. Required GitHub workflows and manual approval gates remain in force.

Every preset includes a fix pass for actionable findings in the last allowed review, subject to the separate fix and per-finding limits. Devloop runs the relevant checks on the changed revision and proceeds to the usual CI and handoff stages when the evidence is sufficient. It does not launch another review or require human confirmation just because the review limit was reached. Explicit manual QA, required validation and independent verification of GitHub review replies still apply.

The launcher prints the resolved plan and warnings. A null iteration cap means existing budgets apply. Foreground output and `devloop status TICKET` include completed and skipped stages, counts, current validation results, risks, unresolved findings and the stop reason.

## Run controls

```sh
devloop status DEMO-123 --project demo
devloop logs DEMO-123 --project demo
devloop usage DEMO-123 --project demo
devloop pause DEMO-123 --project demo
devloop respond DEMO-123 "Use the seeded fixture." --resume --project demo
devloop retry DEMO-123 --stage checks --project demo
devloop browser-qa DEMO-123 --project demo
devloop cancel DEMO-123 --project demo
devloop delete DEMO-123 --confirm --project demo
```

If required browser QA is blocked or the worker times out, the run stays at
`checks` with its existing code review. Fix the browser environment and retry
that stage to run fresh verification on the same revision before GitHub Actions.
If an agent repeats a verification dependency without changing the draft, the dashboard asks about each prerequisite separately. Choose **Yes** for a condition you verified on that revision or **Not yet** to keep it open. Once all are confirmed, choose **Resume** to return to independent review. The next review can carry confirmed runner prerequisites into draft handoff when the gap names the dependency key or a listed test path on the same revision. Configured checks must still pass. Devloop labels these answers as human reports and keeps the PR in draft for manual review.

If a review identifies acceptance criteria that require unavailable tools, choose **Defer unavailable checks** on the blocked draft and confirm the listed criteria. From the CLI, use `devloop retry TICKET --stage checks --defer-verification --revision FULL_SHA` (use `--stage implement` for an older run blocked on the generated verification mapping finding). A free-text response cannot authorize this action. Devloop retries configured checks, reports the deferred criteria as unverified in the PR and waits for manual QA on that revision. Run the missing checks separately before approving. This cannot waive failed checks, browser scenarios, implementation dependencies, or code review findings.

To finish a blocked run without browser QA, use **Skip browser QA** in the dashboard or `devloop skip-browser-qa TICKET`, then retry the current stage. The PR says browser QA was skipped and nothing was verified in a browser, and criteria that depended on it move to the manual checklist.

Use `browser-qa` for a standalone rerun of the saved scenario plan with the
project’s isolated browser flow. It tests the current PR commit, or the saved
commit when the run has no PR. Use `--revision FULL-SHA` to check a specific
local commit. The result is revision-specific and appears in run details.
Projects can set `browser.isolated.setupCache` with `directories` for ignored
dependency directories and `inputs` for dependency manifests and lockfiles.
Reruns reuse completed setup when those inputs, the image, and setup commands
match. Otherwise DevLoop prepares the checkout from scratch.

Pausing releases the worker slot while preserving state. Cancellation is terminal and stops the worker’s own execution. Cancel an abandoned run that still appears active before deleting it. Deletion removes the run, its event history and usage ledger, and cleans generated session and context files where safe. Worktrees, Git repositories, local and remote branches, and PRs are retained. The CLI prints the retained path.

Budget overrides use repeated `--limit NAME=VALUE` flags. `devloop budget` changes the limits of a stopped run. Project defaults and one-off limits are documented by the [configuration schema](src/config.ts). Devloop pins the Git revision for each review, verification and CI check before requesting review.

For a prepared run, `devloop doctor TICKET` checks the verification worktree mount without inference.

## Tests

Run `npm run check` and `npm test`. Set `DEVLOOP_TEST_CHROMIUM` to a Chromium executable to run browser and dashboard UI tests. The integration fixtures use fictional projects and simulate external services and model responses. A live provider smoke test requires an authenticated account and an available model.

## Review comments

Automatic review handling is off by default. Enable `autoReviews` only for trusted repositories or use `devloop address-reviews TICKET --project NAME` for one pass. The dashboard polls idle published runs each minute. New unresolved comments enter the existing remediation, independent review and verification stages with the same leases and remaining budget. A ready PR can return to draft for these changes. Divergent revisions require human reconciliation. Avoid editing while a worker owns the workspace.

Devloop tracks GitHub comment IDs independently of the optional `reviewSignature`. Comments are untrusted task data. Only independently confirmed fixes on a newly verified revision can receive a success reply and resolution, after fresh manual approval when required. Unclear, superseded or unanswered comments remain for a person. Failed or waived verification cannot authorize replies. Cancellation prevents subsequent work once observed and cannot retract an already submitted GitHub request. Resume interrupted work using the saved run. Review lists larger than 100 threads require manual handling. The latest 30 comments per thread provide context.

## Reviewer guidance

The reviewer prompt includes `.devloop/review.md` from the target repository when it exists, then any paths in the project's `review.files`, then `review.instructions`. Files are read from the pinned base revision, not the branch under review, capped at 40 KB each and 120 KB total. The same text goes to Codex and Claude. Commit `.devloop/review.md` to share team-wide guidance, and keep personal additions in the private config. `implementation.files` and `implementation.instructions` work the same way for the implementer (auto-loaded `.devloop/implement.md`). Entries starting with `/` or `~/` are read from disk by Devloop, so private notes outside the repository can be included even though agents cannot read those paths.

### Directory-specific guidance

Set `review.scoped` (and `implementation.scoped`) to file names such as `["AGENTS.md"]`. Devloop then reads those names, from the pinned base revision, in every directory that contains a changed file, shallowest first, and adds them after the listed files under the same size caps. A change gets the rules of the code it touches and none from unrelated directories. The implementer's first pass has no changed files yet, so it sees the root-level copy plus anything in `files`. Claude Code and Codex may still auto-load instruction files from the working tree, which is the branch under review; `scoped` and `files` are the copies Devloop guarantees come from the base.

## Review loop

These are the standard defaults. See [Execution presets](#execution-presets) for overrides.

1. **Checks before review.** After the draft is pushed, every configured check runs before the reviewer does. A failure goes back to the implementer as a *check* fix and the checks rerun, without using a review round. After `limits.checkFixes` (default 3) consecutive failed fixes the run blocks for the developer. A check with `beforeReview: false` runs only after review (use it for slow suites); browser QA always runs after review because it needs the reviewer's scenarios. The checks stage still runs everything and reuses results that already passed on the same revision, so nothing is skipped silently.
2. **Initial review is comprehensive**: requirements, correctness, security and data handling, callers, conventions, tests. Later rounds are *verification* rounds: the reviewer is given the tracked findings and the fix diff, checks each one itself (the implementer's summary is not evidence), and reports only unresolved blockers, regressions from the fix, and substantive new issues.
3. **Finding lifecycle.** A new blocker is `open`. The implementer returns one `findingUpdates` entry per ID with its disposition, supporting evidence and exact check names. An `addressed` finding has a changed snapshot and evidence for the fix. A subsequent independent review can mark it `verified` or reopen it. Older saved `resolved` findings display as verified. A missing, conflicting or inadequate disposition, a remaining material risk, or a fix without passing validation is `unresolved`. Optional suggestions and dependencies remain `deferred`. Reviewers may dismiss mistaken findings with a reason.
4. **Final validation.** Devloop sends failing tests back for repair while the fix, consecutive check and browser budgets permit. Repairs consume a fix pass without charging a new review or another attempt against every review finding. Previously failing checks must pass on the new commit. When the original review recorded coverage gaps, one read-only evidence pass can link current test results and browser observations to the requirements. It cannot remove existing assertions or independently approve a fix. Devloop can request a focused coverage fix if proof is missing. Devloop checks each final fix against passing results on that commit. Every blocking fix needs a passing test or observed browser QA on that commit. Validation-only and optional checks can supplement tests. They cannot establish a fix or functional acceptance by themselves. DevLoop excludes `git diff --check` even in older configurations and requires a positive Jest test count for `--passWithNoTests`. Mark other non-test commands with `"kind":"validation"`. A skipped check cannot prove a fix. A summary alone cannot clear findings from an older run. Required checks, material acceptance gaps, unresolved blockers and pending decisions can stop handoff. Disabled optional checks and browser QA are disclosed without requiring another review. The dashboard and CLI distinguish addressed findings from independently verified ones. Raising the review limit explicitly allows a further review.

`devloop metrics TICKET` prints what the ledger and event log recorded for a run: gross, cached and uncached input and output tokens, turns and seconds by kind (initial implementation, remediation for checks, review or CI, initial review, verification review), per review round, finding counts per round (new, repeated, resolved, dismissed, reopened, omitted), the findings' current statuses, pre-review check failures, and each human intervention. Only usage the provider reports is counted; runs recorded before these changes are attributed by turn order.

## Optional settings

Everything here is optional and lives in the private project config unless noted. A setup agent should offer these after the required setup, and apply only what you choose.

| Setting | What it does |
| --- | --- |
| `prFormat: "template"` | Writes PR descriptions with `### Description`, `### Reason/Reference` and `### Testing` headings, for repositories that validate them. |
| `autoReviews`, `reviewSignature` | Opt in to verified review follow-up on open PRs and optionally sign replies. Also a toggle in dashboard **Settings**. |
| `review` / `implementation` with `files`, `scoped` and `instructions` | Extra guidance for the reviewer or implementer. Paths are repository-relative, or `/` and `~/` for private notes; `scoped` names files looked up beside changed code. Commit `.devloop/review.md` or `.devloop/implement.md` to share guidance with a team. |
| `checks[].beforeReview` | Set `false` to run a check only after review. Default: checks run before review too. |
| Default budgets | Tokens, review rounds, minutes and other limits for future runs, in dashboard **Settings** or `limits` in the config. |
| `manualQA` | Holds the PR as a draft until you approve the tested revision. |
| `devloop run --base BRANCH` | Starts from and targets a branch other than the project default, for stacked work. Also a New Run field. |

## Browser QA sign-in

External browser QA currently requires the Claude provider for the QA agent, even when another provider implements and reviews the ticket. The QA agent cannot run page scripts. It can check an exact placeholder by hovering over the intended empty field using a matching CSS attribute selector. An accessible label alone does not verify placeholder text. Screenshots are optional.

Use a dedicated, minimally privileged synthetic test account and synthetic data only. Set `browser.external.login.syntheticAccount` to true to confirm this. Specify environment variable names in `login.email` and `login.password`, preferably without plaintext defaults. Set `login.form` with the path, email, password and submit selectors and a sign-in path pattern. Deployed application code receives credentials submitted to it. Only trust previews suitable for that account.

Devloop signs in with Playwright before each scenario and checks the page origin before filling or submitting and after login. A browser context route restricts HTTP requests by origin. A Chromium session checks each redirect hop on the guarded page, with service workers blocked. Treat separate targets such as popups, WebSockets and other network channels as outside this guarantee. The MCP browser uses the same guard and an allowed-origin setting. These controls do not provide network isolation. The signed-in page can display sensitive information or misleading instructions and the agent can perform actions permitted to the account.

The agent runs with a strict Playwright MCP config, selected interaction permissions, no built-in file or shell tools and session persistence disabled. Devloop removes temporary storage state and screenshots on normal completion, errors and cancellation. A forced termination can leave temporary files. A pass requires successful CLI completion, structured evidence and a matching deployed SHA.

### Local trust and retention

Keep the loopback dashboard on a trusted single-user machine. Local processes can read run details and initiate commands. Do not forward its port. Redaction covers known values and common token patterns, and cannot detect every secret or transform. Protect native transcripts, artifact files and the private directory. Review your checkout upstream and dependency changes before updating. Dashboard updates pull and can execute npm installation scripts. External QA runs a version-pinned Playwright MCP package through npx outside the project lockfile.
