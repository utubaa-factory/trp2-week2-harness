import { createServer, type Server } from 'node:http';
import type { Desk, Delivery } from './handlers.ts';

/** The app contract (design §6.4): POST /deliver, GET /health. */
export function createDeskServer(desk: Desk, version: string): Server {
  return createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, version, policy: desk.policyVersion });
    if (req.method !== 'POST' || req.url !== '/deliver') return send(404, { error: 'not found' });

    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let d: Delivery;
      try {
        d = JSON.parse(raw) as Delivery;
        if (!d.request_id || !d.kind) throw new Error('missing request_id or kind');
      } catch (e) {
        return send(400, { error: (e as Error).message });
      }
      try {
        send(200, await desk.handle(d));
      } catch (e) {
        // Not answered as handled: the harness raises and Sim Hours retries the same request_id.
        console.error(JSON.stringify({ at: new Date().toISOString(), msg: 'deliver failed', request_id: d.request_id, error: String(e) }));
        send(500, { error: String(e) });
      }
    });
  });
}
