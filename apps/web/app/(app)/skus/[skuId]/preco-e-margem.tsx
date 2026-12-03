import type { ReactNode } from "react";

import { TOM } from "../../../../components/tone";
import { formatCount, formatCurrency, formatPercent } from "../../../../lib/format";
import type { LeituraMargens } from "../../../../lib/purchase-analysis";
import {
  explicarMargem,
  margemDaConta,
  margemGeral,
  precoDoAnuncio,
  tomDaMargem,
} from "../../../../lib/sku-preco-margem";

/** A margem do SKU, ou a falha da leitura — a tela diz qual dos dois. */
export type LeituraDaMargem = { readonly leitura: LeituraMargens } | { readonly erro: string };

/**
 * O preço do anúncio com a campanha: o que o cliente paga em destaque e o
 * cadastrado riscado embaixo, com o desconto. Sem campanha, o preço e a frase
 * "sem promoção" — para quem procura o desconto saber que não há, e não que
 * a tela esqueceu.
 */
export function PrecoComPromocao({
  price,
  promotional,
}: {
  price: number | null;
  promotional: number | null;
}): ReactNode {
  const preco = precoDoAnuncio(price, promotional);

  if (preco.efetivo === null) return <b className="sb-skud-value">—</b>;

  if (!preco.emPromocao) {
    return (
      <>
        <b className="sb-skud-value" title="preço cadastrado no anúncio, sem campanha ativa">
          {formatCurrency(preco.efetivo)}
        </b>
        <small className="sb-skud-preco-nota">sem promoção</small>
      </>
    );
  }

  return (
    <>
      <b className="sb-skud-value" title="preço com a campanha ativa do Mercado Livre — o que o cliente paga hoje">
        {formatCurrency(preco.efetivo)}
      </b>
      <small className="sb-skud-preco-nota" title="preço base cadastrado no anúncio, antes da campanha">
        <s>{formatCurrency(preco.base)}</s> · −{formatPercent(preco.desconto)}
      </small>
    </>
  );
}

/**
 * A margem da CONTA do anúncio nos últimos dias. Chega depois do resto do
 * painel (o `<Suspense>` de quem chama): é uma leitura de pedidos, e a lista
 * de anúncios não precisa esperar por ela.
 */
export async function MargemDaConta({
  margens,
  skuId,
  contaId,
  conta,
  dias,
  tipo = "conta",
}: {
  margens: Promise<LeituraDaMargem>;
  skuId: string;
  contaId: string;
  conta: string;
  dias: number;
  /** "loja" na Shopee: a margem é da loja, e a dica diz isso. */
  tipo?: "conta" | "loja";
}): Promise<ReactNode> {
  const lida = await margens;

  if ("erro" in lida) {
    return (
      <span className="sb-skud-margem sb-skud-soft" title={`não foi possível carregar a margem: ${lida.erro}`}>
        margem —
      </span>
    );
  }

  const recorte = margemDaConta(lida.leitura, skuId, contaId);
  const valor = recorte?.avaliacao.margin ?? null;

  return (
    <span className="sb-skud-margem" title={explicarMargem(recorte, dias, `Margem da ${tipo} ${conta}`)}>
      <span className="sb-skud-margem-rotulo">margem {String(dias)}d</span>
      {valor === null ? (
        <b className="sb-skud-soft">—</b>
      ) : (
        <b className="sb-status sb-skud-margem-valor" style={TOM[tomDaMargem(valor, lida.leitura.margemMinima)]}>
          {formatPercent(valor)}
        </b>
      )}
    </span>
  );
}

/**
 * A margem geral do SKU: a mesma razão sobre a SOMA de todas as contas e lojas
 * (nunca a média das porcentagens), com quantos pedidos a sustentam.
 */
export async function MargemGeral({
  margens,
  skuId,
  dias,
}: {
  margens: Promise<LeituraDaMargem>;
  skuId: string;
  dias: number;
}): Promise<ReactNode> {
  const lida = await margens;

  if ("erro" in lida) {
    return (
      <span className="sb-skud-soft" title={lida.erro}>
        Não foi possível carregar a margem.
      </span>
    );
  }

  const total = margemGeral(lida.leitura, skuId);
  const valor = total?.avaliacao.margin ?? null;
  const contas = lida.leitura.porSku.get(skuId)?.porConta.length ?? 0;

  return (
    <span className="sb-skud-row-wrap" title={explicarMargem(total, dias, "Margem geral, todas as contas e lojas")}>
      {valor === null ? (
        <b className="sb-skud-soft">—</b>
      ) : (
        <b className="sb-status" style={TOM[tomDaMargem(valor, lida.leitura.margemMinima)]}>
          {formatPercent(valor)}
        </b>
      )}
      <span className="sb-skud-soft">
        {total === null
          ? `sem venda nos últimos ${String(dias)} dias`
          : `${formatCount(total.coveredOrders)} de ${formatCount(total.orders)} pedidos com dados completos · ${formatCount(contas)} ${contas === 1 ? "conta" : "contas e lojas"} · piso ${formatPercent(lida.leitura.margemMinima)}`}
      </span>
    </span>
  );
}
