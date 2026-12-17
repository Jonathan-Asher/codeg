# Mistral Vibe

Codeg connects directly to [Mistral Vibe](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides) by running its own ACP server, `vibe-acp`, over stdio. Sessions are served by Mistral's agent itself, so they draw on your Vibe allowance like the `vibe` CLI does. This is not Mistral's models routed through Pi, OpenCode or another adapter.

## Setup

Vibe needs Python 3.12 or newer and is installed with [uv](https://docs.astral.sh/uv/) on the machine running Codeg's backend. For server deployments, installing it on the browser's machine is not enough.

```sh
uv tool install mistral-vibe
```

This puts `vibe`, `vibe-acp` and `vibe-app-server` in uv's tool directory (`~/.local/bin`). Codeg finds `vibe-acp` there even when that directory is not on the PATH a desktop app inherits. In Agent Settings, the Version Status card runs the same command for you (Install), and `uv tool upgrade mistral-vibe` for Upgrade. When uv itself is missing, the uv check offers to install Codeg's own copy first. Codeg needs Vibe 3.2.0 or newer and refuses an older install with an upgrade message.

Then sign in once, in a terminal on the same machine:

```sh
vibe --setup
```

It opens Mistral's sign-in in the browser and stores the login the way Vibe always does (the OS keyring or `~/.vibe/.env`). Codeg never signs Vibe in, never asks for a key, and never copies credentials. Agent Settings shows a "Mistral sign-in" check, asked of `vibe-acp` itself (its `_auth/status` method, which opens no session), and how to sign in when it fails. A conversation started while Vibe is signed out fails with "could not start a session: it has no usable credential"; sign in, then reopen it.

## Billing: no API keys

Since Mistral's December 2026 change, calls made with an API key from a third-party tool count against the plan's small monthly API allowance, while sessions served by Vibe's own agent use the Vibe allowance. A `MISTRAL_API_KEY` in `vibe-acp`'s environment makes Vibe use that key. Codeg therefore removes `MISTRAL_API_KEY`, and every other `MISTRAL_*` variable naming a key, token or secret (including `MISTRAL_API_KEY_ENV`), from Vibe's environment at every launch. This applies to variables inherited from Codeg's own environment and to ones set in the agent's settings. Model-provider bindings are not offered for Vibe.

A key stored by `vibe --setup` itself (the "Register your API key" path) is Vibe's own login and is used as such. The usage card below says when the account is a key billed per use rather than a Vibe plan.

## Modes, models and thinking

Vibe's approval policies are its session modes, with Vibe's names: Ask, Accept edits, Smart approve (Vibe's default) and Auto approve. They are per conversation.

Models and thinking levels are whatever `vibe-acp` advertises as ACP config options; Codeg hardcodes none. In Vibe 3.2.x there is no per-session model: choosing a model or thinking level writes `active_model` to the shared `~/.vibe/config.toml`, which also changes the default of the `vibe` CLI and of new sessions. The picker says so under both selectors.

When Vibe asks a question (its `ask_user_question` tool), it arrives as an ACP form and shows as Codeg's question card. Codeg advertises form support for Vibe because Vibe offers that tool only to clients that do.

## Sessions, tools and MCP

Codeg records its own ACP transcripts for conversations started in Codeg; Vibe's own session store is not imported. Vibe runs its own file and shell tools, so permission requests arrive as ACP permission prompts. Vibe does not report sub-agent activity over ACP.

Vibe loads the MCP servers in its own configuration. Servers assigned to Vibe on Codeg's MCP page are kept in `mcp/mistral_vibe.json` in Codeg's data directory and forwarded on `session/new` and `session/load`, together with Codeg's collaboration companion. Vibe 3.2.4 accepts stdio and HTTP servers over ACP, not SSE. Codeg does not edit Vibe's own configuration.

Skills are managed through Vibe itself (`.vibe/skills`, `.agents/skills` and its plugins).

## Usage page

The Subscription usage page shows a Mistral Vibe card once `vibe-acp` is installed: the share of this month's Vibe allowance used, when it resets, the plan, and whether pay-as-you-go is on. The numbers are the ones Vibe's own `/usage` screen shows. Codeg starts `vibe-acp`, opens an empty session in a temporary directory, calls its `_account/read` method, and closes it. No prompt is sent, so reading it spends nothing. Answers are reused for five minutes. This is separate from the Mistral card, which estimates the API credits used through Pi.

## Resources

Each `vibe-acp` process uses about 160–280 MB.

## Validation baseline

Checked live against `mistral-vibe` 3.2.4 on macOS, signed out:

- `initialize`: protocol version 1, agent `@mistralai/mistral-vibe` 3.2.4, session loading, image and embedded-context prompts, HTTP MCP (no SSE), session list, delete, fork, resume and close, and `logout`.
- Auth methods: `browser-auth`, plus a terminal method (`vibe-acp --setup`) for clients that opt in.
- `_auth/status` without a session: `{"authenticated": false, "authState": "signed_out"}`.
- `session/new` while signed out: error `-32000` "Sign in to Mistral to continue." (ACP `authRequired`).

## References

- [Use Vibe in other IDEs (Mistral docs)](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides)
- `docs/acp-setup.md` in the mistral-vibe repository
