import type { Request, RequestHandler, Response } from "express";
import { Effect } from "effect";
import type { Principal } from "./auth.js";
import type { Currency } from "../domain/paymentIntent.js";

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export const invalid = (message: string) => new HttpError(400, "invalid_request_error", message);
export const missing = (resource: string) => new HttpError(404, "not_found", `${resource} not found.`);

export const asyncRoute = (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void handler(req, res).catch(next); };

export const runDomain = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
  const outcome = await Effect.runPromise(Effect.either(effect));
  if (outcome._tag === "Left") throw outcome.left;
  return outcome.right;
};

export const principal = (res: Response): Principal => res.locals.principal as Principal;

export const currencies: readonly Currency[] = ["USD", "EUR", "GBP", "INR"];
export const isCurrency = (value: unknown): value is Currency => currencies.some((currency) => currency === value);

export function inputObject(value: unknown, allowed: readonly string[]) {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) {
    throw invalid("Provide a JSON object with the supported fields.");
  }
  return value as Record<string, unknown>;
}

export function pathId(value: string | undefined, max = 80) {
  if (!value || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid("Invalid resource identifier.");
  return value;
}

export function queryValue(value: unknown, max = 80) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw invalid("Invalid query parameter.");
  return value;
}

export function pagination(req: Request) {
  const parse = (value: unknown, fallback: number, min: number, max: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !/^\d{1,6}$/.test(value) || Number(value) < min || Number(value) > max) {
      throw invalid("Invalid pagination parameters.");
    }
    return Number(value);
  };
  return { limit: parse(req.query.limit, 50, 1, 200), offset: parse(req.query.offset, 0, 0, 100000) };
}
