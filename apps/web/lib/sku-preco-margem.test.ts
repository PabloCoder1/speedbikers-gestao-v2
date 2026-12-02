import { describe, expect, it } from "vitest";

import type { LeituraMargens, MargemConta } from "./purchase-analysis";
import {
  chaveDoAnuncio,
  explicarMargem,
  lerMargensPorAnuncio,
  margemDaConta,
  margemGeral,
  precoDoAnuncio,
  tomDaMargem,
} from "./sku-preco-margem";

describe("precoDoAnuncio", () => {
  it("com campanha que baixa o preço, o efetivo é o promocional e o base é o cadastrado", () => {
    expect(precoDoAnuncio(41.9, 36.9)).toEqual({ efetivo: 36.9, base: 41.9, emPromocao: true, desconto: 0.1193 });
  });

  it("sem campanha, o efetivo é o cadastrado", () => {
    expect(precoDoAnuncio(41.9, null)).toEqual({ efetivo: 41.9, base: 41.9, emPromocao: false, desconto: null });
  });

  it("promocional igual ou maior que o cadastrado não é promoção", () => {
    expect(precoDoAnuncio(41.9, 41.9).emPromocao).toBe(false);
    expect(precoDoAnuncio(41.9, 45).emPromocao).toBe(false);
    expect(precoDoAnuncio(41.9, 0).emPromocao).toBe(false);
  });

  it("anúncio não sincronizado fica sem preço, nunca zero", () => {
    expect(precoDoAnuncio(null, null).efetivo).toBeNull();
    expect(precoDoAnuncio(null, 30).emPromocao).toBe(false);
  });
});

const avaliacao = (margin: number | null) => ({ margin, coverage: 1, quality: "CONFIAVEL" as const, result: null });

const conta = (contaId: string, margin: number | null, orders = 10): MargemConta => ({
  marketplace: "MERCADO_LIVRE",
  contaId,
  conta: contaId.toUpperCase(),
  units: orders,
  orders,
  revenue: 400,
  coveredOrders: margin === null ? 0 : orders - 1,
  coveredRevenue: margin === null ? null : 360,
  coveredReceived: margin === null ? null : 300,
  coveredCost: margin === null ? null : 150,
  currentCostOrders: 0,
  avaliacao: avaliacao(margin),
});

const leitura: LeituraMargens = {
  de: "2026-11-02",
  ate: "2026-12-01",
  margemMinima: 0.1,
  contasMl: 2,
  lojasShopeeLidas: 0,
  lojasTiktok: 0,
  porSku: new Map([
    [
      "sku-1",
      {
        skuId: "sku-1",
        total: { ...conta("total", 0.25, 20), avaliacao: avaliacao(0.25) },
        porMarketplace: [],
        porConta: [conta("gmr", 0.3), conta("sbmotos", null)],
      },
    ],
  ]),
};

describe("margem por conta e geral", () => {
  it("acha a conta do anúncio e o consolidado", () => {
    expect(margemDaConta(leitura, "sku-1", "gmr")?.avaliacao.margin).toBe(0.3);
    expect(margemGeral(leitura, "sku-1")?.avaliacao.margin).toBe(0.25);
  });

  it("conta sem venda e SKU fora da leitura dão nulo, não zero", () => {
    expect(margemDaConta(leitura, "sku-1", "outra")).toBeNull();
    expect(margemDaConta(leitura, "sku-2", "gmr")).toBeNull();
    expect(margemGeral(leitura, "sku-2")).toBeNull();
  });
});

describe("tomDaMargem", () => {
  it("prejuízo é perigo, abaixo do piso é atenção, sem margem é neutro", () => {
    expect(tomDaMargem(-0.02, 0.1)).toBe("perigo");
    expect(tomDaMargem(0.05, 0.1)).toBe("atencao");
    expect(tomDaMargem(0.1, 0.1)).toBe("ok");
    expect(tomDaMargem(null, 0.1)).toBe("neutro");
  });
});

describe("explicarMargem", () => {
  it("diz de onde veio, a cobertura e o que não entra", () => {
    const texto = explicarMargem(margemDaConta(leitura, "sku-1", "gmr"), 30, "Margem da conta GMR");

    expect(texto).toContain("últimos 30 dias");
    expect(texto).toContain("9 de 10 pedidos");
    expect(texto).toContain("não inclui imposto nem Ads");
  });

  it("sem venda e sem pedido coberto dizem que não há margem", () => {
    expect(explicarMargem(null, 30, "Conta X")).toContain("nenhuma venda");
    expect(explicarMargem(margemDaConta(leitura, "sku-1", "sbmotos"), 30, "Conta Y")).toContain("nenhum com frete");
  });
});

describe("lerMargensPorAnuncio", () => {
  const linha = (anuncio: string | null, extra: Record<string, unknown> = {}) => ({
    marketplace: "MERCADO_LIVRE",
    conta_id: "gmr",
    anuncio,
    unidades: 2,
    pedidos: 2,
    receita: "200.00",
    pedidos_cobertos: 2,
    receita_coberta: "200.00",
    recebido_coberto: "150.00",
    custo_coberto: "100.00",
    pedidos_custo_atual: 0,
    ...extra,
  });

  it("calcula a margem do anúncio pela fórmula do domínio, com numeric em texto", () => {
    const mapa = lerMargensPorAnuncio([linha("MLB1")]);

    expect(mapa?.get(chaveDoAnuncio("MERCADO_LIVRE", "gmr", "MLB1"))?.avaliacao.margin).toBe(0.25);
  });

  it("anúncio sem pedido coberto tem margem nula, nunca zero", () => {
    const mapa = lerMargensPorAnuncio([linha("MLB2", { pedidos_cobertos: 0, receita_coberta: null, recebido_coberto: null, custo_coberto: null })]);

    expect(mapa?.get(chaveDoAnuncio("MERCADO_LIVRE", "gmr", "MLB2"))?.avaliacao.margin).toBeNull();
  });

  it("linha sem anúncio (pedido em vários anúncios) fica fora", () => {
    expect(lerMargensPorAnuncio([linha(null)])?.size).toBe(0);
  });

  it("fora do contrato devolve nulo, para a tela cair na margem da conta", () => {
    expect(lerMargensPorAnuncio(null)).toBeNull();
    expect(lerMargensPorAnuncio([{ anuncio: "MLB1" }])).toBeNull();
    expect(lerMargensPorAnuncio([linha("MLB1", { receita: "abc" })])).toBeNull();
  });
});
