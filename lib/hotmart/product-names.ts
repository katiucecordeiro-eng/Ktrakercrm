// Nomes canônicos dos order bumps do SEDA, conferidos no inventário da
// Hotmart em 17/12/2026. O nome exibido no KTracker vem de
// sales.product_name (gravado a partir do payload da Hotmart), e vendas
// antigas ficaram gravadas com nomes que não existem na conta
// ("Arte de Ser Mãe" / "Protocolo Calmaria"). offer_product_roles só
// guarda o papel do produto, sem nome — por isso a correção é por
// product_id aqui, aplicada na gravação e na exibição, sem precisar
// alterar linhas históricas no Supabase.
export const CANONICAL_HOTMART_PRODUCT_NAMES: Record<string, string> = {
  "5546174": "A Arte do Texto Quente",
  "5564604": "O Mapa do Date Inesquecível",
  "6781914": "Protocolo Anti-Ghosting Sáfico",
};

// Aliases legados gravados em sales.product_name para os bumps acima.
// Só entram nomes comprovadamente inexistentes na conta Hotmart; qualquer
// outro nome vindo do payload é preservado como está.
const LEGACY_PRODUCT_NAME_ALIASES: Record<string, string> = {
  "arte de ser mãe": "Protocolo Anti-Ghosting Sáfico",
  "protocolo calmaria": "O Mapa do Date Inesquecível",
};

export function resolveHotmartProductName(
  productId: string | null | undefined,
  productName: string | null | undefined,
): string | null {
  if (productId && CANONICAL_HOTMART_PRODUCT_NAMES[String(productId)]) {
    return CANONICAL_HOTMART_PRODUCT_NAMES[String(productId)];
  }
  const trimmed = productName?.trim();
  if (!trimmed) return null;
  return LEGACY_PRODUCT_NAME_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}
