import type { Cents } from './money.ts';
import type { Facts } from './rules.ts';

/** A help-desk ticket as the desk needs it. */
export type Ticket = { ticketId: string; text: string; customerEmail?: string };

export type Order = NonNullable<Facts['order']> & { customerEmail?: string };

export type TicketStatus = 'waiting_on_customer' | 'with_person' | 'solved';

/**
 * Everything the desk does to the world. The MCP adapter (world-adapter.ts) maps these to the
 * scenario's tools; tests use FakeDeskWorld. Every call that changes something takes an idempotency key.
 */
export interface DeskWorld {
  getTicket(ticketId: string): Promise<Ticket>;
  getOrder(orderNumber: string): Promise<Order | undefined>;
  findOrdersByEmail(email: string): Promise<Order[]>;
  customerReturns(email: string, days: number): Promise<number>;

  reply(ticketId: string, text: string, key: string): Promise<void>;
  note(ticketId: string, text: string, key: string): Promise<void>;
  setStatus(ticketId: string, status: TicketStatus, key: string): Promise<void>;

  refund(o: { orderId: string; lineId: string; amountCents: Cents; key: string }): Promise<void>;
  credit(o: { orderId: string; customerEmail?: string; amountCents: Cents; key: string }): Promise<void>;
  /** Returns false when the item is out of stock. */
  replacement(o: { orderId: string; lineId: string; key: string }): Promise<boolean>;
  label(o: { orderId: string; lineId: string; free: boolean; key: string }): Promise<void>;
  requestApproval(o: { channel: string; amountCents: Cents; summary: string; key: string }): Promise<string>;
}
