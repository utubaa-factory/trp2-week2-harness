import { z } from 'zod';

// Factory contract v1 (brief). Only the fields we cannot work without are required:
// a strict schema that rejects a call Sim Hours considers valid would cost a delivery.
// Unknown fields are kept (passthrough) and captured, because real payloads may carry more.

export const WorldSchema = z
  .object({ mcp_url: z.string(), factory_token: z.string(), app_token: z.string(), expires_at: z.string().optional() })
  .passthrough();

export const SubmitOrderIn = z
  .object({
    order_id: z.string(),
    run_id: z.string().optional(),
    kind: z.enum(['new_product', 'change']),
    product_id: z.string().optional(),
    client_name: z.string().optional(),
    request_text: z.string().optional(),
    world: WorldSchema.optional(),
    virtual_now: z.string().optional(),
    model_gateway: z.unknown().optional(),
  })
  .passthrough();
export type SubmitOrderIn = z.infer<typeof SubmitOrderIn>;
export type SubmitOrderOut = { accepted: boolean; product_id: string; message: string };

export const OrderStatusIn = z.object({ order_id: z.string() }).passthrough();
export type OrderState = 'queued' | 'discovering' | 'building' | 'testing' | 'deploying' | 'live' | 'failed';
export type Release = { product_id: string; version: string; repo_url: string; commit_sha?: string; image_digest?: string; webhook_url?: string; endpoints?: Record<string, string>; notes?: string };
export type OrderStatusOut = { state: OrderState; stage: string; note: string; release?: Release };

export const DeliverIn = z
  .object({
    product_id: z.string(),
    request_id: z.string(),
    kind: z.string(),
    virtual_now: z.string().optional(),
    payload: z.unknown().optional(),
  })
  .passthrough();
export type DeliverIn = z.infer<typeof DeliverIn>;
export type DeliverStatus = 'handled' | 'deferred' | 'rejected';
export type DeliverOut = { request_id: string; status: DeliverStatus; served_by_version: string; summary: string };

export type DescribeOut = {
  contract_version: '1';
  name: string;
  version: string;
  repo_url: string;
  harnesses: string[];
  models: string[];
};

export interface FactoryTools {
  describe(): Promise<DescribeOut>;
  submitOrder(i: SubmitOrderIn): Promise<SubmitOrderOut>;
  orderStatus(i: { order_id: string }): Promise<OrderStatusOut>;
  deliver(i: DeliverIn): Promise<DeliverOut>;
}

export type CaptureRecord = { at: string; tool: string; args: unknown; result?: unknown; error?: string; ms: number };

const SECRET_KEYS = /token|secret|key|authorization|password/i;

/** Deep copy with every value under a secret-looking key replaced. */
export function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEYS.test(k) ? '[redacted]' : redact(x)]),
    );
  }
  return v;
}
