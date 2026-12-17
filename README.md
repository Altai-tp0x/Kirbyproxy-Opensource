# OpenSource Proxy

Minecraft proxy panel + France gateway.

This repository contains only the parts needed to run the panel and the FR gateway:

- `frontend/` — Express panel, SQLite database, auth, license keys, route management and dashboard.
- `gateway-fr/` — Minecraft protocol gateway that listens on the route ports defined in the panel database and tunnels connections through SOCKS5 proxies.

No credentials are included. Every secret and proxy login is read from environment variables.

## Comparable services

This project can be compared to:

- [BitProxy](https://bitproxy.win/)
- [LiquidProxy](https://liquidproxy.net/)

## Requirements

- Node.js 20+ and npm
- Build tools for `sqlite3` native module (`python3`, `make`, `g++`) if no prebuilt binary is available
- A Cloudflare zone and API token with DNS edit permission (for creating route subdomains)
- A SOCKS5 proxy provider with datacenter and residential endpoints
- Optional: `ufw` and root privileges if the panel should open/close route ports automatically
- Optional: SMTP server, Cloudflare Turnstile, ipinfo.io token and Discord webhook

## Hosting recommendations

Hosts that work well:

- [OVHcloud](https://www.ovhcloud.com/) — reliable default choice.
- [Frantech](https://frantech.ca/) — works fine as an alternative if you do not want to do OVH kyc (Know Your Customer). It has a mixed reputation because of abuse reports, and some IP ranges can be blocked by certain ISPs, but overall it works well.

Hosts to avoid:

- [Play2Go](https://play2go.cloud/) — the Germany VPS worked at first, but it randomly broke and was not stable.

## Proxy providers

Good tier:

- [Vital Data](https://www.vital-data.io/)
- [Evomi](https://evomi.com/)

Mid tier:

- [OP.WTF](https://op.wtf/) — slower and sometimes unreliable (last tested around 4 months ago). It is a reseller of [ProxyRise](https://proxyrise.com/). OP.WTF was also found advertising in a botnet/C2 channel.
- [ProxyRise](https://proxyrise.com/) — listed in the mid tier based on the same provider relationship noted above.

## Standalone no-domain mode (UNTESTED)

If you do not want to use a domain, Cloudflare, or the web panel, use the `standalone/` folder. It runs a Node.js CLI and the proxy gateway in one process. You create routes from the terminal and Minecraft clients connect directly to `YOUR_SERVER_IP:<port>` — no website or DNS record is needed.

See [standalone/README.md](standalone/README.md). **This mode is UNTESTED.**

## Installation

```bash
cd frontend
npm install

cd ../gateway-fr
npm install
```

## Frontend setup

The panel reads its configuration from environment variables. Minimum production setup:

```bash
cd frontend

JWT_SECRET="$(openssl rand -hex 32)" \
ADMIN_SECRET="$(openssl rand -hex 32)" \
INTERNAL_TOKEN="$(openssl rand -hex 32)" \
ADMIN_USERNAMES="youradmin" \
DB_PATH="./panel.db" \
CF_API_TOKEN="your-cloudflare-api-token" \
CF_ZONE_ID="your-cloudflare-zone-id" \
CF_BASE_DOMAIN="example.com" \
SERVER_IP="PUTURIP" \
node server.js
```

The panel listens on port `3000` by default.

### Frontend environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP port for the panel |
| `DB_PATH` | No | `frontend/panel.db` | SQLite database path. Point the gateway to the same file. |
| `JWT_SECRET` | Yes | Random per start | Signs session cookies. Set a fixed value so sessions survive restarts. |
| `ADMIN_SECRET` | Yes | empty | Secret for `POST /api/admin/users` bootstrap endpoint. Empty disables the endpoint. |
| `ADMIN_USERNAMES` | No | empty | Comma-separated usernames that become `admin` on register or admin user creation. |
| `INTERNAL_TOKEN` | Yes | empty | Required header `x-internal-token` for `/api/internal/*`. Empty rejects all internal calls. |
| `CF_API_TOKEN` | Yes | empty | Cloudflare API token with DNS edit permissions |
| `CF_ZONE_ID` | Yes | empty | Cloudflare zone ID for the base domain |
| `CF_BASE_DOMAIN` | No | `example.com` | Base domain for generated route subdomains |
| `SERVER_IP` | Yes | empty | Public IPv4 of the FR gateway VPS (`PUTURIP`). Used as the DNS A record target. |
| `CF_TURNSTILE_SITE_KEY` | No | empty | Cloudflare Turnstile site key injected into the auth page. Empty disables the widget. |
| `CF_TURNSTILE_SECRET` | No | empty | Cloudflare Turnstile secret. Empty skips CAPTCHA verification. |
| `SMTP_HOST` | No | empty | SMTP host. Empty skips sending mail. |
| `SMTP_PORT` | No | `587` | SMTP port |
| `SMTP_SECURE` | No | `false` | `true` for implicit TLS (port 465) |
| `SMTP_USER` | No | empty | SMTP username |
| `SMTP_PASS` | No | empty | SMTP password |
| `SMTP_FROM` | No | `OpenSource Proxy <no-reply@example.com>` | From header |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | No | `true` | Set `false` only for self-signed SMTP certificates |
| `IPINFO_TOKEN` | No | empty | ipinfo.io token for login geo lookup |
| `DISCORD_WEBHOOK_URL` | No | empty | Discord webhook for panel events. Empty disables webhook logging. |
| `COOKIE_SECURE` | No | `true` | Set `false` for plain HTTP localhost testing |
| `COOKIE_DOMAIN` | No | `.` + `CF_BASE_DOMAIN` | Set empty for localhost/host-only cookies |
| `CORS_ORIGINS` | No | empty | Extra comma-separated allowed origins |

Notes:

- The database schema is created automatically on first start. Route DNS records are created through Cloudflare, and route ports are opened/closed with `ufw` by the panel process.
- Accounts with an email address need SMTP configured for new-IP login verification. Accounts without an email skip that check.

## Gateway setup (France)

The gateway reads routes from the same SQLite database as the panel and listens on each route's allocated port.

```bash
cd gateway-fr

SERVER_LOCATION=fr \
DB_PATH="../frontend/panel.db" \
SERVER_IP="PUTURIP" \
CF_API_TOKEN="your-cloudflare-api-token" \
CF_ZONE_ID="your-cloudflare-zone-id" \
CF_BASE_DOMAIN="example.com" \
PROXY_DC_HOST="dc-proxy.example.com" \
PROXY_DC_PORT="2002" \
PROXY_DC_USERNAME="your-dc-username" \
PROXY_DC_PASSWORD="your-dc-password_country-{country}" \
PROXY_RES_HOST="res-proxy.example.com" \
PROXY_RES_PORT="1002" \
PROXY_RES_USERNAME="your-residential-username" \
PROXY_RES_PASSWORD="your-residential-password_country-{country}" \
DISCORD_WEBHOOK_URL="" \
node index.js
```

### Gateway environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `SERVER_LOCATION` | No | `fr` | Gateway location key. Must match `routes.location` in the panel DB. |
| `DB_PATH` | No | `../frontend/panel.db` | Path to the panel SQLite database (read-only) |
| `SERVER_IP` | Yes | empty | Public IPv4 used for Cloudflare route DNS records (`PUTURIP`) |
| `CF_API_TOKEN` | Yes | empty | Cloudflare API token |
| `CF_ZONE_ID` | Yes | empty | Cloudflare zone ID |
| `CF_BASE_DOMAIN` | No | `example.com` | Base domain for routes |
| `ROUTE_TARGET_PORT` | No | `1234` | Port returned by the gateway route API |
| `STATUS_PORT` | No | `1337` | Local status/route API port (bound to `127.0.0.1`) |
| `DEFAULT_TARGET_HOST` | No | `example.com` | Fallback target host when no route matches |
| `DEFAULT_TARGET_PORT` | No | `25565` | Fallback target port |
| `PROXY_DC_HOST` | Yes | empty | Datacenter SOCKS5 proxy host |
| `PROXY_DC_PORT` | No | `2002` | Datacenter SOCKS5 proxy port |
| `PROXY_DC_USERNAME` | Yes | empty | Datacenter proxy username |
| `PROXY_DC_PASSWORD` | Yes | empty | Datacenter proxy password template; `{country}` is replaced with each pool country code (e.g. `FR`) |
| `PROXY_RES_HOST` | Yes | empty | Residential SOCKS5 proxy host |
| `PROXY_RES_PORT` | No | `1002` | Residential SOCKS5 proxy port |
| `PROXY_RES_USERNAME` | Yes | empty | Residential proxy username |
| `PROXY_RES_PASSWORD` | Yes | empty | Residential proxy password template; `{country}` is replaced per pool |
| `DISCORD_WEBHOOK_URL` | No | empty | Discord webhook for gateway events. Empty disables webhook logging. |

Proxy password examples:

- `mypassword_country-{country}` becomes `mypassword_country-FR`, `mypassword_country-US`, etc.
- `mypassword` stays the same for every pool.

## First admin account and license key

1. Set `ADMIN_SECRET` and add your username to `ADMIN_USERNAMES`, then start the panel.
2. Create the first admin account:

```bash
curl -X POST http://127.0.0.1:3000/api/admin/users \
  -H "Content-Type: application/json" \
  -d '{"adminSecret":"YOUR_ADMIN_SECRET","username":"youradmin","password":"a-strong-password"}'
```

3. Open `http://127.0.0.1:3000/admin` and log in with that account.
4. Generate license keys from the admin panel.
5. Users register at `http://127.0.0.1:3000/auth` with a license key, then create routes from the dashboard.

## Local development with plain HTTP

For localhost testing without HTTPS, disable secure cookies:

```bash
# panel
cd frontend
PORT=3000 \
DB_PATH="./panel.db" \
JWT_SECRET="local-dev-secret" \
ADMIN_SECRET="local-admin-secret" \
INTERNAL_TOKEN="local-internal-token" \
ADMIN_USERNAMES="admin" \
COOKIE_SECURE=false \
COOKIE_DOMAIN="" \
node server.js

# gateway (second terminal)
cd gateway-fr
SERVER_LOCATION=fr \
DB_PATH="../frontend/panel.db" \
SERVER_IP="PUTURIP" \
PROXY_DC_HOST="" PROXY_DC_USERNAME="" PROXY_DC_PASSWORD="" \
PROXY_RES_HOST="" PROXY_RES_USERNAME="" PROXY_RES_PASSWORD="" \
node index.js
```

## Production notes

- Put the panel behind a TLS reverse proxy (Nginx, Caddy, etc.) and keep the database path identical in both processes.
- The panel calls `ufw allow <port>/tcp` and `ufw delete allow <port>/tcp`; run it with the privileges required for `ufw` or pre-provision firewall rules.
- The gateway status/route API listens on `127.0.0.1:1337` only. Do not expose it publicly.
- Use a process manager such as PM2 or systemd. Example with PM2:

```bash
pm2 start server.js --name proxy-panel --cwd frontend
pm2 start index.js --name gateway-fr --cwd gateway-fr
pm2 save
```

Pass the same environment variables through the process manager or an environment file; never commit `.env` files.

## Repository layout

```text
frontend/
  public/           # landing, auth, dashboard, admin, changelog, tos pages
  server.js         # panel API and server
  package.json
gateway-fr/
  src/              # SOCKS5 connector, proxy pool, Minecraft packet/session handling
  index.js          # gateway entry point
  package.json
standalone/         # no-domain CLI + gateway (UNTESTED)
  cli.js            # interactive .create/.list/.delete CLI
  gateway.js        # route persistence and port listeners
  src/              # standalone gateway modules
  package.json
  README.md
```
