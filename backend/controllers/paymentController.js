import mongoose from "mongoose";
import { timingSafeEqual } from "node:crypto";
import Cart from "../models/Cart.js";
import Customer from "../models/Customer.js";
import PaymentSession from "../models/PaymentSession.js";
import { createSriPayCheckoutSession, createSriPayMerchantOrderReference, inquireSriPayCheckoutSession, closeSriPayCheckoutSession } from "../services/sriPayService.js";
import { fulfillPaidSriPaySession } from "../services/sriPayFulfillmentService.js";
import { cleanupExpiredSriPaySessions, getSriPaySessionExpiryMinutes, retireSriPaySessionForReplacement } from "../services/sriPaySessionCleanupService.js";

const isSriLankanAddress = (value) => /\b(?:sri\s*lanka|sri\s*lankan|ceylon)\b/i.test(value);
const isSriLankanMobile = (value) => {
  const phone = value.trim().replace(/[\s().-]/g, "");
  return /^(?:\+94|0094)7\d{8}$/.test(phone) || /^07\d{8}$/.test(phone);
};
const isDatabaseError = (error) => /^(?:Mongo|Mongoose)/.test(error?.name ?? "")
  || /database connection is not available|server selection|MongoNetwork|MongoServer|buffering timed out|topology was destroyed|connection.*timed out|failed to connect/i.test(error?.message ?? "");
const getSriPayProductSnapshot = (products = []) => products
  .map(({ product, qty, price }) => `${String(product?._id ?? product)}:${qty}:${Number(price)}`)
  .sort();
const isSameReusableSriPayCheckout = (session, request) => {
  if (session.creationStatus !== "created"
    || !session.sessionId
    || session.sessionState !== "active"
    || ["failed", "expired", "succeeded"].includes(session.providerPaymentStatus)
    || !session.checkoutUrl
    || (session.expiresAt && session.expiresAt <= new Date())) return false;

  try {
    if (new URL(session.checkoutUrl).protocol !== "https:") return false;
  } catch {
    return false;
  }

  return session.currency === request.currency
    && Number(session.amount).toFixed(2) === request.amount
    && JSON.stringify(getSriPayProductSnapshot(session.products)) === JSON.stringify(getSriPayProductSnapshot(request.products))
    && session.delivery?.address === request.delivery.address
    && session.delivery?.country === request.delivery.country
    && session.delivery?.contactNumber === request.delivery.contactNumber
    && (session.delivery?.additionalNote ?? "") === request.delivery.additionalNote;
};
const getSriPayErrorMessage = (error, action) => {
  const messages = {
    INVALID_REQUEST_BODY: "The payment request was rejected. Check the selected products and currency, then try again.",
    MISSING_API_HEADERS: "SriPay’s server authentication headers are missing. Please contact us.",
    CURRENCY_MISMATCH: "SriPay is not accepting this currency for the merchant outlet. Please contact us before retrying.",
    NO_PAYMENT_METHODS_AVAILABLE: "SriPay has no active payment methods for this outlet. Please contact us.",
    INVALID_TIMESTAMP: "SriPay rejected the server timestamp. Please try again shortly.",
    INVALID_ENVIRONMENT_TYPE: "SriPay rejected the configured environment. Please contact us.",
    INVALID_CLIENT_ID: "SriPay rejected the configured client ID. Please contact us.",
    MISSING_CLIENT_ID: "SriPay client ID is missing from the server configuration. Please contact us.",
    INVALID_SIGNATURE: "SriPay rejected the server signature. Please contact us.",
    MISSING_PUBLIC_KEY: "SriPay’s verification key is not configured. Please contact us.",
    API_AUTH_CHECK_FAILED: "SriPay could not authenticate this application. Please contact us.",
    API_NOT_ENABLED: "SriPay checkout is not enabled for this application. Please contact us.",
    APPLICATION_NOT_FOUND: "SriPay could not find this payment application. Please contact us.",
    APPLICATION_INACTIVE: "SriPay has disabled this application. Please contact us.",
    MISSING_MERCHANT_DETAILS: "SriPay merchant or outlet details are incomplete. Please contact us.",
    ENVIRONMENT_MISMATCH: "SriPay’s application environment does not match this checkout. Please contact us.",
    OUTLET_NOT_ACTIVE: "SriPay’s merchant outlet is not active. Please contact us.",
    MERCHANT_NOT_FOUND: "SriPay could not find the merchant for this outlet. Please contact us.",
    MERCHANT_NOT_ACTIVE: "SriPay’s merchant account is not active. Please contact us.",
    PRODUCT_NOT_APPROVED: "SriPay has not approved this product for production yet. Please contact us.",
    SESSION_NOT_FOUND: "SriPay could not find this payment session. If you may have paid, contact us before trying again.",
    PAYMENT_ALREADY_STARTED: "A payment has already started for this session. Check its status; it cannot be closed.",
    PAYMENT_ALREADY_PAID: "SriPay reports that this session is already paid. Check your orders for confirmation.",
    SESSION_CLOSED: "This payment session is closed. Start a new checkout if you have not paid.",
    INVALID_INQUIRY_REQUEST: "The payment inquiry request was invalid. Please contact us.",
    INVALID_SESSION_ID: "SriPay rejected the payment session reference. Please contact us with your payment details.",
    CHECKOUT_SESSION_INQUIRY_UNAVAILABLE: "SriPay could not complete the inquiry. Check again shortly before taking any action.",
    CHECKOUT_SESSION_CLOSE_UNAVAILABLE: "SriPay could not confirm session closure. Check the payment inquiry before trying again.",
    SANDBOX_NOT_AVAILABLE: "SriPay does not provide sandbox checkout for this product. Please contact us.",
    RATE_LIMITED: "SriPay is receiving too many requests. Wait a little and try again.",
  };
  if (messages[error?.resultCode]) return messages[error.resultCode];
  if (/not configured|private key|must use HTTPS/i.test(error?.message ?? "")) {
    return "SriPay is not fully configured on the server yet. Please contact us.";
  }
  if (action === "inquiry") return "SriPay could not confirm the payment status. Do not pay again; check again shortly or contact us.";
  if (action === "close") return "Could not confirm whether the session closed. Check payment status before trying again.";
  if (error?.resultCode) return `SriPay returned ${error.resultCode}. Please contact us before retrying.`;
  return "SriPay could not create the checkout session. Review your cart and try again.";
};

export const createSriPaySession = async (req, res) => {
  if (req.session?.role !== "USER") return res.status(403).json({ success: false, message: "Customer account required" });

  const { address, country, contactNumber, additionalNote = "", productIds, currency } = req.body ?? {};
  if (![address, country, contactNumber].every((value) => typeof value === "string" && value.trim())) {
    return res.status(422).json({ success: false, message: "Address, country, and contact number are required" });
  }
  if (/^(?:LK|Sri Lanka)$/i.test(country.trim()) || isSriLankanMobile(contactNumber) || isSriLankanAddress(address)) {
    return res.status(422).json({ success: false, message: "Orders cannot use a Sri Lankan delivery country, phone number, or address" });
  }
  if (!Array.isArray(productIds) || productIds.length === 0 || productIds.length > 100
    || productIds.some((id) => !mongoose.isValidObjectId(id))
    || new Set(productIds.map(String)).size !== productIds.length) {
    return res.status(422).json({ success: false, message: "Select valid items for checkout" });
  }
  if (!["LKR", "USD"].includes(currency)) return res.status(422).json({ success: false, message: "Choose a valid payment currency" });
  if (typeof additionalNote !== "string" || additionalNote.length > 1000) {
    return res.status(422).json({ success: false, message: "Delivery note cannot exceed 1000 characters" });
  }

  try {
    const [customer, cart] = await Promise.all([
      Customer.findById(req.session.userId).select("status"),
      Cart.findOne({ customer: req.session.userId }).populate("items.product"),
    ]);
    if (!customer || customer.status !== "ACTIVE") return res.status(401).json({ success: false, message: "Customer account is not available" });

    const cleanupSummary = await cleanupExpiredSriPaySessions({ customerId: customer._id, limit: 25 });
    if (cleanupSummary.deferred_provider_state || cleanupSummary.deferred_error || cleanupSummary.deferred_creation_uncertain) {
      console.warn("Some expired SriPay sessions could not be safely removed before checkout:", {
        customerId: customer._id.toString(),
        cleanupSummary,
      });
    }

    const selectedIds = new Set(productIds.map(String));
    const selectedItems = (cart?.items ?? []).filter(({ product }) => product && selectedIds.has(product._id.toString()));
    if (selectedItems.length !== selectedIds.size) {
      return res.status(422).json({ success: false, message: "One or more selected items are no longer in your cart" });
    }

    const products = selectedItems.map(({ product, qty }) => {
      const legacyPriceMatchesCurrency = new RegExp(`^${currency}\\s`, "i").test(product.price || "");
      const rawPrice = currency === "LKR"
        ? product.priceLKR || (legacyPriceMatchesCurrency ? product.price : "")
        : product.priceUSD || (legacyPriceMatchesCurrency ? product.price : "");
      const price = Number(String(rawPrice).replace(/^(USD|LKR)\s*/i, "").replace(/,/g, "").trim());
      return { product: product._id, name: product.name, qty, price };
    });
    if (products.some(({ price, qty }) => !Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(qty) || qty < 1)) {
      return res.status(422).json({ success: false, message: "One or more selected products do not have a valid price in this currency" });
    }

    const total = products.reduce((sum, product) => sum + product.price * product.qty, 0);
    if (!Number.isFinite(total) || total <= 0) {
      return res.status(422).json({ success: false, message: "The selected items have an invalid checkout total" });
    }
    const amount = total.toFixed(2);
    const delivery = {
      address: address.trim(),
      country: country.trim(),
      contactNumber: contactNumber.trim(),
      additionalNote: additionalNote.trim(),
    };
    let previousSessionMayStillComplete = false;
    const unresolvedSession = await PaymentSession.findOne({
      customer: customer._id,
      supersededAt: null,
      $or: [
        { creationStatus: { $in: ["creating", "uncertain"] } },
        {
          creationStatus: "created",
          sessionState: { $nin: ["closed", "expired"] },
          providerPaymentStatus: { $nin: ["failed", "expired", "succeeded"] },
        },
        { creationStatus: "created", providerPaymentStatus: "succeeded", order: null },
      ],
    }).sort({ createdAt: -1 });
    if (unresolvedSession) {
      let existingSessionCleared = false;
      if (isSameReusableSriPayCheckout(unresolvedSession, { products, amount, currency, delivery })) {
        return res.status(200).json({
          success: true,
          reused: true,
          data: {
            checkoutUrl: unresolvedSession.checkoutUrl,
            sessionId: unresolvedSession.sessionId,
            merchantOrderReference: unresolvedSession.merchantOrderReference,
            amount: unresolvedSession.amount,
            currency: unresolvedSession.currency,
            expiresAt: unresolvedSession.expiresAt,
          },
        });
      }

      if (unresolvedSession.creationStatus === "created" && unresolvedSession.sessionId) {
        let retirement;
        try {
          retirement = await retireSriPaySessionForReplacement(unresolvedSession._id);
        } catch (error) {
          console.warn("SriPay session could not be safely replaced:", {
            merchantOrderReference: unresolvedSession.merchantOrderReference,
            message: error?.message,
            status: error?.status,
            resultCode: error?.resultCode,
          });
        }

        if (retirement?.result === "fulfilled_paid_session") {
          return res.status(409).json({
            success: false,
            message: `SriPay confirmed payment for the earlier order (${unresolvedSession.merchantOrderReference}). Do not pay again; check your orders for confirmation.`,
            merchantOrderReference: unresolvedSession.merchantOrderReference,
            sessionId: unresolvedSession.sessionId,
          });
        }

        if (!["removed_terminal_session", "closed_and_removed"].includes(retirement?.result)) {
          const superseded = await PaymentSession.updateOne({
            _id: unresolvedSession._id,
            customer: customer._id,
            checkoutLockCustomer: customer._id,
            creationStatus: "created",
            sessionState: { $nin: ["closed", "expired"] },
            providerPaymentStatus: { $nin: ["failed", "expired", "succeeded"] },
            supersededAt: null,
          }, {
            $unset: { checkoutLockCustomer: 1 },
            $set: { supersededAt: new Date() },
          });
          if (superseded.modifiedCount !== 1) {
            return res.status(409).json({
              success: false,
              message: `The earlier checkout (${unresolvedSession.merchantOrderReference}) changed while it was being checked. Check its payment status before starting another checkout.`,
              merchantOrderReference: unresolvedSession.merchantOrderReference,
              sessionId: unresolvedSession.sessionId,
            });
          }
          previousSessionMayStillComplete = true;
        }
        existingSessionCleared = true;
      }

      if (!existingSessionCleared) {
        const expiryMinutes = getSriPaySessionExpiryMinutes();
        const removalTime = new Date(unresolvedSession.createdAt.getTime() + expiryMinutes * 60_000);
        const minutesRemaining = Math.max(0, Math.ceil((removalTime.getTime() - Date.now()) / 60_000));
        if (unresolvedSession.creationStatus !== "created" || !unresolvedSession.sessionId) {
          return res.status(409).json({
            success: false,
            message: `An earlier checkout is still being reconciled (${unresolvedSession.merchantOrderReference}). It cannot be automatically removed until SriPay confirms whether a session was created, even after ${expiryMinutes} minutes. Do not pay again; contact us with this reference.`,
            merchantOrderReference: unresolvedSession.merchantOrderReference,
          });
        }
        return res.status(409).json({
          success: false,
          message: minutesRemaining > 0
            ? `An earlier payment session is still active or unconfirmed (${unresolvedSession.merchantOrderReference}). Its payment amount, items, or delivery details differ from this checkout. Unpaid sessions become eligible for automatic cleanup after ${expiryMinutes} minutes; about ${minutesRemaining} minute(s) remain. Check its status before starting another payment.`
            : `An earlier payment session is older than ${expiryMinutes} minutes (${unresolvedSession.merchantOrderReference}), but SriPay has not confirmed it is safe to remove. Its payment amount or order differs from this checkout. Do not pay again; check the payment status or contact us.`,
          merchantOrderReference: unresolvedSession.merchantOrderReference,
          ...(unresolvedSession.sessionId && { sessionId: unresolvedSession.sessionId }),
        });
      }
    }

    const redirectUrl = process.env.SRIPAY_REDIRECT_URL?.trim();
    const merchantOrderReference = createSriPayMerchantOrderReference();
    const paymentSession = await PaymentSession.create({
      customer: customer._id,
      checkoutLockCustomer: customer._id,
      merchantOrderReference,
      amount,
      currency,
      delivery,
      products,
    });

    let result;
    try {
      result = await createSriPayCheckoutSession({
        amount,
        currency,
        description: `Rajapura Herbal order (${products.reduce((sum, product) => sum + product.qty, 0)} items)`,
        redirectUrl,
        merchantOrderReference,
      });
    } catch (error) {
      const configurationError = /not configured|private key|must use HTTPS/i.test(error?.message ?? "");
      const uncertain = error?.outcomeUncertain === true || error?.status >= 500 || (error?.requestSent === true && !Number.isInteger(error?.status));
      paymentSession.creationStatus = uncertain ? "uncertain" : "failed";
      if (!uncertain) paymentSession.checkoutLockCustomer = undefined;
      try {
        await paymentSession.save();
      } catch (saveError) {
        console.error("Could not save SriPay session creation outcome:", { merchantOrderReference, message: saveError?.message });
        return res.status(503).json({
          success: false,
          message: `Could not save the payment session result. Do not start another payment. Contact us with reference ${merchantOrderReference}.`,
          merchantOrderReference,
        });
      }
      console.error("SriPay checkout session request failed:", {
        merchantOrderReference,
        message: error?.message,
        status: error?.status,
        resultCode: error?.resultCode,
        uncertain,
      });
      return res.status(configurationError ? 503 : uncertain ? 503 : (error?.status === 429 ? 429 : 502)).json({
        success: false,
        message: uncertain
          ? `SriPay’s response was uncertain. Do not start another payment. Contact us with reference ${merchantOrderReference}.`
          : getSriPayErrorMessage(error, "create"),
        merchantOrderReference,
        resultCode: error?.resultCode,
      });
    }

    try {
      paymentSession.sessionId = result.sessionId;
      paymentSession.token = result.token;
      paymentSession.checkoutUrl = result.checkoutUrl;
      paymentSession.expiresAt = result.expiresAt ? new Date(result.expiresAt) : undefined;
      paymentSession.creationStatus = "created";
      await paymentSession.save();
    } catch (error) {
      console.error("SriPay session created but could not be saved locally:", {
        merchantOrderReference,
        sessionId: result.sessionId,
        message: error?.message,
      });
      return res.status(503).json({
        success: false,
        message: `SriPay created the session, but it could not be saved safely. Do not start another payment. Contact us with reference ${merchantOrderReference}.`,
        merchantOrderReference,
      });
    }

    return res.status(201).json({
      success: true,
      data: {
        checkoutUrl: result.checkoutUrl,
        sessionId: result.sessionId,
        merchantOrderReference: result.merchantOrderReference,
        amount,
        currency,
        expiresAt: result.expiresAt,
        previousSessionMayStillComplete,
      },
    });
  } catch (error) {
    if (error?.code === 11000) {
      const existingSession = await PaymentSession.findOne({ checkoutLockCustomer: req.session.userId })
        .sort({ createdAt: -1 })
        .select("merchantOrderReference sessionId sessionState providerPaymentStatus creationStatus");
      if (existingSession?.creationStatus === "failed") {
        await PaymentSession.updateOne(
          { _id: existingSession._id, creationStatus: "failed" },
          { $unset: { checkoutLockCustomer: 1 } },
        );
        return res.status(409).json({
          success: false,
          message: `The previous checkout failed before SriPay created a session (${existingSession.merchantOrderReference}). It is safe to correct the server configuration and try again.`,
          merchantOrderReference: existingSession.merchantOrderReference,
        });
      }
      return res.status(409).json({
        success: false,
        message: existingSession
          ? `An earlier checkout is still being prepared or needs reconciliation (${existingSession.merchantOrderReference}). Unpaid sessions become eligible for automatic cleanup after ${getSriPaySessionExpiryMinutes()} minutes, once SriPay confirms no payment completed. Check its status before starting another payment.`
          : "Another online checkout is already being prepared or is still active. Check the existing payment session before retrying.",
        ...(existingSession && {
          merchantOrderReference: existingSession.merchantOrderReference,
          ...(existingSession.sessionId && { sessionId: existingSession.sessionId }),
        }),
      });
    }
    console.error("SriPay checkout session creation failed:", {
      message: error?.message,
      status: error?.status,
      resultCode: error?.resultCode,
    });
    const isConfigError = /not configured|private key/i.test(error?.message ?? "");
    const databaseError = isDatabaseError(error);
    return res.status(isConfigError || databaseError ? 503 : 502).json({
      success: false,
      message: databaseError
        ? "We could not save your checkout details, so SriPay was not contacted. Please try again later."
        : getSriPayErrorMessage(error, "create"),
    });
  }
};

export const cleanupExpiredSriPaySessionsCron = async (req, res) => {
  const secret = process.env.CRON_SECRET?.trim();
  const authorization = req.get("authorization") ?? "";
  const expected = secret ? `Bearer ${secret}` : "";
  const authorizationBytes = Buffer.from(authorization);
  const expectedBytes = Buffer.from(expected);
  const authorized = Boolean(secret)
    && authorizationBytes.length === expectedBytes.length
    && timingSafeEqual(authorizationBytes, expectedBytes);
  if (!authorized) return res.status(secret ? 401 : 503).json({ success: false, message: "Scheduled cleanup is not authorized or configured" });

  try {
    const summary = await cleanupExpiredSriPaySessions({ limit: 250 });
    return res.status(200).json({ success: true, data: summary });
  } catch (error) {
    console.error("Scheduled SriPay session cleanup failed:", error?.message);
    return res.status(503).json({ success: false, message: "Could not complete expired payment session cleanup" });
  }
};

export const inquireSriPaySession = async (req, res) => {
  if (req.session?.role !== "USER") return res.status(403).json({ success: false, message: "Customer account required" });
  const sessionId = typeof req.params.sessionId === "string" ? req.params.sessionId.trim() : "";
  if (!sessionId || sessionId.length > 200) return res.status(422).json({ success: false, message: "A valid payment session ID is required" });

  let providerPaymentStatus = "";
  try {
    const paymentSession = await PaymentSession.findOne({ sessionId, customer: req.session.userId });
    if (!paymentSession) return res.status(404).json({ success: false, message: "Payment session not found" });

    const result = await inquireSriPayCheckoutSession(paymentSession.sessionId);
    if ((result.sessionId && result.sessionId !== paymentSession.sessionId)
      || (result.merchantOrderReference && result.merchantOrderReference !== paymentSession.merchantOrderReference)) {
      const mismatch = new Error("SriPay inquiry references did not match the stored payment session");
      mismatch.status = 502;
      throw mismatch;
    }
    providerPaymentStatus = result.paymentStatus ?? "";
    paymentSession.providerPaymentStatus = typeof result.paymentStatus === "string" ? result.paymentStatus : "unknown";
    paymentSession.sessionState = typeof result.sessionState === "string" ? result.sessionState : "unknown";
    paymentSession.paymentMethod = typeof result.paymentMethod === "string" ? result.paymentMethod : "";
    paymentSession.paymentReference = typeof result.paymentReference === "string" ? result.paymentReference : "";
    paymentSession.paidAt = typeof result.paidAt === "string" ? result.paidAt : "";
    paymentSession.latestInquiry = result.inquiry ?? null;
    if (result.close) paymentSession.close = result.close;
    if (["closed", "expired"].includes(paymentSession.sessionState)
      || ["failed", "expired"].includes(paymentSession.providerPaymentStatus)) {
      paymentSession.checkoutLockCustomer = undefined;
    }
    await paymentSession.save();

    let fulfillment = null;
    if (result.paymentStatus === "succeeded") {
      fulfillment = await fulfillPaidSriPaySession(paymentSession._id);
      if (fulfillment.processing) {
        return res.status(202).json({
          success: true,
          data: {
            sessionId: result.sessionId,
            sessionState: result.sessionState,
            paymentStatus: "succeeded",
            orderProcessing: true,
            merchantOrderReference: paymentSession.merchantOrderReference,
          },
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        sessionId: result.sessionId,
        sessionState: result.sessionState,
        canProceed: result.canProceed,
        paymentStatus: result.paymentStatus ?? "unknown",
        paymentMethod: result.paymentMethod ?? "",
        paymentReference: result.paymentReference ?? "",
        paidAt: result.paidAt ?? "",
        merchantOrderReference: result.merchantOrderReference ?? paymentSession.merchantOrderReference,
        attempts: result.attempts ?? [],
        inquiry: result.inquiry ?? null,
        close: result.close ?? paymentSession.close,
        amount: paymentSession.amount,
        currency: paymentSession.currency,
        orderCreated: Boolean(fulfillment?.order),
        orderId: fulfillment?.order?._id?.toString(),
        emailNotifications: fulfillment?.emailDelivery ?? null,
      },
    });
  } catch (error) {
    console.error("SriPay payment inquiry failed:", {
      sessionId,
      message: error?.message,
      status: error?.status,
      resultCode: error?.resultCode,
    });
    const isConfigError = /not configured|private key/i.test(error?.message ?? "");
    const databaseError = isDatabaseError(error);
    return res.status(isConfigError || databaseError ? 503 : error?.status === 429 ? 429 : error?.status === 404 ? 404 : 502).json({
      success: false,
      message: providerPaymentStatus === "succeeded"
        ? "SriPay confirmed your payment, but the order could not be saved yet. Do not pay again. Check again shortly or contact us with your payment session ID."
        : databaseError
          ? "We could not access your saved payment session. Please refresh and check again before trying another payment."
        : getSriPayErrorMessage(error, "inquiry"),
    });
  }
};

export const closeSriPaySession = async (req, res) => {
  if (req.session?.role !== "USER") return res.status(403).json({ success: false, message: "Customer account required" });
  const sessionId = typeof req.params.sessionId === "string" ? req.params.sessionId.trim() : "";
  if (!sessionId || sessionId.length > 200) return res.status(422).json({ success: false, message: "A valid payment session ID is required" });

  const allowedReasonCodes = ["ORDER_CANCELLED", "CUSTOMER_REQUEST", "DUPLICATE_ORDER", "OTHER"];
  const reasonCode = req.body?.reasonCode;
  const reason = req.body?.reason;
  if (reasonCode !== undefined && !allowedReasonCodes.includes(reasonCode)) {
    return res.status(422).json({ success: false, message: "Choose a valid session close reason" });
  }
  if (reason !== undefined && (typeof reason !== "string" || reason.trim().length > 256)) {
    return res.status(422).json({ success: false, message: "Session close reason cannot exceed 256 characters" });
  }

  try {
    const paymentSession = await PaymentSession.findOne({ sessionId, customer: req.session.userId });
    if (!paymentSession) return res.status(404).json({ success: false, message: "Payment session not found" });

    const result = await closeSriPayCheckoutSession(paymentSession.sessionId, {
      reasonCode: reasonCode ?? "CUSTOMER_REQUEST",
      ...(reason?.trim() && { reason: reason.trim() }),
    });
    paymentSession.sessionState = typeof result.sessionState === "string" ? result.sessionState : paymentSession.sessionState;
    paymentSession.providerPaymentStatus = typeof result.paymentStatus === "string" ? result.paymentStatus : paymentSession.providerPaymentStatus;
    paymentSession.close = result.close ?? null;
    if (["closed", "expired"].includes(paymentSession.sessionState)) paymentSession.checkoutLockCustomer = undefined;
    await paymentSession.save();

    return res.status(200).json({
      success: true,
      data: {
        sessionId: result.sessionId,
        sessionState: result.sessionState,
        canProceed: result.canProceed,
        paymentStatus: result.paymentStatus ?? paymentSession.providerPaymentStatus,
        close: result.close ?? null,
        alreadyClosed: result.alreadyClosed ?? false,
      },
    });
  } catch (error) {
    console.error("SriPay session close failed:", {
      sessionId,
      message: error?.message,
      status: error?.status,
      resultCode: error?.resultCode,
    });
    const isConfigError = /not configured|private key/i.test(error?.message ?? "");
    const databaseError = isDatabaseError(error);
    return res.status(isConfigError || databaseError ? 503 : error?.status === 429 ? 429 : error?.status === 404 ? 404 : 502).json({
      success: false,
      message: databaseError
        ? "We could not load your payment session. Check payment status before trying to close it again."
        : getSriPayErrorMessage(error, "close"),
    });
  }
};
