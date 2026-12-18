import { createServer, type Server } from 'node:http';
import type { Delivery, Desk } from './observer.ts';

/** The app contract (design §6.4), as the Halden desk: POST /deliver, GET /health. */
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
        console.error(JSON.stringify({ at: new Date().toISOString(), msg: 'deliver failed', request_id: d.request_id, error: String(e) }));
        send(500, { error: String(e) });
      }
    });
  });
}
