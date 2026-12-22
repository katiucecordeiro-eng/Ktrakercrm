import { NextResponse, after } from "next/server";
import { timingSafeEqual } from "node:crypto";

import { createAdminClient } from "@/lib/supabase/admin";
import { hotmartWebhookSchema } from "@/lib/validations/hotmart";
import { sha256 } from "@/lib/crypto/hash";
import { sendMetaEvent } from "@/lib/meta/capi";
import { sendGa4Event } from "@/lib/ga4/measurement-protocol";
import { resolveVisitor } from "@/lib/hotmart/resolve-visitor";
import {
  extractSck,
  extractSrc,
  extractTransactionId,
  extractProductId,
  extractBuyer,
  extractCartAbandonmentLead,
  extractPurchaseValue,
  extractPayment,
  extractIdFromUtm,
  extractOrderDate,
  extractApprovedDate,
  extractNetValue,
  PURCHASE_EVENT_STATUS,
} from "@/lib/hotmart/extract";
import { convertToBRL, needsConversion } from "@/lib/utils/currency-convert";
import { resolveHotmartProductName } from "@/lib/hotmart/product-names";
import {
  buildPurchaseCustomData,
  collectOrderItems,
  designatedSenderTransactionId,
  purchaseEventId,
  resolveOrderId,
  type ProductRoles,
  type SaleItemRow,
} from "@/lib/hotmart/purchase-order";
import type { Offer } from "@/lib/types/offer";

export const runtime = "nodejs";
// A agregação do pedido espera os webhooks dos order bumps chegarem
// (janela abaixo) antes de mandar o Purchase único — a função precisa
// viver o bastante pra isso dentro do after().
export const maxDuration = 60;

// Janela pra principal + bumps do mesmo checkout chegarem antes do
// Purchase agregado sair. Webhooks da Hotmart do mesmo pedido chegam
// em segundos; 30s cobre a dispersão normal sem atrasar atribuição
// (event_time continua sendo a data de aprovação). Ajustável por env
// (0 desliga a espera — útil em teste; teto de 50s pelo maxDuration).
function purchaseAggregationDelayMs(): number {
  const raw = Number(process.env.META_PURCHASE_AGGREGATION_DELAY_MS);
  if (!Number.isFinite(raw)) return 30_000;
  return Math.min(Math.max(raw, 0), 50_000);
}

type Json = Record<string, unknown>;
type SupabaseAdmin = ReturnType<typeof createAdminClient>;

// Some só o suficiente pra comparar duas strings sem nunca expor o valor
// completo em log algum — tamanho + começo/fim ajudam a apontar
// exatamente o tipo de divergência (token totalmente diferente vs. só
// truncado/com um caractere a mais) sem virar um vazamento de segredo.
function tokenFingerprint(value: string | null | undefined): string {
  if (!value) return "vazio";
  if (value.length <= 8) return `len=${value.length}`;
  return `len=${value.length} começa="${value.slice(0, 4)}" termina="${value.slice(-4)}"`;
}

// O header exato que a Hotmart usa pro hottok não é 100% garantido entre
// versões da API (v1/v2) — procura qualquer header cujo nome contenha
// "hottok" em vez de exigir o nome exato "hottok", e nunca loga o valor
// de nenhum outro header, só os nomes (não são segredo).
function findHottokHeader(request: Request): string | null {
  for (const [key, value] of request.headers.entries()) {
    if (key.toLowerCase().includes("hottok")) return value;
  }
  return null;
}

async function logWebhook(
  supabase: SupabaseAdmin | null,
  payload: unknown,
  status: string,
  error?: string,
) {
  if (!supabase) return;
  try {
    await supabase.from("webhook_logs").insert({
      source: "hotmart",
      payload: payload ?? null,
      status,
      error: error ?? null,
    });
  } catch (logError) {
    // O log é auditoria, não pode derrubar o webhook se o banco estiver
    // fora do ar.
    console.error("[api/webhooks/hotmart] falha ao gravar webhook_logs", logError);
  }
}

async function resolveOffer(supabase: SupabaseAdmin, productId: string): Promise<Offer | null> {
  const { data } = await supabase
    .from("offers")
    .select("*")
    .contains("hotmart_product_ids", [productId])
    .maybeSingle();
  return (data as Offer | null) ?? null;
}

const SALE_ITEM_FIELDS =
  "hotmart_transaction_id, product_id, product_name, gross_value, original_value, original_currency, currency, status, buyer_email_hash, visitor_id, approved_at, created_at, raw_payload";

async function fetchProductRoles(
  supabase: SupabaseAdmin,
  offerId: string,
): Promise<ProductRoles> {
  const { data } = await supabase
    .from("offer_product_roles")
    .select("hotmart_product_id, role")
    .eq("offer_id", offerId);
  const roles: ProductRoles = new Map();
  for (const row of (data as { hotmart_product_id: string; role: string }[] | null) ?? []) {
    roles.set(String(row.hotmart_product_id), row.role);
  }
  return roles;
}

// Itens candidatos do pedido: vendas aprovadas da oferta em volta da
// aprovação (principal + bumps aprovam juntos) + as transações
// explicitamente ligadas (atual e parent), mesmo fora da janela.
async function fetchOrderCandidates(
  supabase: SupabaseAdmin,
  offerId: string,
  anchorIso: string,
  transactionIds: string[],
): Promise<SaleItemRow[]> {
  const anchor = new Date(anchorIso).getTime();
  const since = new Date(anchor - 2 * 24 * 60 * 60 * 1000).toISOString();
  const until = new Date(anchor + 2 * 24 * 60 * 60 * 1000).toISOString();

  const [windowRes, linkedRes] = await Promise.all([
    supabase
      .from("sales")
      .select(SALE_ITEM_FIELDS)
      .eq("offer_id", offerId)
      .eq("status", "approved")
      .gte("approved_at", since)
      .lte("approved_at", until)
      .limit(500),
    supabase
      .from("sales")
      .select(SALE_ITEM_FIELDS)
      .eq("offer_id", offerId)
      .in("hotmart_transaction_id", transactionIds),
  ]);

  const byTransaction = new Map<string, SaleItemRow>();
  for (const row of [
    ...((windowRes.data as SaleItemRow[] | null) ?? []),
    ...((linkedRes.data as SaleItemRow[] | null) ?? []),
  ]) {
    byTransaction.set(row.hotmart_transaction_id, row);
  }
  return [...byTransaction.values()];
}

type PurchaseAttempt = {
  order_id?: string;
  item_transaction_ids?: string[];
  meta_status?: string;
};

// Tentativas anteriores de Purchase deste pedido (auditoria gravada
// em webhook_logs, sem PII) — é o que impede bump tardio de virar um
// segundo Purchase e permite reenviar o agregado atualizado com o
// MESMO event_id quando um item chega depois do envio.
async function fetchPurchaseAttempts(
  supabase: SupabaseAdmin,
  orderId: string,
): Promise<PurchaseAttempt[]> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from("webhook_logs")
    .select("payload, created_at")
    .eq("source", "hotmart")
    .eq("status", "meta_purchase_attempt")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(200);
  return ((data as { payload: PurchaseAttempt }[] | null) ?? [])
    .map((row) => row.payload)
    .filter((payload) => payload?.order_id === orderId);
}

/**
 * Manda UM Purchase por pedido (principal + order bumps somados).
 * Cada item aprovado agenda esta rotina; depois da janela de
 * agregação, só o sender designado do pedido envia — os demais itens
 * veem o envio registrado e não mandam outro. Item que chega depois
 * do envio reenvia o agregado completo com o mesmo event_id estável
 * (a Meta deduplica a contagem; o valor mais completo é o que vale
 * se ela aceitar a atualização).
 */
async function sendAggregatedPurchase(params: {
  supabase: SupabaseAdmin;
  offer: Offer;
  current: SaleItemRow;
  buyer: ReturnType<typeof extractBuyer>;
  visitor: Record<string, unknown> | null;
  approvedDate: string | null;
}) {
  const { supabase, offer, current, buyer, visitor, approvedDate } = params;

  const delayMs = purchaseAggregationDelayMs();
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));

  const anchorIso = approvedDate ?? new Date().toISOString();
  const preliminaryOrderId =
    // parent do bump, quando o payload traz o vínculo
    (() => {
      const raw = current.raw_payload as Json | undefined;
      const parent = (raw?.purchase as Json | undefined)?.order_bump as
        | Json
        | undefined;
      const parentId = parent?.parent_purchase_transaction;
      return typeof parentId === "string" && parentId
        ? parentId
        : current.hotmart_transaction_id;
    })();

  const [roles, candidates] = await Promise.all([
    fetchProductRoles(supabase, offer.id),
    fetchOrderCandidates(supabase, offer.id, anchorIso, [
      current.hotmart_transaction_id,
      preliminaryOrderId,
    ]),
  ]);

  const orderId = resolveOrderId({ current, candidates, roles });
  const items = collectOrderItems({ orderId, current, candidates, roles });
  if (items.length === 0) return;

  const itemIds = items.map((row) => row.hotmart_transaction_id).sort();
  const attempts = await fetchPurchaseAttempts(supabase, orderId);
  const priorSent = attempts.find((attempt) => attempt.meta_status === "sent");
  const priorSentItemIds = [...(priorSent?.item_transaction_ids ?? [])].sort();
  const sameItemsAsSent =
    priorSentItemIds.length === itemIds.length &&
    priorSentItemIds.every((id, index) => id === itemIds[index]);

  if (priorSent && sameItemsAsSent) return; // pedido já enviado completo

  const designated = designatedSenderTransactionId(orderId, items);
  const isDesignated = designated === current.hotmart_transaction_id;
  const priorFailedAttempt = attempts.some(
    (attempt) => attempt.meta_status === "failed",
  );
  // Item não-designado só envia se: o pedido já foi enviado sem ele
  // (bump tardio → agregado atualizado, mesmo event_id) ou o sender
  // designado tentou e falhou (retry por outro item do pedido).
  if (!isDesignated && !priorSent && !priorFailedAttempt) return;

  const customData = buildPurchaseCustomData(orderId, items);
  const eventId = purchaseEventId(orderId);

  // Data real de aprovação, dentro da janela de 7 dias da CAPI.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const approvedSeconds = approvedDate
    ? Math.floor(new Date(approvedDate).getTime() / 1000)
    : nowSeconds;
  const eventTime = Math.min(
    Math.max(approvedSeconds, nowSeconds - Math.floor(6.5 * 24 * 60 * 60)),
    nowSeconds,
  );

  const sendGa4 = attempts.length === 0;
  const [metaResult, ga4Result] = await Promise.all([
    sendMetaEvent({
      offer,
      eventName: "Purchase",
      eventId,
      eventTime,
      // IP/user-agent/landing/fbp/fbc guardados no visitante na visita
      // — sem eles o Purchase servidor perde qualidade de match (EMQ)
      // mesmo com email/telefone presentes.
      eventSourceUrl: (visitor?.landing_page as string | null) ?? null,
      clientIpAddress: (visitor?.ip as string | null) ?? null,
      clientUserAgent: (visitor?.user_agent as string | null) ?? null,
      fbp: (visitor?.fbp as string | null) ?? null,
      fbc: (visitor?.fbc as string | null) ?? null,
      fbclid: (visitor?.fbclid as string | null) ?? null,
      externalId: (visitor?.id as string | undefined) ?? buyer.email ?? orderId,
      email: buyer.email,
      phone: buyer.phone,
      firstName: buyer.firstName,
      lastName: buyer.lastName,
      city: buyer.city,
      state: buyer.state,
      zipCode: buyer.zipCode,
      countryCode: buyer.countryCode,
      customData: { ...customData },
    }),
    sendGa4
      ? sendGa4Event({
          offer,
          eventName: "Purchase",
          clientId:
            (visitor?.ga_client_id as string | null) ||
            (visitor?.id as string | undefined) ||
            orderId,
          params: {
            value: customData.value,
            currency: customData.currency,
            transaction_id: orderId,
            items: customData.contents.map((item) => ({
              item_id: item.id,
              quantity: item.quantity,
              price: item.item_price,
            })),
          },
        })
      : Promise.resolve({ status: "skipped" as const, response: null }),
  ]);

  await logWebhook(
    supabase,
    {
      order_id: orderId,
      event_id: eventId,
      sender_transaction_id: current.hotmart_transaction_id,
      item_transaction_ids: itemIds,
      custom_data: customData,
      meta_status: metaResult.status,
      ga4_status: ga4Result.status,
    },
    "meta_purchase_attempt",
  );

  if (metaResult.status === "failed" || ga4Result.status === "failed") {
    console.error("[api/webhooks/hotmart] falha ao notificar Meta/GA4", {
      orderId,
      eventId,
      metaResult,
      ga4Result,
    });
  }
}

async function handlePurchaseEvent(
  supabase: SupabaseAdmin,
  data: Json,
  status: string,
): Promise<string> {
  const productId = extractProductId(data);
  if (!productId) return "no_product_id";

  const offer = await resolveOffer(supabase, productId);
  if (!offer) return "no_offer_match";

  const transactionId = extractTransactionId(data);
  if (!transactionId) return "no_transaction_id";

  const buyer = extractBuyer(data);
  const sck = extractSck(data);
  const src = extractSrc(data);
  const visitor = await resolveVisitor(supabase, sck, buyer.email);

  const utmCampaign = visitor?.utm_campaign ?? null;
  const utmMedium = visitor?.utm_medium ?? null;
  const utmContent = visitor?.utm_content ?? null;

  const { data: existingSale } = await supabase
    .from("sales")
    .select("id, status")
    .eq("hotmart_transaction_id", transactionId)
    .maybeSingle();

  const wasApproved = existingSale?.status === "approved";
  const { value: originalValue, currency: originalCurrency } = extractPurchaseValue(data);
  // O público é majoritariamente brasileiro, mas de vez em quando um
  // comprador estrangeiro paga em outra moeda — sem converter, esse valor
  // entrava bruto no dashboard, somado como se já fosse BRL junto com o
  // resto (inflando/distorcendo todos os agregados). gross_value/currency
  // gravados sempre em BRL; original_value/original_currency guardam o
  // valor bruto original só como referência. Mantém o valor/moeda originais
  // pro Meta CAPI/GA4 abaixo — a Meta já faz sua própria conversão pra
  // moeda da conta ao consolidar ROAS, então enviar o valor "de verdade"
  // da transação é mais correto do que reconverter antes de mandar.
  let grossValue = originalValue;
  let currency = originalCurrency;
  let originalValueForRow: number | null = null;
  let originalCurrencyForRow: string | null = null;
  // Comissão líquida (o que a usuária de fato recebe, sem a taxa da
  // Hotmart) — mesma taxa de câmbio da conversão do valor bruto acima,
  // já que a Hotmart faz o split de comissão na moeda da própria venda.
  let netValue = extractNetValue(data);
  if (originalValue !== null && needsConversion(originalCurrency)) {
    const converted = await convertToBRL(originalValue, originalCurrency);
    if (converted) {
      grossValue = converted.valueBRL;
      currency = "BRL";
      originalValueForRow = originalValue;
      originalCurrencyForRow = originalCurrency;
      if (netValue !== null) netValue *= converted.rate;
    } else {
      console.error("[api/webhooks/hotmart] falha ao converter valor pra BRL, gravando valor original", {
        transactionId,
        originalValue,
        originalCurrency,
      });
    }
  }
  const payment = extractPayment(data);
  const now = new Date().toISOString();
  // Datas reais da compra (não a hora em que o webhook foi processado) —
  // sem isso, um reenvio da Hotmart (reprocessamento manual, ou uma
  // entrega atrasada) grava a venda como se tivesse acontecido agora,
  // igual ao bug já corrigido no backfill retroativo (ver extractOrderDate).
  const orderDate = extractOrderDate(data);
  const approvedDate = extractApprovedDate(data);
  const product = data.product as Json | undefined;

  const saleRow: Record<string, unknown> = {
    offer_id: offer.id,
    visitor_id: visitor?.id ?? null,
    hotmart_transaction_id: transactionId,
    product_id: productId,
    product_name: resolveHotmartProductName(productId, product?.name as string | undefined),
    status,
    payment_method: payment.method,
    installments: payment.installments,
    gross_value: grossValue,
    // Comissão líquida da usuária (data.commissions, source PRODUCER) —
    // null quando o payload ainda não trouxe o split (ex. venda pendente).
    net_value: netValue,
    currency,
    original_value: originalValueForRow,
    original_currency: originalCurrencyForRow,
    buyer_email_hash: buyer.email ? sha256(buyer.email) : null,
    buyer_name: buyer.name,
    utm_source: visitor?.utm_source ?? src ?? null,
    utm_medium: utmMedium,
    utm_campaign: utmCampaign,
    utm_content: utmContent,
    utm_term: visitor?.utm_term ?? null,
    campaign_id: extractIdFromUtm(utmCampaign),
    adset_id: extractIdFromUtm(utmMedium),
    ad_id: extractIdFromUtm(utmContent),
    raw_payload: data,
  };

  // created_at só é setado explicitamente na primeira gravação dessa
  // transação — um upsert de atualização de status (ex. aprovado →
  // reembolsado) não deve mexer em quando a compra foi de fato iniciada.
  if (!existingSale && orderDate) saleRow.created_at = orderDate;
  if (status === "approved") saleRow.approved_at = approvedDate ?? now;
  if (status === "refunded" || status === "chargeback") saleRow.refunded_at = now;

  await supabase.from("sales").upsert(saleRow, { onConflict: "hotmart_transaction_id" });

  // offer.active=false ("Pausar" em Configurações → Ofertas) nunca deixa
  // de gravar a venda em si — só corta o sinal de saída pra Meta/GA4,
  // que é o que a usuária quer poder desligar rápido pra isolar se o
  // tracking tem algo a ver com um problema de vendas, sem perder dado.
  if (status === "approved" && !wasApproved && offer.active) {
    // UM Purchase por pedido: principal e cada bump chegam em webhooks
    // separados, mas só o sender designado do pedido envia — com valor
    // total, content_ids/contents de todos os itens e event_id
    // estável do pedido (ver sendAggregatedPurchase).
    const currentItem: SaleItemRow = {
      hotmart_transaction_id: transactionId,
      product_id: productId,
      product_name: saleRow.product_name as string | null,
      gross_value: grossValue,
      original_value: originalValueForRow,
      original_currency: originalCurrencyForRow,
      currency,
      status,
      buyer_email_hash: buyer.email ? sha256(buyer.email) : null,
      visitor_id: visitor?.id ?? null,
      approved_at: approvedDate ?? now,
      created_at: orderDate ?? now,
      raw_payload: data,
    };
    after(async () => {
      try {
        await sendAggregatedPurchase({
          supabase,
          offer,
          current: currentItem,
          buyer,
          visitor: visitor as Record<string, unknown> | null,
          approvedDate,
        });
      } catch (error) {
        console.error("[api/webhooks/hotmart] falha no Purchase agregado", {
          transactionId,
          error,
        });
      }
    });
  }

  return "processed";
}

async function handleCartAbandonment(supabase: SupabaseAdmin, data: Json): Promise<string> {
  const productId = extractProductId(data);
  if (!productId) return "no_product_id";

  const offer = await resolveOffer(supabase, productId);
  if (!offer) return "no_offer_match";

  const lead = extractCartAbandonmentLead(data);
  const sck = extractSck(data);
  const visitor = sck
    ? (await supabase.from("visitors").select("id").eq("id", sck).maybeSingle()).data
    : null;

  await supabase.from("leads").insert({
    offer_id: offer.id,
    visitor_id: visitor?.id ?? null,
    name: lead.name,
    email: lead.email,
    phone: lead.phone,
    source: "hotmart_cart_abandonment",
  });

  return "processed";
}

export async function POST(request: Request) {
  let supabase: SupabaseAdmin | null;
  try {
    supabase = createAdminClient();
  } catch (error) {
    console.error("[api/webhooks/hotmart] Supabase não configurado", error);
    supabase = null;
  }

  let rawBody: unknown = null;

  try {
    rawBody = await request.json();
  } catch {
    await logWebhook(supabase, null, "invalid_json");
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const parsed = hotmartWebhookSchema.safeParse(rawBody);
  if (!parsed.success) {
    await logWebhook(supabase, rawBody, "invalid_payload", parsed.error.message);
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const payload = parsed.data;
  const receivedToken = (findHottokHeader(request) || payload.hottok || "").trim();
  const expectedToken = process.env.HOTMART_HOTTOK?.trim();

  // .trim() nos dois lados — um espaço em branco colado sem querer no
  // valor da env var na Vercel (ou no header/body vindo da Hotmart) faz
  // essa comparação falhar de um jeito invisível, sem nenhuma pista de
  // que os valores "parecem" iguais.
  // Comparação em tempo constante quando os tamanhos batem — evita
  // vazar o token por timing. Sem HOTMART_HOTTOK configurada o webhook
  // segue aceitando (compatibilidade), mas isso deve ser tratado como
  // pendência de segurança: em produção ela está configurada.
  const tokenMatches =
    expectedToken !== undefined &&
    receivedToken.length === expectedToken.length &&
    timingSafeEqual(Buffer.from(receivedToken), Buffer.from(expectedToken));
  if (expectedToken && !tokenMatches) {
    const headerNames = Array.from(request.headers.keys()).join(", ");
    await logWebhook(
      supabase,
      payload,
      "invalid_hottok",
      `recebido: ${tokenFingerprint(receivedToken)} | esperado (HOTMART_HOTTOK): ${tokenFingerprint(expectedToken)} | headers: ${headerNames}`,
    );
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  if (!supabase) {
    return NextResponse.json({ ok: false, error: "supabase_not_configured" }, { status: 200 });
  }

  try {
    const data = payload.data as Json;
    let resultStatus: string;

    if (payload.event === "PURCHASE_OUT_OF_SHOPPING_CART") {
      resultStatus = await handleCartAbandonment(supabase, data);
    } else {
      const status = PURCHASE_EVENT_STATUS[payload.event];
      if (status) {
        resultStatus = await handlePurchaseEvent(supabase, data, status);
      } else {
        await logWebhook(supabase, payload, "ignored_event");
        return NextResponse.json({ ok: true });
      }
    }

    // "processed" é sucesso de verdade; qualquer outro valor (no_product_id,
    // no_offer_match, no_transaction_id) indica que o webhook chegou mas
    // nada foi gravado — antes isso era logado como "processed" mesmo
    // assim, mascarando vendas reais que caíam sem oferta correspondente
    // (ex.: product.id não bate com nenhum offers.hotmart_product_ids).
    await logWebhook(supabase, payload, resultStatus);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[api/webhooks/hotmart] erro inesperado", error);
    await logWebhook(
      supabase,
      payload,
      "error",
      error instanceof Error ? error.message : String(error),
    );
    // 200 mesmo em erro interno: evita que a Hotmart fique reentregando o
    // mesmo webhook indefinidamente enquanto o payload já está logado.
    return NextResponse.json({ ok: false }, { status: 200 });
  }
}
