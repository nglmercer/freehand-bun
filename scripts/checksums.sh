#!/bin/sh
set -eu

cd "$(dirname "$0")/../dist"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum freehand-* > SHA256SUMS.txt
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 freehand-* > SHA256SUMS.txt
else
  echo "error: neither sha256sum nor shasum is available" >&2
  exit 1
fi

cat SHA256SUMS.txt
