import { join } from 'node:path';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { verifyRequest } from './signature.ts';
import { DeliverIn, OrderStatusIn, SubmitOrderIn, redact, type CaptureRecord, type FactoryTools } from './tools.ts';

const PUBLIC_DIR = join(import.meta.dirname, 'public');

export type FrontDoorDeps = {
  secret: string;
  /** Public facts for GET /status (no secrets, tokens, order ids or ticket content). */
  status?: () => Record<string, unknown>;
  tools: FactoryTools;
  capture?: (rec: CaptureRecord) => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

function buildMcp(deps: FrontDoorDeps): McpServer {
  const server = new McpServer({ name: 'trp2-harness', version: '0.1.0' });

  const wrap = <A, R extends object>(tool: string, fn: (a: A) => Promise<R>) =>
    async (args: A) => {
      const started = Date.now();
      try {
        const result = await fn(args);
        deps.capture?.({ at: new Date().toISOString(), tool, args: redact(args), result: redact(result), ms: Date.now() - started });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        deps.capture?.({ at: new Date().toISOString(), tool, args: redact(args), error, ms: Date.now() - started });
        deps.log?.('tool error', { tool, error });
        return { isError: true, content: [{ type: 'text' as const, text: error }] };
      }
    };

  server.registerTool('describe', { description: 'Factory contract v1: who this harness is.', inputSchema: {} }, wrap('describe', () => deps.tools.describe()));
  server.registerTool(
    'submit_order',
    { description: 'Factory contract v1: accept a new product or a change order; work continues in the background.', inputSchema: SubmitOrderIn },
    wrap('submit_order', (a) => deps.tools.submitOrder(a as SubmitOrderIn)),
  );
  server.registerTool(
    'order_status',
    { description: 'Factory contract v1: state of an order.', inputSchema: OrderStatusIn },
    wrap('order_status', (a) => deps.tools.orderStatus(a as { order_id: string })),
  );
  server.registerTool(
    'deliver',
    { description: "Factory contract v1: pass one live request to the product's live version.", inputSchema: DeliverIn },
    wrap('deliver', (a) => deps.tools.deliver(a as DeliverIn)),
  );
  return server;
}

export function createApp(deps: FrontDoorDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  // Public pages for reviewers: static files only, no outside requests, never any secret or order data.
  app.get('/status', (_req, res) => {
    res.set('cache-control', 'no-store').json(deps.status?.() ?? { ok: true });
  });
  app.use((req, res, next) => {
    if (req.path !== '/mcp') {
      res.set(
        'content-security-policy',
        "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      res.set('x-content-type-options', 'nosniff');
      res.set('referrer-policy', 'no-referrer');
    }
    next();
  });
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'], index: 'index.html', maxAge: '5m' }));

  // The MAC covers the exact bytes Sim Hours sent, so read them raw and parse JSON ourselves.
  app.post('/mcp', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const check = verifyRequest(deps.secret, req.headers, raw, Math.floor(Date.now() / 1000));
    if (!check.ok) {
      // Header names only (never values), so a scheme mismatch is visible without leaking a secret.
      deps.log?.('rejected call', { reason: check.reason, headers: Object.keys(req.headers).sort() });
      res.status(401).json({ error: 'unauthorized', reason: check.reason });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'invalid json' });
      return;
    }
    // Stateless: one server + transport per request.
    const server = buildMcp(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  });

  // Stateless server: no GET stream, no sessions to delete.
  app.all('/mcp', (_req, res) => {
    res.status(405).set('allow', 'POST').json({ error: 'method not allowed' });
  });
  return app;
}
