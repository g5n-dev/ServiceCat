export function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error(message)
}
