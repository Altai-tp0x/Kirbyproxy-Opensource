const readline = require('readline');

const {
  Gateway,
  REGIONS,
  REGION_ALIASES,
  proxySpec,
  missingProxyEnv,
} = require('./gateway');

const PUBLIC_IP = process.env.PUBLIC_IP || process.env.SERVER_IP || '';

const TYPE_ALIASES = {
  resi:        'residential',
  res:         'residential',
  residential: 'residential',
  dc:          'datacenter',
  data:        'datacenter',
  datacenter:  'datacenter',
};

function formatTarget(route) {
  return `${route.targetHost}:${route.targetPort}`;
}

function printBanner(gateway) {
  const missing = missingProxyEnv();
  console.log('OpenSource Proxy — standalone no-domain CLI (UNTESTED)');
  console.log(`Routes file : ${gateway.routesPath}`);
  console.log(`Listen host : ${gateway.listenHost}`);
  console.log(`Public IP   : ${PUBLIC_IP || '(not set; use PUBLIC_IP=PUTURIP for connect hints)'}`);
  if (missing.length > 0) {
    console.log(`[config] Warning: missing proxy environment variables: ${missing.join(', ')}`);
  }
  console.log('Type .help for commands.');
  console.log('');
}

function printHelp() {
  const specs = [];
  for (const [region, info] of Object.entries(REGIONS)) {
    for (const type of info.types) {
      specs.push(`${type === 'datacenter' ? 'dc' : 'resi'}-${info.code}`);
    }
  }

  console.log(`Commands:
  .create server <host[:port]> proxy type <proxySpec> [listenPort]
  .create <host[:port]> <proxySpec> [listenPort]
  .list
  .delete <listenPort>
  .help
  .quit

Examples:
  .create server play.example.com:25565 proxy type resi-fr
  .create server play.example.com:25565 proxy type resi-fr 10000
  .create play.example.com:25565 resi-fr
  .create play.example.com resi fr 10000
  .delete 10000

proxySpec values:
  ${specs.join(', ')}

If listenPort is omitted, a free port between PORT_MIN and PORT_MAX is chosen.
Minecraft clients connect directly to ${PUBLIC_IP || '<YOUR_SERVER_IP>'}:<listenPort>.`);
}

function printRoutes(routes) {
  if (routes.length === 0) {
    console.log('No routes yet. Use .create server <host[:port]> proxy type <resi-fr|dc-fr>');
    return;
  }

  console.log('PORT   TARGET                         PROXY     CONNECT');
  for (const route of routes) {
    const target  = formatTarget(route);
    const spec    = proxySpec(route);
    const connect = `${PUBLIC_IP || '<YOUR_SERVER_IP>'}:${route.listenPort}`;
    console.log(`${String(route.listenPort).padEnd(6)} ${target.padEnd(30)} ${spec.padEnd(9)} ${connect}`);
  }
}

function parseTarget(token) {
  if (!token) throw new Error('Missing target host (example: play.example.com:25565)');

  const trimmed = token.trim();
  let host = trimmed;
  let port = 25565;
  const colon = trimmed.lastIndexOf(':');

  if (colon !== -1) {
    if (trimmed.indexOf(':') !== colon) {
      throw new Error('IPv6 target addresses are not supported; use a hostname or IPv4');
    }
    host = trimmed.slice(0, colon);
    const portText = trimmed.slice(colon + 1);
    if (!/^\d{1,5}$/.test(portText)) throw new Error(`Invalid target port: ${portText}`);
    port = Number(portText);
  }

  if (!host || !/^[a-zA-Z0-9._-]+$/.test(host)) throw new Error(`Invalid target host: ${host}`);
  if (port < 1 || port > 65535) throw new Error('Target port must be between 1 and 65535');

  return { host, port };
}

function parseProxySpec(specText) {
  const parts = String(specText || '').toLowerCase().split('-');
  if (parts.length !== 2) {
    throw new Error(`Invalid proxy spec "${specText}". Use e.g. resi-fr or dc-us`);
  }

  const proxyType = TYPE_ALIASES[parts[0]];
  if (!proxyType) throw new Error(`Unknown proxy type "${parts[0]}". Use resi or dc`);

  const proxyRegion = REGION_ALIASES[parts[1]];
  if (!proxyRegion) {
    throw new Error(`Unknown region code "${parts[1]}". Use one of: ${Object.keys(REGION_ALIASES).join(', ')}`);
  }

  const info = REGIONS[proxyRegion];
  if (!info.types.includes(proxyType)) {
    const supported = Object.entries(REGIONS)
      .filter(([, v]) => v.types.includes(proxyType))
      .map(([name, v]) => v.code)
      .join(', ');
    throw new Error(`${proxyType} proxies are not available for ${proxyRegion}. Supported ${proxyType} regions: ${supported}`);
  }

  return { proxyType, proxyRegion };
}

function parseCreateArgs(args) {
  const tokens = args.filter(token => !['server', 'proxy', 'type', 'route', 'target'].includes(token.toLowerCase()));
  if (tokens.length < 2) {
    throw new Error('Usage: .create server <host[:port]> proxy type <resi-fr|dc-fr> [listenPort]');
  }

  const target = parseTarget(tokens.shift());

  let specToken = tokens.shift();
  if (!specToken.includes('-') && tokens.length > 0 && !/^\d+$/.test(tokens[0])) {
    const combined = `${specToken}-${tokens[0]}`;
    if (TYPE_ALIASES[specToken.toLowerCase()] && REGION_ALIASES[tokens[0].toLowerCase()]) {
      specToken = combined;
      tokens.shift();
    }
  }
  const { proxyType, proxyRegion } = parseProxySpec(specToken);

  let listenPort = null;
  if (tokens.length > 0) {
    const portText = tokens.shift();
    if (!/^\d{1,5}$/.test(portText)) throw new Error(`Invalid listen port: ${portText}`);
    listenPort = Number(portText);
    if (listenPort < 1 || listenPort > 65535) {
      throw new Error('Listen port must be between 1 and 65535');
    }
  }

  if (tokens.length > 0) throw new Error(`Unexpected argument: ${tokens[0]}`);

  return {
    targetHost:  target.host,
    targetPort:  target.port,
    proxyType,
    proxyRegion,
    listenPort,
  };
}

async function handleLine(gateway, rawLine) {
  const line = rawLine.trim();
  if (!line) return true;

  const withoutDot = line.startsWith('.') ? line.slice(1) : line;
  const parts = withoutDot.split(/\s+/);
  const command = parts.shift().toLowerCase();

  if (command === 'quit' || command === 'exit') return false;

  if (command === 'help' || command === '?') {
    printHelp();
    return true;
  }

  if (command === 'list' || command === 'routes' || command === 'ls') {
    printRoutes(gateway.listRoutes());
    return true;
  }

  if (command === 'create' || command === 'add') {
    const route = await gateway.createRoute(parseCreateArgs(parts));
    const connect = `${PUBLIC_IP || '<YOUR_SERVER_IP>'}:${route.listenPort}`;
    console.log('Route created.');
    console.log(`  listen : ${route.listenPort}`);
    console.log(`  target : ${route.targetHost}:${route.targetPort}`);
    console.log(`  proxy  : ${proxySpec(route)} (${route.proxyType} / ${route.proxyRegion})`);
    console.log(`  connect: ${connect}`);
    return true;
  }

  if (command === 'delete' || command === 'remove' || command === 'rm' || command === 'del') {
    if (parts.length !== 1) throw new Error('Usage: .delete <listenPort>');
    const route = await gateway.deleteRoute(parts[0]);
    console.log(`Deleted route on port ${route.listenPort} (${formatTarget(route)}).`);
    return true;
  }

  throw new Error(`Unknown command: ${command}. Type .help for commands.`);
}

async function main() {
  const gateway = new Gateway();
  await gateway.init();

  printBanner(gateway);
  if (gateway.listRoutes().length > 0) printRoutes(gateway.listRoutes());

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'proxy> ',
  });

  let closed = false;
  const shutdown = async (code) => {
    if (closed) return;
    closed = true;
    try {
      rl.close();
      await gateway.shutdown();
    } catch (err) {
      console.error(`[Gateway] Shutdown error: ${err.message}`);
    }
    process.exit(code);
  };

  process.on('SIGINT', () => {
    console.log('\nShutting down...');
    shutdown(0);
  });
  process.on('SIGTERM', () => {
    console.log('\nShutting down...');
    shutdown(0);
  });

  let chain = Promise.resolve();
  rl.on('line', (line) => {
    chain = chain.then(async () => {
      if (closed) return;
      try {
        const keepGoing = await handleLine(gateway, line);
        if (!keepGoing) {
          await shutdown(0);
          return;
        }
      } catch (err) {
        console.error(`Error: ${err.message}`);
      }
      if (!closed) rl.prompt();
    });
  });
  rl.on('close', () => {
    if (!closed) shutdown(0);
  });

  rl.prompt();
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
