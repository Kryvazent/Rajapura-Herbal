import { createPrivateKey, sign, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const backendDirectory = fileURLToPath(new URL("../", import.meta.url));

const createSigningKey = () => {
  const inlineKey = process.env.SRIPAY_DEVELOPER_PRIVATE_KEY?.trim();
  const keyFile = process.env.SRIPAY_DEVELOPER_PRIVATE_KEY_FILE?.trim();
  if (inlineKey) {
    try {
      return createPrivateKey(inlineKey.replace(/\\n/g, "\n"));
    } catch (cause) {
      throw new Error("SriPay inline private key is invalid", { cause });
    }
  }
  if (keyFile) {
    const resolvedKeyFile = isAbsolute(keyFile) ? keyFile : resolve(backendDirectory, keyFile);
    let keyContents;
    try {
      keyContents = readFileSync(resolvedKeyFile, "utf8");
    } catch (cause) {
      throw new Error("SriPay private key file could not be read. Add it to the backend host or configure SRIPAY_DEVELOPER_PRIVATE_KEY as a deployment secret.", { cause });
    }
    try {
      return createPrivateKey(keyContents);
    } catch (cause) {
      throw new Error("SriPay private key file is not a valid PEM private key", { cause });
    }
  }
  throw new Error("SriPay developer private key is not configured");
};

const sendSriPaySignedRequest = async (path, payload) => {
  const baseUrl = process.env.SRIPAY_BASE_URL?.trim();
  const clientId = process.env.SRIPAY_CLIENT_ID?.trim();
  if (!baseUrl || !clientId) throw new Error("SriPay base URL and client ID are not configured");

  const url = new URL(`${baseUrl.replace(/\/+$/, "")}${path}`);
  if (url.protocol !== "https:") throw new Error("SriPay base URL must use HTTPS");
  const rawBody = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const message = `POST${url.pathname}${timestamp}${rawBody}`;
  let signature;
  try {
    signature = sign("sha256", Buffer.from(message, "utf8"), {
      key: createSigningKey(),
      dsaEncoding: "der",
    }).toString("base64");
  } catch (error) {
    error.requestSent = false;
    throw error;
  }

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        clientId,
        "x-signature": signature,
        "x-timestamp": timestamp,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: rawBody,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    error.requestSent = true;
    throw error;
  }
  let responseText;
  try {
    responseText = await response.text();
  } catch (error) {
    error.requestSent = true;
    error.status = response.status;
    error.outcomeUncertain = response.ok || response.status >= 500;
    throw error;
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json") && !contentType.includes("+json")) {
    const error = new Error(`SriPay returned a non-JSON response (HTTP ${response.status})`);
    error.status = response.status;
    error.requestSent = true;
    error.outcomeUncertain = response.ok || response.status >= 500;
    if (response.status === 429) error.resultCode = "RATE_LIMITED";
    throw error;
  }
  let result;
  try {
    result = JSON.parse(responseText);
  } catch (cause) {
    const error = new Error(`SriPay returned invalid JSON (HTTP ${response.status})`, { cause });
    error.status = response.status;
    error.requestSent = true;
    error.outcomeUncertain = response.ok || response.status >= 500;
    throw error;
  }

  if (!response.ok || result?.success !== true) {
    const resultMessage = result?.result?.resultMessage ?? result?.message;
    const error = new Error(resultMessage || `SriPay request failed (HTTP ${response.status})`);
    error.status = response.status;
    error.resultCode = result?.result?.resultCode;
    error.requestSent = true;
    throw error;
  }

  return result;
};

export const createSriPayMerchantOrderReference = () => `RH-${randomUUID()}`;

export const createSriPayCheckoutSession = async ({ amount, currency, description, redirectUrl, merchantOrderReference = createSriPayMerchantOrderReference() }) => {
  const payload = { currency, amount, description, merchantOrderReference };
  if (redirectUrl) {
    let parsedRedirectUrl;
    try {
      parsedRedirectUrl = new URL(redirectUrl);
    } catch {
      throw new Error("SriPay redirect URL must be an absolute HTTP or HTTPS URL");
    }
    if (!["http:", "https:"].includes(parsedRedirectUrl.protocol)) {
      throw new Error("SriPay redirect URL must be an absolute HTTP or HTTPS URL");
    }
    payload.redirectUrl = parsedRedirectUrl.toString();
  }
  const result = await sendSriPaySignedRequest("/aps/merchant/checkout-session/prod/create", payload);

  let checkout;
  try {
    checkout = new URL(result.checkoutUrl);
  } catch {
    const error = new Error("SriPay did not return a valid checkout URL");
    error.status = 502;
    error.requestSent = true;
    throw error;
  }
  if (checkout.protocol !== "https:" || !result.sessionId || !result.token) {
    const error = new Error("SriPay returned incomplete checkout session details");
    error.status = 502;
    error.requestSent = true;
    throw error;
  }
  if (result.merchantOrderReference && result.merchantOrderReference !== merchantOrderReference) {
    const error = new Error("SriPay returned a different merchant order reference");
    error.status = 502;
    error.requestSent = true;
    throw error;
  }

  return { ...result, merchantOrderReference };
};

export const inquireSriPayCheckoutSession = async (sessionId) => {
  const encodedSessionId = encodeURIComponent(sessionId);
  return sendSriPaySignedRequest(`/aps/merchant/checkout-session/prod/inquiry/${encodedSessionId}`, {});
};

export const closeSriPayCheckoutSession = async (sessionId, { reasonCode, reason } = {}) => {
  const encodedSessionId = encodeURIComponent(sessionId);
  const payload = {};
  if (reasonCode) payload.reasonCode = reasonCode;
  if (reason) payload.reason = reason;
  return sendSriPaySignedRequest(`/aps/merchant/checkout-session/prod/close/${encodedSessionId}`, payload);
};
