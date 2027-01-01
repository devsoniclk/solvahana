import { z } from "zod";
import { createHash, createHmac, randomBytes } from "node:crypto";
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const secret = () => randomBytes(32).toString("base64url");
export const capability = (key: string, id: string) =>
  createHmac("sha256", key)
    .update("checkout/" + id)
    .digest("base64url");
export const uuid = z.uuid();
export const order = z.strictObject({
  reference: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  amount: z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .refine((x) => x.length < 20 || x <= "18446744073709551615"),
  mint: z.literal("MOCK_USD"),
  recipient: z.literal("mock-merchant"),
  description: z.string().trim().max(180).default(""),
  expiry: z.iso.datetime().transform((x) => new Date(x).toISOString()),
});
export class Failure extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}
export function requireThat(
  value: unknown,
  status: number,
  code: string,
): asserts value {
  if (!value) throw new Failure(status, code);
}
