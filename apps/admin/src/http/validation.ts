import type { ZodTypeAny, z } from "zod";
import { AppError } from "../domain/errors.ts";

export function parseInput<S extends ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new AppError(400, "VALIDATION_ERROR", first?.message ?? "请求参数不合法");
  }
  return parsed.data as z.infer<S>;
}

export function errorBody(code: string, message: string): {
  error: { code: string; message: string };
} {
  return { error: { code, message } };
}
