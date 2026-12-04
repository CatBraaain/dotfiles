export interface Sale {
  sku: string;
  price: number;
  quantity: number;
  discount: number;
}

export interface Report {
  lines: string[];
  total: number;
}

export function buildReport(
  sales: Sale[],
  title: string,
  legacyId?: string,
): Report {
  const valid: Sale[] = [];
  for (const s of sales) {
    if (s.quantity > 0) {
      if (s.price >= 0) {
        valid.push(s);
      }
    }
  }
  let tmp = title.toUpperCase();
  const lines = [tmp];
  for (const s of valid) {
    tmp = `${s.sku}: ${s.price * s.quantity}`;
    lines.push(tmp);
  }
  let total = 0;
  for (const s of valid) {
    total += s.price * s.quantity * (1 - s.discount);
  }
  return { lines, total };
}
