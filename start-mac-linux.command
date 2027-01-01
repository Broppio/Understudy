#!/bin/sh
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null; then
  echo "Understudy needs Node.js. Install the LTS version from https://nodejs.org, then run this again."
  exit 1
fi
(sleep 2; open http://localhost:4747 2>/dev/null || xdg-open http://localhost:4747 2>/dev/null) &
exec node server.js
