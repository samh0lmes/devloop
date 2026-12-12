# Devloop

Devloop runs Linear tickets through implementation, independent review, local verification and GitHub pull request handoff. It runs on one Mac or Linux machine. A person makes final decisions and merges the PR.

## Setup with an agent

You can start this from any directory. Copy the prompt into your coding agent
and replace the placeholder with the clone URL from this repository’s **Code**
menu. The agent will help you sign in, install Devloop, and start the dashboard.
Open the dashboard URL it returns. For manual installation, see [Local setup](#local-setup).

```text
Help me install and configure Devloop for my project.
The Devloop clone URL is <paste the clone URL here>.

Find an existing Devloop checkout and reuse it if it matches this repository.
If I do not have a checkout yet, clone the repository into ~/devloop or another
unused directory, then work from that checkout.

Check GitHub sign-in with `gh auth status --hostname github.com`. If sign-in is
needed to clone the repository or access my project, run
`gh auth login --hostname github.com --web` in an interactive terminal, or give
me that exact command if I need to run it myself. Tell me how to complete the
browser sign-in, then verify that the GitHub account in my project profile can
access the project's repository.

Read the Local setup and Providers sections of README.md,
examples/config.example.json, and src/config.ts. Check that Node, Git,
GitHub CLI, and Docker are available. Install Devloop and build or select the
runner image for my provider choices.

Find my private config at `$DEVLOOP_HOME/config.json` or `~/.devloop/config.json`.
Use the existing profile if there is one. If Devloop is new, help me install it
and run `devloop init`. Preserve existing projects and run history. Ask only for
details you cannot infer, such as which project or provider I want. If Linear
still needs a key, guide me to Settings → Account → Security & Access in my
workspace to create a personal API key with Read access to the project's team.

Help me choose a provider and model for implementation, review, remediation,
and browser QA. Explain whether each choice should be an installation default,
a project override, or a one-off setting in New Run. Leave remediation inherited
and browser QA scripted-only unless I ask for separate providers for them.

For Codex, configure `codex.apiKeyEnv` or a file-backed `codex.authFile` and choose
a model and reasoning effort supported by my account. For Claude Code, configure
`claude.apiKeyEnv`, choose an explicit Claude model ID, and build or select a
runner image that includes Claude Code. Save variable names in the config and
tell me how to make the values available in my launcher shell. Never ask me to
paste credentials into chat or print their values.

Edit the private config and run `devloop doctor --project <project>`. Tell me
which checks passed and which setup steps still need my attention.

Run `devloop ui` yourself in the shell that has the configured environment and
leave the dashboard running. Give me the exact URL it prints as a clickable
link and tell me to open New Run. If you cannot launch it with my environment,
give me the exact launch command to run in my terminal and tell me to open the
URL it prints. Ask before starting a ticket or making a paid provider call.
```

## Local setup

Install Node 24.12 or later, Git, GitHub CLI and Docker. If you already have a
Devloop checkout, run the installation commands from it. For a fresh checkout,
replace `YOUR_DEVLOOP_CLONE_URL` with the URL from the repository’s **Code** menu.

```sh
git clone 'YOUR_DEVLOOP_CLONE_URL' ~/devloop
cd ~/devloop
npm ci
npm link
docker build -t devloop-runner:local .
devloop init
```

Edit `~/.devloop/config.json` using [the fictional example](examples/config.example.json). Set the GitHub repository and expected account, the matching local checkout, Linear workspace and team IDs, ticket prefixes, and your image and verification commands. Use the environment variable **names** in the config and set their values in the shell that launches Devloop. The `github.tokenEnv` field is optional when the configured account is already authenticated in GitHub CLI. Use read/write permissions for draft PRs, branches, and any configured GitHub Actions workflow.

```sh
devloop doctor --project demo
devloop ui
devloop run DEMO-123 --project demo
devloop run DEMO-124 --project demo
```

Open the loopback address printed by the UI command. The dashboard lists active tickets, their current stages, saved questions and decisions, logs, independent usage, and lifecycle controls. Workers inherit only the launcher environment available at startup. Keep the machine awake for background runs. Use `--foreground` to wait for a result.

The default `DEVLOOP_HOME` is `~/.devloop`. Choose an owner-only directory outside any Git checkout for another installation. Config, per-project SQLite databases, worktrees, logs, session transcripts and artifacts live there. Keep provider keys and private profiles outside the checkout. Run images, configured hooks, browser flows and test services are trusted local resources.

### Upgrading an existing installation

Finish or stop workers using the previous executable before upgrading. Keep the same `DEVLOOP_HOME`, project keys and directory paths. The current version reads existing configuration, run history and Codex sessions in place. Old runs keep their saved profiles and model choices, including the previous use of the implementation thread for fixes and scripted browser QA. New runs resolve their own configuration. `init` refuses to overwrite an existing profile.

## Providers

`models` accepts `implementation`, `review`, `remediation` and `qa`. Global defaults are overlaid by project settings and New Run selections or CLI flags. A run saves its resolved models and project credential references. Remediation inherits implementation settings by default and continues the same session when the provider and settings match. Different settings start a separate remediation session.

- **Codex** uses the existing SDK and its authenticated model catalog. Set `codex.apiKeyEnv` or `codex.authFile`. The file option is a read-only mount of an existing file-backed Codex login. Models and reasoning effort must be available to the configured account. [Codex model documentation](https://developers.openai.com/codex/models/)
- **Claude Code** uses the headless CLI with `claude.apiKeyEnv`. Build a runner with an explicit supported CLI release, for example `docker build --build-arg CLAUDE_CODE_VERSION=2.1.341 -t devloop-runner:claude .`, then set that project’s `image`. Use an explicit Claude model ID. Claude uses its default reasoning effort. Its tools can inspect code and edit the implementation worktree. Devloop runs shell verification and browser scripts. Devloop saves streamed token usage and reports incomplete invocations when the CLI stops before providing all telemetry. [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
- **Browser QA** executes configured scripts in a fresh browser container. Setting a QA provider also runs a read-only assessment of recorded observations against reviewed expectations. Scripted passes are required for browser verification. The default is scripted-only. Use `--scripted-qa` to opt out of the agent assessment for a run.

```sh
devloop run DEMO-125 --project demo --provider codex --model sol \
  --review-provider claude --review-model YOUR_CLAUDE_MODEL
devloop run DEMO-126 --project demo --remediation-provider codex \
  --remediation-model astra --qa-provider claude --qa-model YOUR_CLAUDE_MODEL
```

Codex and Claude authenticate independently. Claude uses an explicit API key and isolated session home. Agent containers receive the selected provider’s credentials. Verification and browser containers receive only configured application environment references. Reported usage includes provider, model, stage and implementation attempt. Budget limits are enforced on usage observed by Devloop.

For example, to use Codex for implementation and Claude Code for review, merge
this fragment into the project entry under `projects.<project>`. Set
`YOUR_CLAUDE_MODEL_ID` to a model available to your Anthropic account. Both
credential variables must be available in the shell that launches Devloop.

```json
{
  "image": "devloop-runner:claude",
  "codex": { "apiKeyEnv": "DEVLOOP_CODEX_KEY" },
  "claude": { "apiKeyEnv": "DEVLOOP_CLAUDE_KEY" },
  "models": {
    "implementation": { "provider": "codex", "model": "sol", "effort": "medium" },
    "review": { "provider": "claude", "model": "YOUR_CLAUDE_MODEL_ID" }
  }
}
```

## Concurrency and verification

Set `concurrency` in the private config. The default is 2 active workers across projects in an installation. At capacity, a start or resume returns an error and can be retried when a slot is free. Each run has its own Git repository, worktree, branch, container name, sessions, usage and state. A worker exclusively owns its ticket, and another profile for the same GitHub repository cannot execute that ticket simultaneously.

Every command has a fresh Docker container with its own filesystem mounts and loopback. App servers and browsers for one check share its container and use an in-container ready URL such as `http://127.0.0.1:3000`. Use a fresh browser context or profile for each flow. Devloop does not publish those ports on the host.

PostgreSQL, Redis and other services reached through configured environment references can be shared, including across projects. Devloop serializes setup, verification probes, checks, browser QA and teardown across the installation. Use dedicated test services and idempotent hooks. Scope persistent fixtures, caches, and test namespaces with `DEVLOOP_RUN_ID` or reset them within a serialized stage. The lease protects overlapping stages. External users of a shared service and separate Devloop installations need their own isolation.

Name each check and supply an argument vector. Setup and teardown also take argument vectors. Containers start in the run worktree. Bake project tooling into the configured image or install dependencies into the worktree during setup. The browser configuration includes path and label triggers, app startup commands, a loopback readiness URL and flow commands. Devloop substitutes `{ticket}` in flow arguments and supplies the reviewed scenarios as `DEVLOOP_QA_SCENARIOS`. Emit evidence for each scenario and use a nonzero exit for flow failures. Write screenshots and reports to `DEVLOOP_ARTIFACTS_DIR`, which points to that run’s private artifacts directory.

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

## Run controls

```sh
devloop status DEMO-123 --project demo
devloop logs DEMO-123 --project demo
devloop usage DEMO-123 --project demo
devloop pause DEMO-123 --project demo
devloop respond DEMO-123 "Use the seeded fixture." --resume --project demo
devloop retry DEMO-123 --stage checks --project demo
devloop cancel DEMO-123 --project demo
devloop delete DEMO-123 --confirm --project demo
```

Pausing releases the worker slot while preserving state. Cancellation is terminal and stops the worker’s own execution. Cancel an abandoned run that still appears active before deleting it. Deletion removes the run, its event history and usage ledger, and cleans generated session and context files where safe. Worktrees, Git repositories, local and remote branches, and PRs are retained. The CLI prints the retained path.

Budget overrides use repeated `--limit NAME=VALUE` flags. `devloop budget` changes the limits of a stopped run. Project defaults and one-off limits are documented by the [configuration schema](src/config.ts). Devloop pins the Git revision for each review, verification and CI check before requesting review.

For a prepared Codex run, `devloop doctor TICKET` tests the runner sandbox without inference. If a Docker installation blocks bubblewrap's namespace setup, `devloop doctor TICKET --enable-bwrap` can test the bundled profile before applying it to that local project. See [the profile notice](runtime/NOTICE).

## Tests

Run `npm run check` and `npm test`. Set `DEVLOOP_TEST_CHROMIUM` to a Chromium executable to run browser and dashboard UI tests. The integration fixtures use fictional projects and simulate external services and model responses. A live provider smoke test requires an authenticated account and an available model.
