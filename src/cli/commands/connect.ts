import { parseArgs } from 'node:util';
import { startConnectServer } from '../../connect/index.js';
import { CONNECT_DEFAULT_PORT } from '../../connect/protocol.js';

export const CONNECT_HELP = `bewright connect [--port N]

  Start the local /mc/ HTTP + WebSocket bridge for a Bedrock addon.
  Binds to 127.0.0.1 only; requires BEWRIGHT_TOKEN (at least 32 characters)
  and authenticates /mc/* with Authorization: Bearer <token>.

  --port N     listen port, default ${CONNECT_DEFAULT_PORT}`;

export async function connectCommand(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log(CONNECT_HELP);
    return;
  }
  const port = values.port === undefined ? CONNECT_DEFAULT_PORT : Number(values.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new Error('--port must be an integer from 0 to 65535');
  const handle = await startConnectServer({ port });
  console.log(`Connect bridge: http://127.0.0.1:${handle.port}/mc/`);
  const close = () => {
    handle.close();
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
