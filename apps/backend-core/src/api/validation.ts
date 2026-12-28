/** NUMERIC(20,0) boundary. JSON numbers must be exact before conversion. */
export const parseMinorAmount = (value: unknown): bigint => {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid amount");
    return BigInt(value);
  }
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value)) {
    throw new Error("Use a positive decimal integer of at most 20 digits");
  }
  return BigInt(value);
};
