/**
 * Text that may reach a log line, the admin page or a stored error: e-mail addresses
 * replaced and the length capped (provider messages can quote a submitted address).
 */
export function withoutAddresses(s: string, max: number): string {
  return s.replace(/[^\s<>()'"]+@[^\s<>()'"]+/g, '[address]').slice(0, max);
}
