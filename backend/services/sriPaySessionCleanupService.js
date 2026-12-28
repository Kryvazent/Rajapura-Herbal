import PaymentSession from "../models/PaymentSession.js";
import { closeSriPayCheckoutSession, inquireSriPayCheckoutSession } from "./sriPayService.js";
import { fulfillPaidSriPaySession } from "./sriPayFulfillmentService.js";

const DEFAULT_SESSION_EXPIRY_MINUTES = 30;
export const getSriPaySessionExpiryMinutes = () => {
  const configured = Number(process.env.SRIPAY_SESSION_EXPIRY_MINUTES);
  return Number.isInteger(configured) && configured >= 1 && configured <= 10_080
    ? configured
    : DEFAULT_SESSION_EXPIRY_MINUTES;
};

const persistInquiry = async (session, inquiry) => {
  session.providerPaymentStatus = typeof inquiry.paymentStatus === "string" ? inquiry.paymentStatus : "unknown";
  session.sessionState = typeof inquiry.sessionState === "string" ? inquiry.sessionState : "unknown";
  session.paymentMethod = typeof inquiry.paymentMethod === "string" ? inquiry.paymentMethod : "";
  session.paymentReference = typeof inquiry.paymentReference === "string" ? inquiry.paymentReference : "";
  session.paidAt = typeof inquiry.paidAt === "string" ? inquiry.paidAt : "";
  session.latestInquiry = inquiry.inquiry ?? null;
  if (inquiry.close) session.close = inquiry.close;
  await session.save();
};

const isTerminalUnpaid = (session, inquiry) =>
  ["closed", "expired"].includes(session.sessionState)
  || session.providerPaymentStatus === "expired"
  || (session.providerPaymentStatus === "failed" && (inquiry.canProceed === false || session.sessionState === "used"));

const cleanupOneSession = async (candidate, now, replacementReason = null) => {
  const session = await PaymentSession.findOneAndUpdate({
    _id: candidate._id,
    $or: [
      { cleanupLeaseUntil: null },
      { cleanupLeaseUntil: { $exists: false } },
      { cleanupLeaseUntil: { $lte: now } },
    ],
  }, {
    $set: { cleanupLeaseUntil: new Date(now.getTime() + 90_000) },
  }, { new: true });

  if (!session) return { result: "already_claimed" };

  try {
    if (session.creationStatus === "failed" && !session.sessionId) {
      await PaymentSession.deleteOne({
        _id: session._id,
        creationStatus: "failed",
        $or: [{ sessionId: { $exists: false } }, { sessionId: null }, { sessionId: "" }],
      });
      return { result: "removed_failed_creation" };
    }

    if (session.creationStatus !== "created" || !session.sessionId) {
      return { result: "deferred_creation_uncertain" };
    }

    const inquiry = await inquireSriPayCheckoutSession(session.sessionId);
    if ((inquiry.sessionId && inquiry.sessionId !== session.sessionId)
      || (inquiry.merchantOrderReference && inquiry.merchantOrderReference !== session.merchantOrderReference)) {
      throw new Error("SriPay cleanup inquiry reference mismatch");
    }
    await persistInquiry(session, inquiry);

    if (inquiry.paymentStatus === "succeeded") {
      await fulfillPaidSriPaySession(session._id);
      return { result: "fulfilled_paid_session" };
    }

    if (isTerminalUnpaid(session, inquiry)) {
      await PaymentSession.deleteOne({ _id: session._id, order: null });
      return { result: "removed_terminal_session" };
    }

    if (inquiry.sessionState === "active" && inquiry.canProceed === true && inquiry.paymentStatus === "not_started") {
      const close = await closeSriPayCheckoutSession(session.sessionId, {
        reasonCode: "ORDER_CANCELLED",
        reason: replacementReason ?? `Checkout session expired after ${getSriPaySessionExpiryMinutes()} minutes without a completed payment`,
      });
      session.close = close.close ?? null;
      if (typeof close.sessionState === "string") session.sessionState = close.sessionState;
      if (typeof close.paymentStatus === "string") session.providerPaymentStatus = close.paymentStatus;
      await session.save();

      if (["closed", "expired"].includes(session.sessionState) && session.providerPaymentStatus !== "succeeded") {
        await PaymentSession.deleteOne({ _id: session._id, order: null });
        return { result: "closed_and_removed" };
      }
    }

    return { result: "deferred_provider_state", paymentStatus: session.providerPaymentStatus, sessionState: session.sessionState };
  } finally {
    await PaymentSession.updateOne({ _id: session._id }, { $unset: { cleanupLeaseUntil: 1 } }).catch((error) => {
      console.error("Could not release SriPay cleanup lease:", { sessionId: session.sessionId, message: error?.message });
    });
  }
};

export const retireSriPaySessionForReplacement = async (sessionId) => cleanupOneSession(
  { _id: sessionId },
  new Date(),
  "Checkout order details changed; replacing the unpaid session",
);

export const cleanupExpiredSriPaySessions = async ({ customerId, now = new Date(), limit = 100 } = {}) => {
  const cutoff = new Date(now.getTime() - getSriPaySessionExpiryMinutes() * 60_000);
  const query = {
    createdAt: { $lte: cutoff },
    fulfillmentStatus: { $ne: "completed" },
    order: null,
    ...(customerId && { customer: customerId }),
    $or: [
      { creationStatus: "failed", $or: [{ sessionId: { $exists: false } }, { sessionId: null }, { sessionId: "" }] },
      { creationStatus: "created", sessionId: { $type: "string", $ne: "" } },
    ],
  };
  const candidates = await PaymentSession.find(query)
    .sort({ createdAt: 1 })
    .limit(Math.max(1, Math.min(limit, 250)))
    .select("_id");

  const results = [];
  const batchSize = 5;
  for (let index = 0; index < candidates.length; index += batchSize) {
    const batch = candidates.slice(index, index + batchSize);
    const batchResults = await Promise.all(batch.map(async (candidate) => {
      try {
        return await cleanupOneSession(candidate, now);
      } catch (error) {
        console.error("SriPay expired-session cleanup deferred:", {
          sessionId: candidate._id.toString(),
          message: error?.message,
          status: error?.status,
          resultCode: error?.resultCode,
        });
        return { result: "deferred_error" };
      }
    }));
    results.push(...batchResults);
  }

  return results.reduce((summary, item) => {
    summary[item.result] = (summary[item.result] ?? 0) + 1;
    return summary;
  }, {});
};
