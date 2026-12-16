import type { Cents } from './money.ts';
import type { Facts } from './rules.ts';

/** A help-desk ticket as the desk needs it. */
export type Ticket = { ticketId: string; text: string; customerEmail?: string; orderId?: string; /** The customer id of the person who wrote the ticket. */ customerId?: string; /** The ticket this one was merged into; the desk works that one, not this. */ mergedInto?: string };

export type Order = NonNullable<Facts['order']> & { customerEmail?: string; customerId?: string };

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

  refund(o: { orderId: string; lineId: string; amountCents: Cents; reason?: string; key: string }): Promise<void>;
  credit(o: { orderId: string; lineId?: string; customerId?: string; customerEmail?: string; amountCents: Cents; reason?: string; key: string }): Promise<void>;
  /** Returns false when the item is out of stock. */
  replacement(o: { orderId: string; lineId: string; reason?: string; key: string }): Promise<boolean>;
  label(o: { orderId: string; lineId: string; free: boolean; reason?: string; key: string }): Promise<void>;
  requestApproval(o: { channel: string; amountCents: Cents; summary: string; subject?: string; key: string }): Promise<string>;
  /** The approval's status as the team chat records it; undefined when the world cannot say. */
  getApproval(approvalId: string): Promise<'approved' | 'rejected' | 'pending' | undefined>;
  /** Post a message in a team channel. */
  post(channel: string, text: string, key: string): Promise<void>;
}
