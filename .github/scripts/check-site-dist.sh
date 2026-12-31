#!/usr/bin/env bash
# Sanity checks on website/dist before a deploy. Run from website/ after a build.
set -euo pipefail
fail() { echo "::error::$*"; exit 1; }

[ -s dist/media/promo.mp4 ] || fail "dist/media/promo.mp4 is missing: the film didn't make it into the build"
[ -s dist/media/promo.jpg ] || fail "dist/media/promo.jpg (the film's poster) is missing"
grep -q 'src="/media/promo.mp4?v=' dist/index.html || fail "index.html has no film section"
grep -q '<link rel="canonical" href="https://404agent.dev/">' dist/index.html || fail "index.html has no canonical link to https://404agent.dev/"
grep -q '<meta property="og:image" content="https://404agent.dev/og.jpg">' dist/index.html || fail "og:image isn't https://404agent.dev/og.jpg"

sh -n dist/install.sh || fail "install.sh is missing or broken"
grep -q "404-agent-windows-x64.zip" dist/install.ps1 || fail "install.ps1 is missing"
# PowerShell 5 reads a script without a byte order mark in the computer's own code page.
! LC_ALL=C grep -q "[^ -~[:space:]]" dist/install.ps1 || fail "install.ps1 has more than plain ASCII in it"

# Workers static assets: 25 MiB per file.
big=$(find dist -type f -size +25M)
[ -z "$big" ] || fail "over the 25 MiB per-file asset limit: $big"

echo "dist ok: film $(du -h dist/media/promo.mp4 | cut -f1), $(find dist -type f | wc -l) files"
