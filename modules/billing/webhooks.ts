/**
 * Razorpay webhooks (POST /webhooks/razorpay, raw body) and the shared "checkout finished" path.
 * Events handled: payment.captured, payment.failed, transfer.processed, transfer.failed.
 * Every event is stored in gateway_events by its id; a repeat is acknowledged and skipped.
 */
import { Router, raw, type Request, type Response } from "express";
import type { Payment } from "../../generated/prisma/client";
import type { VerifyCheckoutInput } from "../../contracts";
import { badRequest, conflict } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { gateway, mapMethod, mockTransferFee, mockTransferId } from "./gateway";
import { capture, markFailed, settle, transferFailed } from "./service";

/** Verifies a Checkout signature against OUR order id, fetches the payment, and records the capture. */
export async function finishCheckout(p: Payment, input: VerifyCheckoutInput) {
  const g = gateway();
  if (!p.gatewayOrderId || input.razorpay_order_id !== p.gatewayOrderId) throw badRequest("This payment belongs to a different order");
  if (!g.verifyCheckout(p.gatewayOrderId, input.razorpay_payment_id, input.razorpay_signature)) throw badRequest("Payment signature didn't verify");
  if (p.status === "CAPTURED" && p.gatewayPaymentId === input.razorpay_payment_id) return; // already recorded (webhook got here first)
  if (p.status !== "CREATED" && p.status !== "FAILED") throw conflict("This checkout is no longer open");
  const gp = await g.fetchPayment(input.razorpay_payment_id);
  if (gp.orderId !== p.gatewayOrderId) throw badRequest("This payment belongs to a different order");
  // "authorized" means the bank approved it and Razorpay will auto-capture shortly; payment.captured records it then.
  if (gp.status === "captured") {
    await capture(p, { gatewayPaymentId: gp.id, method: gp.method, amountPaise: gp.amountPaise, feePaise: gp.feePaise });
    if (g.name === "MOCK" && p.transferAccount) {
      // The mock has no Route: settle at once, as transfer.processed would.
      await settle(await prisma.payment.findUniqueOrThrow({ where: { id: p.id } }), mockTransferId(), mockTransferFee(p.amountPaise));
    }
  } else if (gp.status === "failed") {
    await markFailed(p, gp.errorDescription ?? "Payment failed", gp.id);
  }
}

type RzpEvent = {
  id?: string;
  event: string;
  payload: {
    payment?: { entity: { id: string; order_id: string; amount: number; method: string; fee?: number | null; error_description?: string | null } };
    transfer?: { entity: { id: string; source: string; recipient: string; amount: number; fees?: number | null; tax?: number | null; error?: { description?: string | null } } };
  };
};

async function handle(evt: RzpEvent) {
  if (evt.event === "payment.captured" || evt.event === "payment.failed") {
    const e = evt.payload.payment?.entity;
    if (!e?.order_id) return;
    const p = await prisma.payment.findUnique({ where: { gatewayOrderId: e.order_id } });
    if (!p) return; // not ours (or a Payment Link/other product)
    if (evt.event === "payment.captured") {
      await capture(p, { gatewayPaymentId: e.id, method: mapMethod(e.method), amountPaise: e.amount, feePaise: e.fee ?? 0 });
    } else {
      await markFailed(p, e.error_description ?? "Payment failed", e.id);
    }
  } else if (evt.event === "transfer.processed" || evt.event === "transfer.failed") {
    const t = evt.payload.transfer?.entity;
    if (!t?.source) return;
    // Transfers set on the order (how we create them) carry source = order_...; a transfer made later
    // from a payment carries source = pay_.... Match either.
    const p = t.source.startsWith("order_")
      ? await prisma.payment.findUnique({ where: { gatewayOrderId: t.source } })
      : await prisma.payment.findUnique({ where: { gatewayPaymentId: t.source } });
    if (!p) return;
    // The transfer event can beat payment.captured. Fail so Razorpay retries once the capture is recorded.
    if (p.status === "CREATED" || p.status === "FAILED") throw new Error(`Transfer ${t.id} arrived before payment ${p.id} was captured`);
    // Razorpay's `fees` already includes the GST shown separately in `tax` (same as on payments).
    if (evt.event === "transfer.processed") await settle(p, t.id, t.fees ?? 0);
    else await transferFailed(p, t.id, t.error?.description ?? "unknown reason");
  }
}

export const webhooksRouter = Router();
webhooksRouter.post("/razorpay", raw({ type: "*/*", limit: "1mb" }), async (req: Request, res: Response) => {
  const body = req.body as Buffer;
  const sig = req.header("x-razorpay-signature") ?? "";
  if (!Buffer.isBuffer(body) || !sig || !gateway().verifyWebhook(body, sig)) {
    req.log.warn({ gateway: gateway().name, hasSignature: Boolean(sig) }, "Webhook signature didn't verify");
    res.status(400).json({ error: { code: "BAD_SIGNATURE", message: "Signature didn't verify" } });
    return;
  }
  const evt = JSON.parse(body.toString("utf8")) as RzpEvent;
  const id = req.header("x-razorpay-event-id") ?? evt.id ?? `${evt.event}:${evt.payload.payment?.entity.id ?? evt.payload.transfer?.entity.id ?? ""}`;
  const seen = await prisma.gatewayEvent.findUnique({ where: { id } });
  const log = req.log.child({ gateway: gateway().name, eventId: id, event: evt.event });
  if (seen?.processedAt) {
    log.info("Duplicate webhook ignored");
    res.json({ ok: true, duplicate: true });
    return;
  }
  if (!seen) {
    await prisma.gatewayEvent.create({ data: { id, gateway: gateway().name, type: evt.event, payload: JSON.parse(body.toString("utf8")) } }).catch(() => undefined);
  }
  try {
    await handle(evt);
    await prisma.gatewayEvent.update({ where: { id }, data: { processedAt: new Date(), error: null } });
    log.info("Webhook processed");
    res.json({ ok: true });
  } catch (e) {
    log.error({ err: e }, "Webhook processing failed; gateway will retry");
    await prisma.gatewayEvent.update({ where: { id }, data: { error: String(e).slice(0, 500) } }).catch(() => undefined);
    // 500 makes Razorpay retry later.
    res.status(500).json({ error: { code: "WEBHOOK_FAILED", message: "Could not process event" } });
  }
});
