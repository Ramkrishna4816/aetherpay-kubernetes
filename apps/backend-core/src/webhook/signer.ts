import crypto from "node:crypto";

export interface SignedPayload {
  readonly header: string;
  readonly signature: string;
  readonly timestamp: number;
}

export const signWebhookPayload = (
  payload: string | Record<string, unknown>,
  secret: string,
  timestamp = Date.now()
): SignedPayload => {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secret).update(`${timestamp}.${serialized}`).digest("hex");
  return { header: `t=${timestamp},v1=${signature}`, signature, timestamp };
};

export const verifyWebhookSignature = (params: {
  payload: string | Record<string, unknown>;
  signatureHeader: string;
  secret: string;
  toleranceMs?: number;
}): boolean => {
  const { payload, signatureHeader, secret, toleranceMs = 300000 } = params;
  const match = /^t=(\d{1,16}),v1=([a-f0-9]{64})$/.exec(signatureHeader);
  const timestamp = Number(match?.[1]);
  const signature = match?.[2];
  if (!signature || !Number.isSafeInteger(timestamp) || !Number.isFinite(toleranceMs) || toleranceMs < 0) return false;
  if (Math.abs(Date.now() - timestamp) > toleranceMs) return false;
  const expected = signWebhookPayload(payload, secret, timestamp).signature;
  return crypto.timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
};
