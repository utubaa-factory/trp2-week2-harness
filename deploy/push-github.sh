#!/bin/sh
# Pushes main (and tags) from the server's bare repo to github.com/utubaa-factory/trp2-week2-harness,
# authenticated as the harness's GitHub App. The installation token goes into a git header through
# environment variables only: it never appears on a command line, in a file or in the output.
set -u
cd /srv/trp2-harness
TOK=$(docker exec -w /app trp2-harness-1 node_modules/.bin/tsx -e '
import("./src/github/app.ts").then(async ({ createGitHubApp, githubConfigFrom }) => {
  process.stdout.write(await createGitHubApp(githubConfigFrom(process.env)).token());
}).catch((e) => { console.error("token failed:", e.message); process.exit(1); });')
[ -n "$TOK" ] || { echo "no token" >&2; exit 1; }
H=$(printf 'x-access-token:%s' "$TOK" | base64 -w0)
unset TOK
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $H" \
  git -C repo.git push https://github.com/utubaa-factory/trp2-week2-harness.git main:main --tags 2>&1 | grep -iv authorization
