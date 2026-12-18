# Server setup (shared host 156.67.103.57)

The host also runs production apps (restaurant platform, invoice app, a Next.js app on :3002, a Node
app on :3001, MySQL, Postgres). The harness must not affect them.

## Layout
- `/srv/trp2-harness/repo.git`: bare repo; the laptop pushes here (`git push server main`). `main` is the published branch (github.com/utubaa-factory/trp2-week2-harness); `plan-1-interim` is the pre-publication history, kept unchanged. Publish with `ssh root@156.67.103.57 sh /srv/trp2-harness/app/deploy/push-github.sh`.
- `/srv/trp2-harness/app`: checkout the container is built from.
- `/srv/trp2-harness/.env`: secrets (mode 600, root). Never committed.
- `/srv/trp2-harness/secrets/github-app.pem`: GitHub App `trp2-harness` key (App 6281287, installation 194425564, org utubaa-factory). Owned by the container user 10001:10001, dir 700, file 600, mounted read-only at `/app/secrets`. Check with `docker exec trp2-harness-1 npx tsx src/github/check.ts`.
- `/srv/trp2-harness/{state,captures,versions,records}`: volumes, owned by uid 10001 (container user).

## Deploy
```sh
cd /srv/trp2-harness/app && git pull -q && docker compose -p trp2 -f deploy/compose.yaml up -d --build
curl -s 127.0.0.1:8130/healthz        # {"ok":true}
```
Container: `trp2-harness-1`, bound to `127.0.0.1:8130`, `mem_limit 4g`, `cpus 3`.

## Public address (done 2026-12-14)
- DNS: `harness.utubaasystems.com`, proxied by Cloudflare. Cloudflare reaches the origin on **443**.
- New file only: `/etc/nginx/sites-available/harness.utubaasystems.com.conf` (copy of
  `deploy/nginx/harness.utubaasystems.com.conf`), symlinked into `sites-enabled`.
- Certificate: `certbot certonly --webroot -w /var/www/html -d harness.utubaasystems.com`
  (same method as restaurant.utubaasystems.com; dry run first). Renews with the host's certbot timer.
- Applied with `nginx -t` then `systemctl reload nginx` (graceful).
- Checked after: harness `https://harness.utubaasystems.com/healthz` → `{"ok":true}`; existing sites
  restaurant 200, invoice 200, utubaasystems.com 301 (to www), utsolutionsplc.com/admin 200
  (its root returns 404 from the app itself on :3001, also before this change).

## Cloudflare limits that affect the contract
- Cloudflare ends a proxied request after **100 s**. Halden's delivery deadline is 120 s, so the
  traffic channel answers `deferred` at **90 s** at the latest.
- If Sim Hours calls are ever challenged or blocked by Cloudflare bot protection, set this DNS record
  to "DNS only" (grey cloud) and keep the origin certificate.

## Never
`docker system prune`, removing images/volumes outside project `trp2`, editing other nginx files,
restarting nginx, touching MySQL/Postgres.
