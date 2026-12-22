#!/usr/bin/env node
// Self-test do servidor CAPI sem rede, banco ou compra real:
// compila os módulos puros (hash, payload Meta, extratores Hotmart,
// agregação de pedido) num diretório temporário e roda as asserções.
// Uso: npm run test:capi
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(path.join(tmpdir(), "ktrater-capi-test-"));

execFileSync(
  path.join(root, "node_modules", ".bin", "tsc"),
  [
    "lib/crypto/hash.ts",
    "lib/meta/capi-payload.ts",
    "lib/hotmart/extract.ts",
    "lib/hotmart/purchase-order.ts",
    "lib/validations/track.ts",
    "--outDir",
    outDir,
    "--module",
    "commonjs",
    "--target",
    "es2022",
    "--moduleResolution",
    "node",
    "--esModuleInterop",
    "--skipLibCheck",
  ],
  { cwd: root, stdio: "inherit" },
);

// Os módulos compilados ficam em /tmp; aponta o NODE_PATH pro
// node_modules do projeto pra resolver dependências (zod).
const require = createRequire(import.meta.url);
process.env.NODE_PATH = path.join(root, "node_modules");
const Module = require("node:module");
Module.globalPaths.push(process.env.NODE_PATH);
Module._initPaths();
const { normalizePhone, sha256 } = require(path.join(outDir, "crypto/hash.js"));
const { buildMetaEvent, isMetaInternalOnlyEvent } = require(
  path.join(outDir, "meta/capi-payload.js"),
);
const { extractBuyer, extractOrderBump, extractOrderId } = require(
  path.join(outDir, "hotmart/extract.js"),
);
const {
  buildPurchaseCustomData,
  collectOrderItems,
  designatedSenderTransactionId,
  purchaseEventId,
  resolveOrderId,
} = require(path.join(outDir, "hotmart/purchase-order.js"));
const { trackEventSchema } = require(path.join(outDir, "validations/track.js"));

let passed = 0;
function check(name, condition) {
  if (!condition) throw new Error(`FALHOU: ${name}`);
  passed += 1;
  console.log(`ok - ${name}`);
}
const sha = (v) => createHash("sha256").update(v).digest("hex");

// ── Telefone DDI 55 ──────────────────────────────────────────────────
check("telefone DDD+celular ganha DDI 55", normalizePhone("(11) 98765-4321") === "5511987654321");
check("telefone já com +55 é preservado", normalizePhone("+55 11 98765-4321") === "5511987654321");
check("telefone 0055 vira 55", normalizePhone("005511987654321") === "5511987654321");
check("telefone com tronco 0 ganha DDI", normalizePhone("011987654321") === "5511987654321");
check("telefone sem DDD não é inventado", normalizePhone("98765-4321") === "");
check(
  "checkout_phone_code (DDD separado) é juntado",
  extractBuyer({ buyer: { checkout_phone: "987654321", checkout_phone_code: "11" } }).phone ===
    "11987654321",
);

// ── ViewContent: mesmo event_id, fbc/fbp/IP/UA, contents ────────────
const viewContent = buildMetaEvent({
  eventName: "ViewContent",
  eventId: "vc-123e4567-e89b-12d3-a456-426614174000",
  eventTime: 1766000000,
  eventSourceUrl: "https://exemplo.com/pagina",
  clientIpAddress: "203.0.113.10",
  clientUserAgent: "Mozilla/5.0 (teste)",
  fbp: "fb.1.1766000000000.123456789",
  fbclid: "IwAR-teste",
  externalId: "visitor-uuid",
  phone: "(11) 98765-4321",
  customData: {
    content_type: "product",
    content_ids: ["5429078"],
    contents: [{ id: "5429078", quantity: 1, item_price: 49.9 }],
    value: 49.9,
    currency: "BRL",
  },
});
check("ViewContent mantém o event_id do pixel verbatim", viewContent.event_id === "vc-123e4567-e89b-12d3-a456-426614174000");
check("ViewContent leva fbp", viewContent.user_data.fbp === "fb.1.1766000000000.123456789");
check("fbc montado do fbclid", viewContent.user_data.fbc === "fb.1.1766000000000.IwAR-teste");
check("ViewContent leva IP e UA", viewContent.user_data.client_ip_address === "203.0.113.10" && viewContent.user_data.client_user_agent.includes("Mozilla"));
check("ph é hash do telefone com DDI 55", viewContent.user_data.ph === sha("5511987654321"));
check("ph confere com sha256 do projeto", viewContent.user_data.ph === sha256("5511987654321"));
check("custom_data do ViewContent preservado", viewContent.custom_data.content_ids[0] === "5429078" && viewContent.custom_data.contents[0].item_price === 49.9);

// Validação aceita event_id não-UUID e normaliza content_ids p/ string.
const parsed = trackEventSchema.safeParse({
  offer_slug: "seda",
  visitor_id: "123e4567-e89b-12d3-a456-426614174000",
  event_name: "ViewContent",
  event_id: "vc-abc123",
  custom_data: { content_ids: [5429078], contents: [{ id: 5429078, quantity: 1, item_price: 49.9 }] },
});
check("track aceita event_id compartilhado não-UUID", parsed.success);
check("content_ids numérico vira string", parsed.success && parsed.data.custom_data.content_ids[0] === "5429078");

// ── Eventos internos nunca vão pra Meta ──────────────────────────────
for (const name of ["Scroll50", "Scroll75", "Scroll90", "PageDuration"]) {
  check(`${name} é interno`, isMetaInternalOnlyEvent(name));
  check(
    `${name} não gera payload Meta`,
    buildMetaEvent({ eventName: name, eventId: "x1", eventTime: 1, externalId: "v" }) === null,
  );
}

// ── Purchase: UM por pedido, total principal + bumps ────────────────
const approvedAt = "2026-12-22T15:00:00.000Z";
const principal = {
  hotmart_transaction_id: "HP-PRINCIPAL",
  product_id: "5429078",
  gross_value: 49.9,
  currency: "BRL",
  status: "approved",
  buyer_email_hash: "hash-compradora",
  visitor_id: "visitor-uuid",
  approved_at: approvedAt,
  raw_payload: {
    product: { id: 5429078 },
    purchase: { transaction: "HP-PRINCIPAL", order_bump: { is_order_bump: false } },
  },
};
const bump1 = {
  hotmart_transaction_id: "HP-BUMP-1",
  product_id: "6781914",
  gross_value: 19.9,
  currency: "BRL",
  status: "approved",
  buyer_email_hash: "hash-compradora",
  visitor_id: "visitor-uuid",
  approved_at: approvedAt,
  raw_payload: {
    product: { id: 6781914 },
    purchase: {
      transaction: "HP-BUMP-1",
      order_bump: { is_order_bump: true, parent_purchase_transaction: "HP-PRINCIPAL" },
    },
  },
};
const bump2 = {
  ...bump1,
  hotmart_transaction_id: "HP-BUMP-2",
  product_id: "5564604",
  gross_value: 12.9,
  raw_payload: {
    product: { id: 5564604 },
    purchase: {
      transaction: "HP-BUMP-2",
      order_bump: { is_order_bump: true, parent_purchase_transaction: "HP-PRINCIPAL" },
    },
  },
};
const outraVenda = {
  ...principal,
  hotmart_transaction_id: "HP-OUTRA",
  raw_payload: { purchase: { transaction: "HP-OUTRA" } },
};
const roles = new Map([
  ["5429078", "principal"],
  ["6781914", "order_bump"],
  ["5564604", "order_bump"],
]);
const candidates = [principal, bump1, bump2, outraVenda];

check("extractOrderBump lê o vínculo", extractOrderBump(bump1.raw_payload).parentTransactionId === "HP-PRINCIPAL");
check("extractOrderId do bump é a principal", extractOrderId(bump1.raw_payload) === "HP-PRINCIPAL");
check("resolveOrderId do bump é a principal", resolveOrderId({ current: bump1, candidates, roles }) === "HP-PRINCIPAL");

const items = collectOrderItems({ orderId: "HP-PRINCIPAL", current: principal, candidates, roles });
check("pedido junta principal + 2 bumps (sem a outra venda)", items.length === 3);
check("sender designado é a principal", designatedSenderTransactionId("HP-PRINCIPAL", items) === "HP-PRINCIPAL");
check("event_id estável do pedido", purchaseEventId("HP-PRINCIPAL") === "hotmart-HP-PRINCIPAL");

const custom = buildPurchaseCustomData("HP-PRINCIPAL", items);
check("valor total = 49,90 + 19,90 + 12,90", custom.value === 82.7);
check("currency BRL", custom.currency === "BRL");
check("content_type product", custom.content_type === "product");
check("content_ids com os 3 itens", JSON.stringify(custom.content_ids) === JSON.stringify(["5429078", "6781914", "5564604"]));
check("contents com item_price por item", custom.contents[1].item_price === 19.9 && custom.contents[2].quantity === 1);
check("num_items = 3", custom.num_items === 3);
check("order_id = transação principal", custom.order_id === "HP-PRINCIPAL");

// Bump sem parent no payload: fallback por papel + comprador + janela.
const bumpSemParent = {
  ...bump1,
  hotmart_transaction_id: "HP-BUMP-SEM-PARENT",
  raw_payload: { purchase: { transaction: "HP-BUMP-SEM-PARENT" } },
};
check(
  "fallback sem parent casa com a principal",
  resolveOrderId({ current: bumpSemParent, candidates: [principal, bumpSemParent], roles }) === "HP-PRINCIPAL",
);
const itemsFallback = collectOrderItems({
  orderId: "HP-PRINCIPAL",
  current: principal,
  candidates: [principal, bumpSemParent],
  roles,
});
check("principal agrega bump sem parent via fallback", itemsFallback.length === 2);

// Sem principal entre os itens: sender determinístico entre os bumps.
check(
  "sem principal, sender é o menor bump",
  designatedSenderTransactionId("HP-PRINCIPAL", [bump2, bump1]) === "HP-BUMP-1",
);

console.log(`\n${passed} verificações passaram.`);
