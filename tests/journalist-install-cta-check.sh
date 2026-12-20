#!/usr/bin/env bash
# README documents the shared Engine path; retired localhost configurators stay removed.
set -euo pipefail
cd "$(dirname "$0")/.."

fail=0
note() { printf 'FAIL  %s\n' "$1"; fail=1; }

if [ -e setup.html ]; then
  note "setup.html must be deleted; do not leave a curl|bash stub"
fi
if [ -e install/configure.html ]; then
  note "install/configure.html must be deleted; both credential paths use Engine outside Spotlight"
fi

BOOTSTRAP='https://navigator.indicator.media/api/artifacts/bootstrap/bsig/<platform>'

if ! grep -qF "$BOOTSTRAP" README.md; then
  note "README.md missing public Engine bootstrap descriptor"
fi
if ! grep -qF 'bsig configure plan spotlight' README.md; then
  note "README.md missing the single Engine planning path"
fi
if ! grep -qF 'bsig keys list' README.md; then
  note "README.md missing open-source credential ID discovery"
fi
if grep -qF "$BOOTSTRAP" install-spotlight.sh; then
  note "install-spotlight.sh must remain a fail-closed pointer, not a second bootstrap path"
fi

[ "$fail" = "0" ] && echo "journalist install CTA checks passed" || exit 1
