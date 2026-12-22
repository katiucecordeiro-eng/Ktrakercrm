import { createHash } from "node:crypto";

// SHA-256 normalizado conforme especificação da Meta (lowercase + trim
// antes de hashear) — usado em email, telefone e external_id.
export function sha256(value: string): string {
  return createHash("sha256").update(value.trim().toLowerCase()).digest("hex");
}

/**
 * Normaliza telefone pro formato que a Meta espera em `ph` (antes do
 * hash): só dígitos, com DDI, sem `+`/espaços/parênteses.
 *
 * O público é brasileiro e a Hotmart frequentemente entrega o telefone
 * sem DDI (só DDD + número, às vezes com o DDD em campo separado —
 * ver extractBuyer). Sem o 55 o hash nunca casa com o telefone que a
 * Meta tem da pessoa, então número BR de 10/11 dígitos (DDD + fixo/
 * celular) ganha o DDI 55 aqui. Número que já vem com DDI (12/13
 * dígitos começando com 55, ou outro país com 11+ dígitos e country
 * não-BR) é preservado. Retorna "" quando não dá pra montar um número
 * discável (ex.: só o número local sem DDD) — quem chama omite o `ph`
 * em vez de mandar hash de telefone incompleto.
 */
export function normalizePhone(
  phone: string,
  countryCode?: string | null,
): string {
  let digits = phone.replace(/[^\d]/g, "");
  if (!digits) return "";

  // Prefixo internacional discado ("0055...") vira só o DDI.
  if (digits.startsWith("00")) digits = digits.slice(2);

  const country = countryCode?.trim().toUpperCase();
  const isBrazil = !country || country === "BR" || country === "BRA" || country === "55";

  if (isBrazil) {
    // Já com DDI: 55 + DDD + número (12 ou 13 dígitos).
    if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) {
      return digits;
    }
    // Tronco nacional "0" + DDD + número.
    if (digits.startsWith("0") && (digits.length === 11 || digits.length === 12)) {
      digits = digits.slice(1);
    }
    // DDD + número, sem DDI.
    if (digits.length === 10 || digits.length === 11) {
      return `55${digits}`;
    }
    // Sem DDD (8/9 dígitos) ou formato irreconhecível: não inventa.
    return digits.length >= 12 ? digits : "";
  }

  // Outro país: assume que já veio com DDI se tiver tamanho plausível.
  return digits.length >= 10 ? digits : "";
}
