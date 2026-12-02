/**
 * Preço e margem dos anúncios no Dashboard do SKU.
 *
 * **Preço.** `get_sku_listings` já devolve o preço cadastrado do anúncio
 * (`price`) e o preço com campanha ativa do Mercado Livre (`promotional_price`,
 * D-389). O cliente paga o EFETIVO: o promocional quando há campanha que baixa
 * o preço, senão o cadastrado — a mesma regra do diagnóstico do SKU.
 *
 * **Margem.** É a margem REALIZADA de `get_sku_margins` (5X, D-720), a mesma
 * da Curva ABC e da Reposição: `(recebido − custo) ÷ receita` dos pedidos
 * cobertos do período, por conta e no consolidado (soma dos valores, nunca
 * média das porcentagens). Ela é da CONTA, não do anúncio: dois anúncios da
 * mesma conta mostram a mesma margem, e a tela diz isso. Sem pedido coberto,
 * a margem é "—", nunca 0%.
 */

import { evaluateSkuMargin } from "@sb/domain";

import type { LeituraMargens, MargemConta, MargemRecorte } from "./purchase-analysis";
import type { Tom } from "../components/tone";

/** A chave de um anúncio na leitura por anúncio: marketplace, conta/loja e o id do anúncio. */
export function chaveDoAnuncio(marketplace: string, contaId: string, anuncio: string): string {
  return `${marketplace}:${contaId}:${anuncio}`;
}

/**
 * As linhas de `get_sku_listing_margins` com a margem calculada pela MESMA
 * fórmula do domínio de `get_sku_margins`. Linha sem anúncio (pedido da Shopee
 * com o SKU em mais de um anúncio) fica fora: não é de anúncio nenhum.
 * Devolve `null` se alguma linha vier fora do contrato — a tela então cai na
 * margem da conta, em vez de mostrar número de origem duvidosa.
 */
export function lerMargensPorAnuncio(linhas: unknown): ReadonlyMap<string, MargemRecorte> | null {
  if (!Array.isArray(linhas)) return null;

  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : Number.NaN);
  const mapa = new Map<string, MargemRecorte>();

  for (const cru of linhas) {
    if (typeof cru !== "object" || cru === null) return null;

    const l = cru as Record<string, unknown>;

    if (typeof l.marketplace !== "string" || typeof l.conta_id !== "string") return null;
    if (l.anuncio === null) continue;
    if (typeof l.anuncio !== "string") return null;

    const valores = [l.unidades, l.pedidos, l.receita, l.pedidos_cobertos, l.receita_coberta, l.recebido_coberto, l.custo_coberto, l.pedidos_custo_atual].map(num);

    if (valores.some((v) => Number.isNaN(v))) return null;

    const [units, orders, revenue, coveredOrders, coveredRevenue, coveredReceived, coveredCost, currentCostOrders] = valores;
    const totais = {
      units: units ?? 0,
      orders: orders ?? 0,
      revenue: revenue ?? 0,
      coveredOrders: coveredOrders ?? 0,
      coveredRevenue: coveredRevenue ?? null,
      coveredReceived: coveredReceived ?? null,
      coveredCost: coveredCost ?? null,
      currentCostOrders: currentCostOrders ?? 0,
    };

    mapa.set(chaveDoAnuncio(l.marketplace, l.conta_id, l.anuncio), { ...totais, avaliacao: evaluateSkuMargin(totais) });
  }

  return mapa;
}

export interface PrecoDoAnuncio {
  /** O que o cliente paga hoje. `null` = anúncio ainda não sincronizado. */
  readonly efetivo: number | null;
  /** O preço cadastrado, sem a campanha. */
  readonly base: number | null;
  /** Há campanha ativa que baixa o preço. */
  readonly emPromocao: boolean;
  /** Desconto da campanha sobre o base, como fração (0,12 = 12%). */
  readonly desconto: number | null;
}

export function precoDoAnuncio(price: number | null, promotional: number | null): PrecoDoAnuncio {
  /*
    Promoção só quando ela BAIXA o preço. Um promocional igual ou maior que o
    cadastrado é campanha encerrada ou dado velho, e mostrar "de R$ 41,90 por
    R$ 41,90" seria uma promoção que não existe.
  */
  if (price !== null && promotional !== null && promotional > 0 && promotional < price) {
    return {
      efetivo: promotional,
      base: price,
      emPromocao: true,
      desconto: Math.round(((price - promotional) / price) * 10_000) / 10_000,
    };
  }

  return { efetivo: price, base: price, emPromocao: false, desconto: null };
}

/** A margem da conta (ML ou loja da Shopee) para este SKU, ou `null` sem venda no período. */
export function margemDaConta(leitura: LeituraMargens, skuId: string, contaId: string): MargemConta | null {
  return leitura.porSku.get(skuId)?.porConta.find((conta) => conta.contaId === contaId) ?? null;
}

/** A margem consolidada do SKU em todos os canais que quem lê alcança. */
export function margemGeral(leitura: LeituraMargens, skuId: string): MargemRecorte | null {
  return leitura.porSku.get(skuId)?.total ?? null;
}

/**
 * O tom da margem contra o piso da organização (`central_thresholds`, D-410):
 * negativa é prejuízo; abaixo do piso, atenção. Sem margem, neutro.
 */
export function tomDaMargem(margem: number | null, piso: number): Tom {
  if (margem === null) return "neutro";
  if (margem < 0) return "perigo";
  if (margem < piso) return "atencao";

  return "ok";
}

/**
 * A frase do `title` — de onde veio o número, quanto dele é coberto e o que
 * ele não é. Quem passa o mouse precisa saber que é da conta e do período.
 */
export function explicarMargem(recorte: MargemRecorte | null, dias: number, onde: string): string {
  if (recorte === null) {
    return `${onde}: nenhuma venda nos últimos ${String(dias)} dias — sem margem para mostrar.`;
  }

  if (recorte.avaliacao.margin === null) {
    return `${onde}: ${String(recorte.orders)} pedido(s) nos últimos ${String(dias)} dias, nenhum com frete, comissão e custo conhecidos — sem margem para mostrar.`;
  }

  const partes = [
    `${onde}, últimos ${String(dias)} dias: (valor recebido após comissão e frete − custo do produto) ÷ valor de venda`,
    `${String(recorte.coveredOrders)} de ${String(recorte.orders)} pedidos com dados completos`,
  ];

  if (recorte.currentCostOrders > 0) partes.push("inclui pedidos calculados com o custo atual do cadastro");

  partes.push("não inclui imposto nem Ads");

  return `${partes.join(" · ")}.`;
}
