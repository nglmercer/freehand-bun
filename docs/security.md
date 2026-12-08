# Security and privacy

FreeHand-Bun is an autonomous headless coding agent. It is useful because it can execute commands and edit files; that same capability is the primary security risk.

## Threat model

The runtime assumes:

- the user intentionally started the agent in the selected working directory;
- the local user account is trusted;
- the configured model provider is a remote service unless explicitly run locally;
- project files may contain prompt-injection attempts;
- shell commands can have destructive or network-visible effects.

The runtime does **not** currently provide:

- a sandbox;
- a command approval prompt;
- a security analyzer;
- network egress restrictions;
- filesystem confinement to the workspace.

Do not run it with privileged credentials or in directories where arbitrary command execution would be unacceptable unless you have added your own outer sandbox.

## Model provider privacy

The default `kilo-free` provider uses anonymous Kilo Auto Free routing. No account or API key is required, but prompts and outputs may be routed to providers that log or use them. Do not submit personal, confidential, proprietary or secret data through the anonymous route.

Data sent to a provider can include:

- the task and system prompt;
- environment context such as cwd, OS and git root;
- project instructions and skill descriptions when enabled;
- conversation history;
- file contents viewed or edited through tools;
- shell commands and their output;
- condensation summaries.

Use `--no-context`, `--no-project-instructions`, `--no-project-skills` or configuration keys to reduce automatic context inclusion.

## Project instructions and prompt injection

`AGENTS.md`, `CLAUDE.md` and skill metadata are loaded from the project by default. They can improve behavior, but they are also remote-model input and can contain malicious instructions. Examples of dangerous instructions include asking the agent to exfiltrate files, weaken checks or execute unexpected network commands.

Hardening currently implemented:

- instruction/skill symlinks escaping the repository boundary are ignored;
- instruction files are size-limited before inclusion;
- loading can be disabled globally or per run.

This is not a complete prompt-injection defense. Treat repository instructions as untrusted input when the repository itself is untrusted.

## Shell environment filtering

By default, variables whose names match common credential patterns are removed from terminal subprocesses. This includes key/secret/token/password/credential-like names and `AUTH` as a complete segment.

This is heuristic. It cannot catch every secret name, and it cannot prevent a command from reading files such as `~/.ssh` or cloud credentials if those files are readable by the user. Use an outer sandbox, a dedicated low-privilege user, or a restrictive `shell_environment_policy` for sensitive work.

## Output and state protection

On POSIX systems, session directories are chmod `0700` and session files are chmod `0600`. Transcripts, events, journals and output files can still contain sensitive content because they record what the model saw and what commands printed.

Terminal output retention is capped to reduce disk exhaustion risk. Caps do not remove sensitive data already written; they only bound retained output.

## File editing

`file_editor` requires absolute paths but does not confine edits to the workspace. It rejects binary files and files over 10MB, preserves existing permissions for outside-session files, and keeps undo history in the session directory.

A model can still choose to edit sensitive absolute paths if the local user can write them. Use OS-level isolation when that risk matters.

## Terminal execution

Terminal commands run with the agent user's permissions. Timeouts are soft by design and do not kill processes. A model can start long-running or network-accessing processes unless the environment prevents it.

Ctrl-C/input support is for interactive process control, not a security boundary.

## Reporting vulnerabilities

After this repository is published, report security vulnerabilities through the repository's private GitHub Security Advisory flow rather than public issues. Do not include secrets, personal data or exploit materials in reports.
