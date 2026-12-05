export interface Order {
  id: string;
  status: "pending" | "paid" | "refunded";
  cancelled: boolean;
  total: number;
}

export interface Shipment {
  orderId: string;
  method: "standard" | "express";
  insured: boolean;
}

export function planShipments(orders: Order[]): Shipment[] {
  const data: Shipment[] = [];
  for (const o of orders) {
    if (o.status === "paid") {
      if (!o.cancelled) {
        const flag = o.total >= 3000;
        if (flag) {
          data.push({ orderId: o.id, method: "express", insured: true });
        } else {
          data.push({ orderId: o.id, method: "standard", insured: false });
        }
      }
    }
  }
  return data;
}

export function expressOrders(orders: Order[]): Order[] {
  const data: Order[] = [];
  for (const o of orders) {
    if (o.status === "paid" && !o.cancelled && o.total >= 3000) {
      data.push(o);
    }
  }
  return data;
}
