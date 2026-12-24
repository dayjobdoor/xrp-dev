import type { InvoiceStore, PaymentRequirements } from "./index.js";

// ponytail: process-local cap; a shared deployment should pass its own `invoiceStore` with real eviction.
const MAX_MEMORY_INVOICES = 10_000;

/** The gate's default `invoiceStore`. */
export class MemoryInvoices implements InvoiceStore {
  private readonly map = new Map<string, { expiresAtMs: number; rows: PaymentRequirements[] }>();
  private readonly claims = new Map<string, number>();

  put(invoiceId: string, reqs: PaymentRequirements[], params: { ttlSeconds: number }): void {
    const now = Date.now();
    if (this.map.size >= MAX_MEMORY_INVOICES) {
      for (const [id, item] of this.map) if (item.expiresAtMs <= now) this.map.delete(id);
      // A kept claim (`keepClaim`) is never released, so expired ones go here too.
      for (const [id, until] of this.claims) if (until <= now) this.claims.delete(id);
      // Still full: drop the oldest (Map keeps insertion order) so unauthenticated 402s cannot grow memory without bound.
      // The cast: the map holds at least MAX_MEMORY_INVOICES keys here, so the first key exists.
      while (this.map.size >= MAX_MEMORY_INVOICES) this.map.delete(this.map.keys().next().value as string);
    }
    this.map.set(invoiceId, { expiresAtMs: now + params.ttlSeconds * 1000, rows: reqs });
  }

  get(invoiceId: string): PaymentRequirements[] | undefined {
    const item = this.map.get(invoiceId);
    if (!item) return undefined;
    if (item.expiresAtMs <= Date.now()) {
      this.map.delete(invoiceId);
      return undefined;
    }
    return item.rows;
  }

  consume(invoiceId: string): void {
    this.map.delete(invoiceId);
    this.claims.delete(invoiceId);
  }

  claim(invoiceId: string, params: { ttlSeconds: number }): boolean {
    const now = Date.now();
    const until = this.claims.get(invoiceId);
    if (until !== undefined && until > now) return false;
    this.claims.set(invoiceId, now + params.ttlSeconds * 1000);
    return true;
  }

  release(invoiceId: string): void {
    this.claims.delete(invoiceId);
  }
}
