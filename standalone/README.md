# Standalone No-Domain CLI (UNTESTED)

> **UNTESTED:** This entire standalone folder is new and has not been tested end-to-end yet. Treat it as experimental.

This folder is a self-contained, no-website, no-domain version of the gateway.

- No frontend panel, no account system, no SQLite database, and no Cloudflare/DNS setup are required.
- One Node.js process runs an interactive CLI and the Minecraft proxy gateway.
- Routes are saved in `routes.json` and restored when the process starts again.
- Minecraft clients connect directly to `YOUR_SERVER_IP:<listenPort>` — you do not need a domain.

## Requirements

- Node.js 20+
- A server/VPS with the route ports reachable from the internet (open them in your firewall/provider panel)
- A SOCKS5 proxy provider with datacenter and/or residential endpoints configured through environment variables

No npm dependencies are needed; the folder only uses Node.js built-in modules.

## Run

```bash
cd standalone
node cli.js
```

Or:

```bash
npm start
```

Set `PUBLIC_IP` (or `SERVER_IP`) so the CLI can print ready-to-copy connection addresses:

```bash
PUBLIC_IP=PUTURIP node cli.js
```

## Environment variables

All proxy credentials are read from the environment. Nothing is hardcoded.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PROXY_DC_HOST` | For datacenter routes | empty | Datacenter SOCKS5 proxy host |
| `PROXY_DC_PORT` | No | `2002` | Datacenter SOCKS5 proxy port |
| `PROXY_DC_USERNAME` | For datacenter routes | empty | Datacenter proxy username |
| `PROXY_DC_PASSWORD` | For datacenter routes | empty | Datacenter proxy password template; `{country}` is replaced with the pool country code (e.g. `FR`) |
| `PROXY_RES_HOST` | For residential routes | empty | Residential SOCKS5 proxy host |
| `PROXY_RES_PORT` | No | `1002` | Residential SOCKS5 proxy port |
| `PROXY_RES_USERNAME` | For residential routes | empty | Residential proxy username |
| `PROXY_RES_PASSWORD` | For residential routes | empty | Residential proxy password template; `{country}` is replaced per pool |
| `PUBLIC_IP` / `SERVER_IP` | No | empty | Public IP shown in connection hints (e.g. `PUTURIP`) |
| `LISTEN_HOST` | No | `0.0.0.0` | Address the gateway listeners bind to |
| `ROUTES_PATH` | No | `standalone/routes.json` | Where routes are saved |
| `PORT_MIN` / `PORT_MAX` | No | `10000` / `60000` | Range used when a route port is auto-selected |
| `SERVER_LOCATION` | No | `fr` | Label used in gateway logs and webhook events |
| `DISCORD_WEBHOOK_URL` | No | empty | Optional Discord webhook; empty disables it |

Example:

```bash
cd standalone

PROXY_DC_HOST="dc-proxy.example.com" \
PROXY_DC_PORT="2002" \
PROXY_DC_USERNAME="your-dc-username" \
PROXY_DC_PASSWORD="your-dc-password_country-{country}" \
PROXY_RES_HOST="res-proxy.example.com" \
PROXY_RES_PORT="1002" \
PROXY_RES_USERNAME="your-residential-username" \
PROXY_RES_PASSWORD="your-residential-password_country-{country}" \
PUBLIC_IP="PUTURIP" \
node cli.js
```

If you prefer an env file, Node 20+ can load one directly: `node --env-file=.env cli.js`.

## CLI commands

```text
.create server <host[:port]> proxy type <proxySpec> [listenPort]
.create <host[:port]> <proxySpec> [listenPort]
.list
.delete <listenPort>
.help
.quit
```

Examples:

```text
.create server play.example.com:25565 proxy type resi-fr
.create server play.example.com:25565 proxy type resi-fr 10000
.create play.example.com:25565 resi-fr
.create play.example.com resi fr 10000
.create server play.example.com proxy type dc-fr 10001
.delete 10000
.list
```

- `<host[:port]>` is the Minecraft server you want to route to. Port defaults to `25565`.
- If `listenPort` is omitted, a free port between `PORT_MIN` and `PORT_MAX` is chosen automatically.
- The route is saved to `routes.json` immediately and starts listening right away.

Supported `proxySpec` values:

| Type | Regions |
| --- | --- |
| Residential (`resi-*`) | `resi-fr`, `resi-gb`, `resi-de`, `resi-es`, `resi-it`, `resi-us`, `resi-ca`, `resi-au` |
| Datacenter (`dc-*`) | `dc-fr`, `dc-gb`, `dc-de`, `dc-pl`, `dc-us`, `dc-ca`, `dc-au` |

`uk` can be used as an alias for `gb` (for example `resi-uk`).

## Connecting in Minecraft

After creating a route, connect to:

```text
YOUR_SERVER_IP:<listenPort>
```

For example, if `PUBLIC_IP=PUTURIP` and the route was created on port `10000`, connect to `PUTURIP:10000`. Make sure that port is open in your firewall. No DNS record or domain is needed.

## Routes file

`routes.json` stores routes in this shape:

```json
{
  "routes": [
    {
      "targetHost": "play.example.com",
      "targetPort": 25565,
      "proxyType": "residential",
      "proxyRegion": "France",
      "listenPort": 10000,
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

You can edit it while the CLI is stopped if needed. Invalid JSON or an invalid route will stop startup with an error rather than being ignored.

## Notes and limitations

- This mode is marked **UNTESTED**.
- It is a CLI-only gateway: there is no web panel, license key system, or user management. Anyone who can run the process can manage routes.
- Only Minecraft Java protocol traffic is handled.
- Routes fall back to another region of the same proxy type if the requested region has no available healthy proxies.
- No automatic firewall, Cloudflare DNS, or TLS setup is done by this folder.
