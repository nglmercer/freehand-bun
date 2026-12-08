# Security policy

## Scope

FreeHand-Bun is an autonomous agent runtime that can execute shell commands and edit files. Security issues include unexpected privilege escalation, credential disclosure caused by runtime behavior, unsafe default context inclusion, and incorrect handling of session state permissions.

The intended threat model and current limitations are documented in [docs/security.md](docs/security.md).

## Reporting

After this repository is published, use the repository's private GitHub Security Advisory flow instead of opening a public issue. Do not include secrets, personal data or unnecessary exploit material in a report.

Until publication, keep vulnerability reports private to the maintainer.

## Supported versions

No public release exists yet. Once releases exist, only the latest minor release is expected to receive security fixes unless the release notes state otherwise.
