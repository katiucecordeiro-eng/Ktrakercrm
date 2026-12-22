import { extractOrderBump, extractTransactionId } from "./extract";

// Agregação de pedido pra Meta CAPI: a Hotmart manda um webhook por
// ITEM (principal e cada order bump são transações próprias), mas a
// Meta deve receber UM Purchase por PEDIDO, com valor total
// (principal + bumps) e todos os itens em content_ids/contents.
// Este módulo é puro (sem banco/rede) pra ser testável isolado; o
// webhook busca as linhas de `sales` e usa estas funções pra decidir
// o que enviar e quem envia.

export type SaleItemRow = {
  hotmart_transaction_id: string;
  product_id: string | null;
  product_name?: string | null;
  gross_value: number | string | null;
  original_value?: number | string | null;
  original_currency?: string | null;
  currency?: string | null;
  status?: string | null;
  buyer_email_hash?: string | null;
  visitor_id?: string | null;
  approved_at?: string | null;
  created_at?: string | null;
  raw_payload?: unknown;
};

export type ProductRoles = Map<string, string>;

function asJson(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

/** Pedido (transação principal) ao qual uma linha de `sales` pertence,
 * lido do raw_payload gravado do webhook. Null se não der pra saber. */
export function saleRowOrderId(row: SaleItemRow): string | null {
  const raw = asJson(row.raw_payload);
  if (!raw) return row.hotmart_transaction_id;
  const { isOrderBump, parentTransactionId } = extractOrderBump(raw);
  if (
    isOrderBump &&
    parentTransactionId &&
    parentTransactionId !== row.hotmart_transaction_id
  ) {
    return parentTransactionId;
  }
  return extractTransactionId(raw) ?? row.hotmart_transaction_id;
}

export function saleRowIsOrderBump(row: SaleItemRow): boolean {
  const raw = asJson(row.raw_payload);
  return raw ? extractOrderBump(raw).isOrderBump : false;
}

function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Valor/moeda efetivos de um item pro Purchase: moeda original da
 * transação quando existe (a Meta converte pra moeda da conta);
 * senão o gross_value já em BRL gravado no dashboard. */
export function saleItemValue(row: SaleItemRow): {
  value: number | null;
  currency: string;
} {
  const original = toNumber(row.original_value);
  if (original !== null && row.original_currency) {
    return { value: original, currency: row.original_currency };
  }
  return {
    value: toNumber(row.gross_value),
    currency: row.currency || "BRL",
  };
}

function sameBuyerOrVisitor(a: SaleItemRow, b: SaleItemRow): boolean {
  if (a.buyer_email_hash && b.buyer_email_hash) {
    return a.buyer_email_hash === b.buyer_email_hash;
  }
  if (a.visitor_id && b.visitor_id) return a.visitor_id === b.visitor_id;
  return false;
}

function minutesApart(a: SaleItemRow, b: SaleItemRow): number | null {
  const ta = Date.parse(a.approved_at ?? a.created_at ?? "");
  const tb = Date.parse(b.approved_at ?? b.created_at ?? "");
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null;
  return Math.abs(ta - tb) / 60000;
}

// Janela do fallback sem parent_purchase_transaction: bump e principal
// do mesmo checkout aprovam praticamente juntos.
export const ORDER_FALLBACK_WINDOW_MINUTES = 15;

/**
 * Resolve o pedido da transação atual. Caminho principal: parent do
 * order bump. Fallback (payload sem vínculo, ex.: formato antigo): se
 * o produto atual tem papel order_bump na oferta, procura a compra
 * principal do mesmo comprador/visitante aprovada na janela — sem
 * isso cada bump viraria um Purchase separado de novo.
 */
export function resolveOrderId(params: {
  current: SaleItemRow;
  candidates: SaleItemRow[];
  roles: ProductRoles;
}): string {
  const { current, candidates, roles } = params;
  const linked = saleRowOrderId(current);
  if (linked && linked !== current.hotmart_transaction_id) return linked;

  const currentRole = current.product_id
    ? roles.get(String(current.product_id))
    : undefined;
  if (currentRole === "order_bump") {
    const principal = candidates
      .filter(
        (row) =>
          row.hotmart_transaction_id !== current.hotmart_transaction_id &&
          row.product_id &&
          roles.get(String(row.product_id)) === "principal" &&
          sameBuyerOrVisitor(row, current) &&
          (minutesApart(row, current) ?? Infinity) <=
            ORDER_FALLBACK_WINDOW_MINUTES,
      )
      .sort(
        (a, b) =>
          (minutesApart(a, current) ?? Infinity) -
          (minutesApart(b, current) ?? Infinity),
      )[0];
    if (principal) return principal.hotmart_transaction_id;
  }

  return current.hotmart_transaction_id;
}

/**
 * Itens aprovados do pedido: principal + bumps ligados pelo parent.
 * Inclui também bump sem vínculo no payload quando o papel do produto
 * é order_bump e comprador/visitante + janela batem com a principal
 * (mesmo fallback de resolveOrderId, visto do lado da principal).
 * Deduplica por transação — reentrega de webhook não soma duas vezes.
 */
export function collectOrderItems(params: {
  orderId: string;
  current: SaleItemRow;
  candidates: SaleItemRow[];
  roles: ProductRoles;
}): SaleItemRow[] {
  const { orderId, current, candidates, roles } = params;
  const byTransaction = new Map<string, SaleItemRow>();

  const principalRow =
    candidates.find((row) => row.hotmart_transaction_id === orderId) ??
    (current.hotmart_transaction_id === orderId ? current : undefined);
  const anchor = principalRow ?? current;

  for (const row of [...candidates, current]) {
    if (row.status && row.status !== "approved") continue;
    if (saleRowOrderId(row) === orderId) {
      byTransaction.set(row.hotmart_transaction_id, row);
      continue;
    }
    // Fallback: bump sem parent no payload, casado por papel +
    // comprador/visitante + janela com a principal do pedido.
    const role = row.product_id ? roles.get(String(row.product_id)) : undefined;
    if (
      role === "order_bump" &&
      !saleRowIsOrderBump(row) &&
      row.hotmart_transaction_id !== orderId &&
      sameBuyerOrVisitor(row, anchor) &&
      (minutesApart(row, anchor) ?? Infinity) <= ORDER_FALLBACK_WINDOW_MINUTES
    ) {
      byTransaction.set(row.hotmart_transaction_id, row);
    }
  }

  // Principal primeiro, bumps depois (ordem estável por transação).
  return [...byTransaction.values()].sort((a, b) => {
    if (a.hotmart_transaction_id === orderId) return -1;
    if (b.hotmart_transaction_id === orderId) return 1;
    return a.hotmart_transaction_id.localeCompare(b.hotmart_transaction_id);
  });
}

/**
 * Quem envia o Purchase do pedido: a transação principal quando ela
 * está entre os itens; sem principal (bump standalone / principal
 * fora da oferta), a menor transação entre os bumps — determinístico,
 * pra dois bumps do mesmo pedido não mandarem dois Purchases.
 */
export function designatedSenderTransactionId(
  orderId: string,
  items: SaleItemRow[],
): string | null {
  if (items.length === 0) return null;
  if (items.some((row) => row.hotmart_transaction_id === orderId)) {
    return orderId;
  }
  return items
    .map((row) => row.hotmart_transaction_id)
    .sort((a, b) => a.localeCompare(b))[0]!;
}

/** event_id estável do pedido — mesmo id em reentrega/atualização
 * tardia, pra Meta deduplicar em vez de contar outro Purchase. */
export function purchaseEventId(orderId: string): string {
  return `hotmart-${orderId}`;
}

export type PurchaseCustomData = {
  value: number;
  currency: string;
  content_type: "product";
  content_ids: string[];
  contents: { id: string; quantity: number; item_price: number }[];
  num_items: number;
  order_id: string;
};

/**
 * custom_data do Purchase único do pedido: valor total somando
 * principal + bumps, todos os itens em content_ids/contents,
 * num_items e order_id (transação principal). Moedas mistas entre
 * itens (não deveria acontecer no mesmo checkout) caem pra soma em
 * BRL do gross_value convertido.
 */
export function buildPurchaseCustomData(
  orderId: string,
  items: SaleItemRow[],
): PurchaseCustomData {
  const effective = items.map((row) => ({ row, ...saleItemValue(row) }));
  const currencies = new Set(effective.map((item) => item.currency));

  let total: number;
  let currency: string;
  let itemPrices: number[];
  if (currencies.size <= 1) {
    currency = effective[0]?.currency ?? "BRL";
    itemPrices = effective.map((item) => round2(item.value ?? 0));
    total = round2(itemPrices.reduce((sum, price) => sum + price, 0));
  } else {
    currency = "BRL";
    itemPrices = items.map((row) => round2(toNumber(row.gross_value) ?? 0));
    total = round2(itemPrices.reduce((sum, price) => sum + price, 0));
  }

  const contents = items
    .map((row, index) => ({
      id: row.product_id ? String(row.product_id) : row.hotmart_transaction_id,
      quantity: 1,
      item_price: itemPrices[index] ?? 0,
    }))
    .filter((item) => item.id);

  return {
    value: total,
    currency,
    content_type: "product",
    content_ids: contents.map((item) => item.id),
    contents,
    num_items: contents.length,
    order_id: orderId,
  };
}
