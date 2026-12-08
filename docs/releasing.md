# Release process

This project is not currently published. This checklist is the local publishing-readiness process for the first and subsequent releases.

## Before publishing the repository

1. Confirm the intended license and copyright owner. The repository currently uses MIT in `LICENSE`.
2. Confirm whether the package should remain private to npm. `package.json` currently has `"private": true`; this prevents accidental npm publication but does not prevent publishing the source repository.
3. Review `README.md`, `docs/security.md` and current limitations for accuracy.
4. Ensure no session directories, transcripts, logs or credentials are committed.
5. Decide whether Windows/macOS runtime verification is required for the first public release.

## Validation checklist

Run from a clean checkout:

```bash
bun install
bun run typecheck
bun test
bun run check
bun run build
bun run build:all
```

Expected offline baseline at the time this document was written: 32 tests and 176 assertions.

For a live provider smoke test, use a temporary session outside the repository and do not commit the output. Anonymous free routing requires no key but is rate-limited:

```bash
tmp=$(mktemp -d)
cd "$tmp"
FREEHAND_SESSION="$tmp" /path/to/freehand "Call finish with exactly RELEASE_SMOKE_OK"
cat "$tmp/log/result.md"
```

## Binary artifacts

`bun run build:all` creates:

```text
dist/freehand-linux-x64
dist/freehand-darwin-arm64
dist/freehand-windows-x64.exe
```

The files in `dist/` and the root `freehand` binary are gitignored. Attach them to a release rather than committing them.

Generate checksums before uploading:

```bash
bun run checksums
```

The script writes `dist/SHA256SUMS.txt` using `sha256sum` or macOS `shasum`. Record the version and commit in the release notes.

## Versioning

Before the first public release, the version can remain `0.1.0`. After publication, use semantic versioning:

- patch: bug fixes and hardening without behavior changes;
- minor: backward-compatible runtime/tool/configuration additions;
- major: breaking provider, transcript, event-schema or CLI changes.

Update `package.json` and `CHANGELOG.md` together.

## Release notes should include

- behavioral changes visible to users;
- provider/configuration compatibility notes;
- platform verification status;
- test/build commands run;
- binary sizes and SHA256 sums;
- known limitations and security warnings.

## Post-release hardening priorities

The current code is functional on Linux, but these are the highest-value pre-1.0 items:

1. runtime-test Windows and macOS terminal backends;
2. add a minimal risk/confirmation policy;
3. dogfood the binary on real coding tasks;
4. decide whether project instructions should remain enabled by default in untrusted repositories;
5. improve terminal rendering for full-screen/progressive terminal applications.
