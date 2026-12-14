// Minimal app version for supervisor tests: GET /health, POST /deliver.
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
if (process.env.CRASH_ON_START === '1') process.exit(3);
createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/health') return res.end(JSON.stringify({ version: process.env.APP_VERSION }));
  res.end(JSON.stringify({ status: 'handled', summary: process.env.APP_VERSION }));
}).listen(port, '127.0.0.1');
