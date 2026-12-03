/**
 * All money is stored and sent over the API as integer paise (1 rupee = 100 paise).
 * Convert to rupees only at the edges (form inputs and display).
 */
export type Paise = number;

export function rupeesToPaise(rupees: number): Paise {
  return Math.round(rupees * 100);
}

export function paiseToRupees(paise: Paise): number {
  return paise / 100;
}

const inr = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

/** e.g. 2500000 paise -> "₹25,000" */
export function formatINR(paise: Paise): string {
  return inr.format(paise / 100);
}
