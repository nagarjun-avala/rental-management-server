import type { Request } from "express";
import { z } from "zod";
import { badRequest } from "./errors";

/** Parse and validate with a Zod schema, throwing a 400 with field errors on failure. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw badRequest("Validation failed", z.flattenError(result.error as z.ZodError<unknown>));
  }
  return result.data;
}

export function param(req: Request, name: string): string {
  const v = req.params[name];
  if (typeof v !== "string" || !v) throw badRequest(`Missing ${name}`);
  return v;
}
