import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// Test-only production server behind the harness's fixed-authority HTTPS proxy.
// https://nextjs.org/docs/app/guides/custom-server
const require = createRequire(resolve('package.json'));
const next = require('next');
const origin = new URL(process.env.GHOSTLINK_ORIGIN);
const app = next({ dev: false, hostname: origin.hostname, port: Number(origin.port) });
await app.prepare();
const handle = app.getRequestHandler();
createServer((req, res) => handle(req, res)).listen(Number(process.env.PORT), '127.0.0.1');
