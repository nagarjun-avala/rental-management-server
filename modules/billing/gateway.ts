/**
 * Payment gateway drivers. RAZORPAY talks to the Razorpay REST API (test or live keys).
 * MOCK is for development and tests: same signature scheme, no network, payments finished through
 * POST /payments/:id/mock-complete.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PaymentMethod } from "../../generated/prisma/client";
import { config } from "../../config";

export interface GatewayPayment {
  id: string;
  orderId: string;
  /** Razorpay statuses: created, authorized, captured, refunded, failed. */
  status: string;
  method: PaymentMethod | null;
  amountPaise: number;
  feePaise: number;
  errorDescription: string | null;
}

export interface Gateway {
  name: "RAZORPAY" | "MOCK" | "NONE";
  /** Public key id for Checkout (null for mock). */
  keyId: string | null;
  /**
   * `amountPaise` is what the customer is charged. With `transferTo`, Razorpay Route moves `transferPaise` (the rent,
   * without the convenience fee) to that linked account once the payment is captured.
   */
  createOrder(input: { amountPaise: number; transferPaise: number; receipt: string; notes: Record<string, string>; transferTo: string }): Promise<{ orderId: string }>;
  verifyCheckout(orderId: string, paymentId: string, signature: string): boolean;
  verifyWebhook(rawBody: Buffer, signature: string): boolean;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  refund(paymentId: string, amountPaise: number, notes: Record<string, string>): Promise<{ refundId: string }>;
  /** Pulls a Route transfer back from the linked account (needed before refunding a routed payment). */
  reverseTransfer(transferId: string, amountPaise: number): Promise<{ reversalId: string }>;
}

export function hmacHex(secret: string, data: string | Buffer) {
  return createHmac("sha256", secret).update(data).digest("hex");
}
function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export function mapMethod(m: string | null | undefined): PaymentMethod | null {
  switch (m) {
    case "upi":
      return "UPI";
    case "card":
    case "emi":
      return "CARD";
    case "netbanking":
      return "NETBANKING";
    case "wallet":
    case "paylater":
      return "WALLET";
    default:
      return m ? "OTHER" : null;
  }
}

// ---------- Razorpay ----------
function razorpay(): Gateway {
  const keyId = config.RAZORPAY_KEY_ID!;
  const secret = config.RAZORPAY_KEY_SECRET!;
  const webhookSecret = config.RAZORPAY_WEBHOOK_SECRET!;
  const auth = "Basic " + Buffer.from(`${keyId}:${secret}`).toString("base64");

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${config.RAZORPAY_API_URL}${path}`, {
      method,
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
    if (!res.ok) throw new Error(`Razorpay ${method} ${path} failed (${res.status}): ${json.error?.description ?? "unknown error"}`);
    return json;
  }

  return {
    name: "RAZORPAY",
    keyId,
    async createOrder({ amountPaise, transferPaise, receipt, notes, transferTo }) {
      const o = await call<{ id: string }>("POST", "/orders", {
        amount: amountPaise,
        currency: "INR",
        receipt: receipt.slice(0, 40),
        notes,
        transfers: [{ account: transferTo, amount: transferPaise, currency: "INR", notes, linked_account_notes: Object.keys(notes), on_hold: false }],
      });
      return { orderId: o.id };
    },
    verifyCheckout(orderId, paymentId, signature) {
      return safeEqualHex(hmacHex(secret, `${orderId}|${paymentId}`), signature);
    },
    verifyWebhook(rawBody, signature) {
      return safeEqualHex(hmacHex(webhookSecret, rawBody), signature);
    },
    async fetchPayment(paymentId) {
      const p = await call<{ id: string; order_id: string; status: string; method: string; amount: number; fee?: number | null; error_description?: string | null }>(
        "GET",
        `/payments/${encodeURIComponent(paymentId)}`,
      );
      return { id: p.id, orderId: p.order_id, status: p.status, method: mapMethod(p.method), amountPaise: p.amount, feePaise: p.fee ?? 0, errorDescription: p.error_description ?? null };
    },
    async refund(paymentId, amountPaise, notes) {
      const r = await call<{ id: string }>("POST", `/payments/${encodeURIComponent(paymentId)}/refund`, { amount: amountPaise, speed: "normal", notes });
      return { refundId: r.id };
    },
    async reverseTransfer(transferId, amountPaise) {
      const r = await call<{ id: string }>("POST", `/transfers/${encodeURIComponent(transferId)}/reversals`, { amount: amountPaise });
      return { reversalId: r.id };
    },
  };
}

// ---------- Mock ----------
const mockPayments = new Map<string, GatewayPayment>();
const mockId = (prefix: string) => `${prefix}_mock${randomBytes(7).toString("hex")}`;

/** Mock-only: simulate the customer finishing Checkout. Returns what Checkout would hand the browser. */
export function mockCheckout(orderId: string, amountPaise: number, outcome: "success" | "failure", method: PaymentMethod) {
  const id = mockId("pay");
  // Razorpay's fee is about 2% plus 18% GST on it; the mock charges a flat 2.36% so fees show up in the ledger.
  const feePaise = outcome === "success" ? Math.round(amountPaise * 0.0236) : 0;
  mockPayments.set(id, {
    id,
    orderId,
    status: outcome === "success" ? "captured" : "failed",
    method,
    amountPaise,
    feePaise,
    errorDescription: outcome === "success" ? null : "Payment declined by the bank (mock)",
  });
  return { razorpay_order_id: orderId, razorpay_payment_id: id, razorpay_signature: hmacHex(config.MOCK_GATEWAY_SECRET, `${orderId}|${id}`) };
}

function mock(): Gateway {
  const secret = config.MOCK_GATEWAY_SECRET;
  return {
    name: "MOCK",
    keyId: null,
    async createOrder() {
      return { orderId: mockId("order") };
    },
    verifyCheckout(orderId, paymentId, signature) {
      return safeEqualHex(hmacHex(secret, `${orderId}|${paymentId}`), signature);
    },
    verifyWebhook(rawBody, signature) {
      return safeEqualHex(hmacHex(secret, rawBody), signature);
    },
    async fetchPayment(paymentId) {
      const p = mockPayments.get(paymentId);
      if (!p) throw new Error("Unknown mock payment");
      return p;
    },
    async refund() {
      return { refundId: mockId("rfnd") };
    },
    async reverseTransfer() {
      return { reversalId: mockId("rvrsl") };
    },
  };
}

export const mockTransferId = () => mockId("trf");

/** Convenience fee on an online payment of `amountPaise` toward an invoice (rounded up to the paisa). */
export function convenienceFee(amountPaise: number) {
  return Math.ceil((amountPaise * config.CONVENIENCE_FEE_BPS) / 10_000);
}
/** Mock only: Route's 0.25% + 18% GST on a transfer, so the mock ledger looks like Razorpay's. */
export const mockTransferFee = (amountPaise: number) => Math.round(amountPaise * 0.00295);

// ---------- None ----------
/** PAYMENT_GATEWAY=none: no online checkout. Tenants pay owners directly and owners confirm. */
function none(): Gateway {
  const off = () => Promise.reject(new Error("Online payments are turned off (PAYMENT_GATEWAY=none)"));
  return {
    name: "NONE",
    keyId: null,
    createOrder: off,
    verifyCheckout: () => false,
    verifyWebhook: () => false,
    fetchPayment: off,
    refund: off,
    reverseTransfer: off,
  };
}

let instance: Gateway | null = null;
export function gateway(): Gateway {
  instance ??= config.PAYMENT_GATEWAY === "razorpay" ? razorpay() : config.PAYMENT_GATEWAY === "none" ? none() : mock();
  return instance;
}
