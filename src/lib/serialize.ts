/**
 * Convert Prisma results to JSON-safe values: BigInt -> number (sale prices stay well inside 2^53),
 * Date -> ISO string. Used by res.json via app "json replacer".
 */
export function jsonReplacer(_key: string, value: unknown) {
  if (typeof value === "bigint") return Number(value);
  return value;
}
