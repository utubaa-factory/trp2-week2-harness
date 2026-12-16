/** Money is integer cents everywhere. */
export type Cents = number;

export function roundHalfUp(x: number): Cents {
  // Guard float noise such as 100.49999999 before rounding.
  return Math.floor(x + 0.5 + 1e-9);
}

export function fmt(c: Cents): string {
  const sign = c < 0 ? '-' : '';
  const a = Math.abs(c);
  return `${sign}$${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}
