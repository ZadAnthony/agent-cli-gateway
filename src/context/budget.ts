export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function fitsBudget(value: string, budgetBytes: number): boolean {
  return utf8ByteLength(value) <= budgetBytes;
}
