/**
 * src/lib/nfe-emit.ts - Dispatcher de emissão NF-e (polling Odoo) - JKR Estruturas Metálicas
 * =====================================================================
 * Processa faturas pendentes no Odoo (campo x_jkr_nfe_status =
 * 'pendente' ou 'processando'), gera o XML NF-e, assina com certificado A1,
 * envia para a SEFAZ, gera o DANFE PDF e atualiza o chatter do Odoo.
 *
 * Campos customizados no Odoo (account.move):
 *   x_jkr_nfe_status         (vazio, pendente, processando, autorizada, cancelada, erro)
 *   x_jkr_nfe_chave          (Char - chave 44 dígitos)
 *   x_jkr_nfe_protocolo      (Char - número do protocolo)
 *   x_jkr_nfe_xml            (Text - XML nfeProc)
 *   x_jkr_nfe_erro           (Text - mensagem de erro)
 *   x_jkr_nfe_dh_emissao    (Datetime)
 *   x_jkr_nfe_tipo_operacao  (Selection: venda_consumidor, venda_revenda, entrega_futura)
 *   x_jkr_nfe_estoque_origem (Many2one stock.location - opcional na v1 JKR)
 *   x_jkr_nfe_cfop           (Char - CFOP específico da operação)
 *
 * Campos customizados (res.company):
 *   x_jkr_nfe_serie          (Char - default "1")
 *   x_jkr_nfe_numero         (Integer - último número emitido)
 *   x_jkr_nfe_inscricao_estadual (Char - IE do emitente)
 *
 * Campos customizados (product.product):
 *   x_jkr_ncm                (Char - NCM específico)
 *   x_jkr_cfop               (Char - CFOP default)
 *   x_jkr_descricao_nfe      (Text - descrição para a NF-e)
 *   x_jkr_unidade_medida     (Char - unidade UNI/UND/etc)
 *   x_jkr_produto_importado  (Boolean - default True)
 *
 * Campos customizados (stock.location):
 *   x_jkr_estoque_codigo     (Char - código interno do estoque)
 *   x_jkr_emite_nf           (Boolean - se False, bloqueia emissão deste estoque)
 */

import { config, odooConfigured, isHomolog } from './config';
import {
  authenticate,
  executeKw,
  search,
  read,
  write,
  filtrarCamposExistentes,
  descobrirCampoCnpj,
  extrairCnpj,
  uploadAnexo,
  invalidateUid,
} from './odoo-rpc';
import { gerarXmlNFe, type NFeData, type ProdutoData } from './nfe-xml';
import { autorizarNFe } from './sefaz-client';
import { gerarPdfDanfe } from './danfe-pdf';
import { carregarCertificado } from './firebase-cert';

// ============================================================
// Tipagem interna
// ============================================================

interface PollingResult {
  processed: number;
  sucesso: number;
  erro: number;
  detalhes: Array<{
    move_id: number;
    move_name?: string;
    sucesso: boolean;
    chave?: string;
    protocolo?: string;
    cStat?: string;
    xMotivo?: string;
    erro?: string;
  }>;
}

interface CompanyData {
  id: number;
  name: string;
  street?: string;
  street2?: string;
  city?: string;
  city_id?: [number, string];
  state_id?: [number, string];
  state?: string;
  zip?: string;
  phone?: string;
  email?: string;
  district?: string;
  country_id?: [number, string];
  vat?: string;
  company_registry?: string;
  cnpj_cpf?: string;
  [key: string]: unknown;
  _cnpj?: string;
  _cidade?: string;
  _uf?: string;
}

interface PartnerData {
  id: number;
  name: string;
  street?: string;
  street2?: string;
  city?: string;
  city_id?: [number, string];
  state_id?: [number, string];
  state?: string;
  zip?: string;
  phone?: string;
  email?: string;
  district?: string;
  country_id?: [number, string];
  vat?: string;
  cnpj_cpf?: string;
  legal_name?: string;
  l10n_br_ie_code?: string;
  l10n_br_im_code?: string;
  l10n_br_isuf_code?: string;
  [key: string]: unknown;
  _cnpj?: string;
  _cpf?: string;
  _cidade?: string;
  _uf?: string;
  _ie?: string;
}

interface MoveData {
  id: number;
  name: string;
  partner_id: [number, string];
  company_id: [number, string];
  invoice_date?: string;
  amount_total: number;
  amount_untaxed: number;
  amount_tax: number;
  narration?: string;
  payment_reference?: string;
  invoice_line_ids: number[];
  [key: string]: unknown;
}

interface LineData {
  id: number;
  name?: string;
  quantity: number;
  price_unit: number;
  price_subtotal: number;
  product_id?: [number, string];
  tax_ids: number[];
  display_type?: string | boolean;
  // Número de série do produto vendido (JKR rastreia por serial único)
  x_jkr_numero_serie?: string;
  [key: string]: unknown;
}

interface ProductData {
  id: number;
  name: string;
  default_code?: string;
  barcode?: string;
  weight?: number;
  [key: string]: unknown;
}

// ============================================================
// Processamento de emissões pendentes (polling)
// ============================================================

export async function processPendingEmissions(): Promise<PollingResult> {
  const result: PollingResult = { processed: 0, sucesso: 0, erro: 0, detalhes: [] };

  if (!odooConfigured()) {
    console.warn('[NFE-EMIT] Odoo não configurado. Pulando polling.');
    return { ...result, processed: 0 } as any;
  }

  let uid: number;
  try {
    uid = await authenticate();
  } catch (e) {
    console.error('[NFE-EMIT] Falha na autenticação Odoo:', (e as Error).message);
    return { ...result, processed: 0 } as any;
  }

  // Busca faturas pendentes (apenas out_invoice posted com x_jkr_nfe_status pendente/processando)
  let moveIds: number[];
  try {
    moveIds = await search('account.move', [
      ['move_type', '=', 'out_invoice'],
      ['state', '=', 'posted'],
      ['x_jkr_nfe_status', 'in', ['pendente', 'processando']],
    ]);
  } catch (e) {
    console.error('[NFE-EMIT] Erro ao buscar pendentes:', (e as Error).message);
    return { ...result, processed: 0 } as any;
  }

  if (!moveIds.length) {
    return result;
  }

  console.log(`[NFE-EMIT] ${moveIds.length} fatura(s) pendente(s).`);

  for (const moveId of moveIds) {
    try {
      const r = await emitirNfeOdoo(moveId);
      result.detalhes.push({
        move_id: moveId,
        sucesso: r.sucesso,
        chave: r.chave,
        protocolo: r.protocolo,
        cStat: r.cStat,
        xMotivo: r.xMotivo,
        erro: r.erro,
      });
      if (r.sucesso) result.sucesso++;
      else result.erro++;
      result.processed++;
    } catch (e) {
      console.error(`[NFE-EMIT] Erro move_id=${moveId}:`, (e as Error).message);
      await safeUpdateError(moveId, (e as Error).message);
      result.detalhes.push({
        move_id: moveId,
        sucesso: false,
        erro: (e as Error).message,
      });
      result.erro++;
      result.processed++;
    }
  }

  return result;
}

// ============================================================
// Emissão de uma fatura
// ============================================================

interface EmissionResult {
  sucesso: boolean;
  chave?: string;
  protocolo?: string;
  cStat?: string;
  xMotivo?: string;
  erro?: string;
}

export async function emitirNfeOdoo(moveId: number): Promise<EmissionResult> {
  // 1. Marca como processando
  await write('account.move', [moveId], {
    x_jkr_nfe_status: 'processando',
  });

  // 2. Carrega certificado A1
  const cert = await carregarCertificado();
  if (!cert || (!cert.pfx && !cert.privateKeyPem)) {
    throw new Error(
      'Certificado A1 não encontrado no Firebase. Faça upload via POST /api/v1/nfe/certificado'
    );
  }

  // 3. Descobre campos dinâmicos
  const campoCnpjCompany = await descobrirCampoCnpj('res.company');
  const campoCnpjPartner = await descobrirCampoCnpj('res.partner');
  console.log(`[NFE-EMIT] CNPJ: company=${campoCnpjCompany} partner=${campoCnpjPartner}`);

  // 4. Leitura da fatura (com campos customizados JKR)
  let move: MoveData;
  try {
    const moves = await read<MoveData>('account.move', [moveId], [
      'name', 'partner_id', 'company_id', 'invoice_date', 'amount_total', 'amount_untaxed',
      'amount_tax', 'narration', 'payment_reference', 'invoice_line_ids',
      'x_jkr_nfe_tipo_operacao',
      'x_jkr_nfe_estoque_origem',
      'x_jkr_nfe_cfop',
    ]);
    move = moves[0];
  } catch (e) {
    if ((e as Error).message.includes('x_jkr')) {
      throw new Error(
        'Campos customizados x_jkr_* ainda não existem no Odoo. ' +
        'Rode o script odoo-scripts/setup-campos-nfe-jkr.py ou crie os campos via Studio ' +
        '(lista completa na aba "Campos Odoo" do painel). Erro original: ' + (e as Error).message
      );
    }
    throw e;
  }

  // 5. Estoque origem (JKR v1: opcional)
  // Se informado, valida a flag x_jkr_emite_nf do stock.location (se o campo existir).
  // Se não informado e JKR_ESTOQUE_OBRIGATORIO=1, bloqueia a emissão.
  const estoqueRaw = move.x_jkr_nfe_estoque_origem as any;
  const estoqueId = Array.isArray(estoqueRaw) ? estoqueRaw[0] as number : (estoqueRaw as number | undefined);
  let estoque: { name: string; codigo?: string } | null = null;
  if (estoqueId) {
    const camposEstoque = await filtrarCamposExistentes('stock.location', ['name', 'x_jkr_emite_nf', 'x_jkr_estoque_codigo']);
    const estoqueData = (await read<Record<string, any>>(
      'stock.location', [estoqueId], camposEstoque.length ? camposEstoque : ['name']
    ))[0];
    if (estoqueData && estoqueData.x_jkr_emite_nf === false) {
      throw new Error(`Estoque ${estoqueData.name} (código ${estoqueData.x_jkr_estoque_codigo || '-'}) está marcado com x_jkr_emite_nf = False e não pode emitir NF-e.`);
    }
    estoque = { name: estoqueData?.name || String(estoqueId), codigo: estoqueData?.x_jkr_estoque_codigo };
    console.log(`[NFE-EMIT] Estoque origem: ${estoque.name}${estoque.codigo ? ` (código ${estoque.codigo})` : ''}`);
  } else if (config.jkr.estoqueObrigatorio) {
    throw new Error('Estoque de origem NF-e não preenchido (campo x_jkr_nfe_estoque_origem). Preencha o campo na fatura ou defina JKR_ESTOQUE_OBRIGATORIO=0.');
  } else {
    console.warn('[NFE-EMIT] Estoque origem não informado (opcional na v1 JKR) - prosseguindo sem validação.');
  }

  // 6. Leitura da empresa (campos JKR)
  const camposCompanyDesejados = [
    'name', 'street', 'street2', 'city', 'city_id', 'state_id', 'state',
    'zip', 'phone', 'email', 'district', 'country_id', 'l10n_br_city_id',
    'company_registry', 'vat', 'website',
    'x_jkr_nfe_serie', 'x_jkr_nfe_numero',
    'x_jkr_nfe_inscricao_estadual',
  ];
  const camposCompany = await filtrarCamposExistentes('res.company', camposCompanyDesejados);
  const companies = await read<CompanyData>('res.company', [move.company_id[0]], camposCompany);
  const company = companies[0];

  company._cnpj = extrairCnpj(company, campoCnpjCompany, config.jkr.cnpjEmitente);
  if (company.city_id) {
    company._cidade = company.city_id[1] || '';
  } else if (company.city) {
    company._cidade = company.city;
  }
  if (company.state_id) {
    const stateIdComp = Array.isArray(company.state_id) ? company.state_id[0] : company.state_id;
    try {
      const stateComp = await read('res.country.state', [stateIdComp], ['code', 'name']);
      company._uf = stateComp[0]?.code || 'PR';
    } catch (e) { company._uf = 'PR'; }
  } else if (company.state) {
    company._uf = company.state;
  }

  console.log(
    `[NFE-EMIT] Empresa: ${company.name} CNPJ=${company._cnpj} Cidade=${company._cidade}/${company._uf}`
  );

  // 7. Leitura do parceiro (destinatário)
  const camposPartnerDesejados = [
    'name', 'street', 'street2', 'city', 'city_id', 'state_id', 'state',
    'zip', 'phone', 'email', 'district', 'country_id', 'country_code',
    'legal_name', 'company_name', 'vat', 'cnpj_cpf', 'l10n_br_city_id',
    'l10n_br_ie_code', 'l10n_br_im_code', 'l10n_br_isuf_code',
    'x_jkr_cnpj',
  ];
  const camposPartner = await filtrarCamposExistentes('res.partner', camposPartnerDesejados);
  const partners = await read<PartnerData>('res.partner', [move.partner_id[0]], camposPartner);
  const partner = partners[0];

  // Distinção CNPJ vs CPF (consumidor final = CPF)
  const cnpjPartner = extrairCnpj(partner, campoCnpjPartner, '');
  if (cnpjPartner.length === 11) {
    partner._cpf = cnpjPartner;
    partner._cnpj = '';
    partner._ie = '';
  } else {
    partner._cnpj = cnpjPartner;
    partner._cpf = '';
    // IMPORTANTE: se l10n_br_ie_code estiver em branco, NÃO usar VAT como fallback.
    // VAT é CNPJ (14 dígitos), não IE - isso causaria rejeição 210 da SEFAZ.
    // IE deve ser vazio quando o parceiro PJ não tem IE cadastrada.
    partner._ie = (partner.l10n_br_ie_code as string) || '';
  }
  if (partner.city_id) {
    partner._cidade = partner.city_id[1] || '';
  } else if (partner.city) {
    partner._cidade = partner.city;
  }
  if (partner.state_id) {
    const stateIdPart = Array.isArray(partner.state_id) ? partner.state_id[0] : partner.state_id;
    try {
      const statePart = await read('res.country.state', [stateIdPart], ['code', 'name']);
      partner._uf = statePart[0]?.code || '';
    } catch (e) { partner._uf = ''; }
  } else if (partner.state) {
    partner._uf = partner.state;
  }

  console.log(
    `[NFE-EMIT] Destinatário: ${partner.name} CNPJ=${partner._cnpj} CPF=${partner._cpf} IE=${partner._ie} Cidade=${partner._cidade}/${partner._uf}`
  );

  // 8. Leitura das linhas
  const camposLinhaDesejados = [
    'name', 'quantity', 'price_unit', 'price_subtotal', 'product_id', 'tax_ids', 'display_type',
    'x_jkr_numero_serie',
    'x_jkr_cfop',
    'x_jkr_ncm',
    'x_jkr_descricao_nfe',
    'x_jkr_unidade_medida',
  ];
  const camposLinha = await filtrarCamposExistentes('account.move.line', camposLinhaDesejados);
  const allLines = await read<LineData & Record<string, unknown>>('account.move.line', move.invoice_line_ids, camposLinha);

  const serviceLines = allLines.filter((l) => (!l.display_type || l.display_type === 'product') && l.price_subtotal > 0);

  // 9. Leitura dos produtos (com campos JKR)
  const productIds = serviceLines
    .filter((l) => l.product_id)
    .map((l) => l.product_id![0])
    .filter(Boolean);
  const camposProdutoDesejados = [
    'name', 'default_code', 'barcode', 'weight',
    // Campos customizados JKR
    'x_jkr_ncm', 'x_jkr_cfop', 'x_jkr_descricao_nfe',
    'x_jkr_unidade_medida', 'x_jkr_produto_importado', 'x_jkr_origem',
  ];
  const camposProduto = await filtrarCamposExistentes('product.product', camposProdutoDesejados);
  const products = productIds.length
    ? await read<ProductData>('product.product', productIds, camposProduto)
    : [];
  const productMap: Record<number, ProductData> = {};
  products.forEach((p) => { productMap[p.id] = p; });

  // 10. Incrementa numeração na empresa (próxima NF-e)
  // JKR: primeira NF-e começa do número 1 (x_jkr_nfe_numero vazio/0 = próximo é 1).
  // Para continuar de uma numeração pré-existente, preencha x_jkr_nfe_numero
  // no cadastro da empresa no Odoo com o último número já usado.
  const ultimoNumero = (company.x_jkr_nfe_numero as number) || 0;
  const proximoNumero = ultimoNumero + 1;
  await write('res.company', [company.id], {
    x_jkr_nfe_numero: proximoNumero,
  });

  // 11. Define tipo de operação JKR
  const tipoOperacaoRaw = (move.x_jkr_nfe_tipo_operacao as string) || 'venda_revenda';
  const tipoOperacao = ['venda_consumidor', 'venda_revenda', 'entrega_futura', 'venda_interna']
    .includes(tipoOperacaoRaw) ? tipoOperacaoRaw as any : 'venda_revenda';

  // 12. Monta lista de produtos para a NF-e
  const produtos: ProdutoData[] = serviceLines.map((line, idx) => {
    const product = line.product_id ? productMap[line.product_id[0]] : null;

    // CFOP - prioridade: linha > move (override manual) > calculado (inteligente) > produto (fallback)
    // IMPORTANTE: cfopDefault deve vir ANTES do product.x_jkr_cfop porque o cálculo dinâmico
    // baseado em UF origem/destino + tipo operação é mais confiável que um CFOP hardcoded no
    // produto (que pode ser '6108' interestadual mas o destino é interno - erro cStat 732 da SEFAZ).
    const cfopDefault = pickCfopJkr(
      tipoOperacao,
      company._uf,
      partner._uf,
      !!partner._ie
    );
    const cfop = isHomolog ? '5102' : (
      (line.x_jkr_cfop as string) ||
      (move.x_jkr_nfe_cfop as string) ||
      cfopDefault ||
      (product?.x_jkr_cfop as string)
    );

    // NCM - linha > produto > config default
    const ncm = (line.x_jkr_ncm as string) ||
                (product?.x_jkr_ncm as string) ||
                config.jkr.ncmPadrao;

    // Descrição para a NF-e
    const xProd = (product?.x_jkr_descricao_nfe as string) ||
                  (line.x_jkr_descricao_nfe as string) ||
                  product?.name ||
                  line.name ||
                  'Produto sem descrição';

    // Unidade de medida
    const uCom = (line.x_jkr_unidade_medida as string) ||
                 (product?.x_jkr_unidade_medida as string) ||
                 config.jkr.unidadePadrao;

    // Número de série do produto (JKR rastreia por serial único)
    const numeroSerie = (line.x_jkr_numero_serie as string) || undefined;

    // CST ICMS - depende do tipo de operação e regime
    // Venda normal: CST 00 (Lucro Presumido) ou CSOSN 100 (Simples LC 118)
    // Entrega futura: CST 141 (Isento)
    // Venda não contribuinte fora do estado: CST 00 com DIFAL
    let icmsCst = '00';
    if (tipoOperacao === 'entrega_futura') {
      icmsCst = '141'; // Isento
    } else if (config.jkr.regimeTributario === 'simples_nacional') {
      icmsCst = '102'; // CSOSN 102 (não tributada pelo Simples)
      // Simples Nacional: CSOSN 100 (LC 118 - cobrança do ICMS na nota)
      icmsCst = '100';
    }

    // Alíquotas configuráveis (env vars JKR_IPI_ALIQOTA / JKR_ICMS_ALIQOTA).
    // JKR: confirmar alíquotas reais antes de emitir em produção!
    const vProdLine = line.price_subtotal || 0;
    const pIPI = config.jkr.ipiAliquota;
    const vIPI = +(vProdLine * pIPI / 100).toFixed(2);

    // Cálculo do ICMS (alíquota configurável)
    // Para entrega futura: 0 (CST 141)
    const pICMS = tipoOperacao === 'entrega_futura' ? 0 : config.jkr.icmsAliquota;
    const vICMS = tipoOperacao === 'entrega_futura' ? 0 : +(vProdLine * pICMS / 100).toFixed(2);
    const vBC = tipoOperacao === 'entrega_futura' ? 0 : vProdLine;

    // DIFAL - se venda interestadual para não contribuinte (CPF)
    const isDifal = tipoOperacao === 'venda_consumidor' &&
                    company._uf !== partner._uf &&
                    !partner._ie; // Não contribuinte (CPF sem IE)

    return {
      nItem: idx + 1,
      cProd: product?.default_code || String(idx + 1).padStart(3, '0'),
      cEan: product?.barcode || 'SEM GTIN',
      xProd,
      ncm,
      cfop,
      uCom,
      qCom: line.quantity,
      vUnCom: line.price_unit,
      vProd: line.price_subtotal,
      numeroSerie,
      // Impostos
      icmsCst,
      icmsVBC: vBC,
      icmsPICMS: pICMS,
      icmsVICMS: vICMS,
      ipiCst: tipoOperacao === 'entrega_futura' ? '51' : '50', // 50=tributado, 51=isento
      ipiVBC: tipoOperacao === 'entrega_futura' ? 0 : vProdLine,
      ipiPIPI: tipoOperacao === 'entrega_futura' ? 0 : pIPI,
      ipiVIPI: tipoOperacao === 'entrega_futura' ? 0 : vIPI,
      // DIFAL aplicado
      ...(isDifal ? {
        icmsVBCUFDest: vProdLine + vIPI, // BC DIFAL = valor produtos + IPI
        icmsPICMSUFDest: 17, // 17% UF destino (exemplo RS)
        icmsPICMSInter: 4, // 4% interestadual
        icmsPICMSInterPart: 100, // 100% para UF remetente no ano 1
        icmsVICMSUFDest: +((vProdLine + vIPI) * (17 - 4) * 0.40).toFixed(2), // 40% para UF dest
        icmsVICMSUFRemet: +((vProdLine + vIPI) * (17 - 4) * 0.60).toFixed(2), // 60% para UF origem
      } : {}),
      // Origem: produto (x_jkr_origem) > padrão configurável (JKR_ORIGEM_PADRAO, default 0 = nacional)
      orig: (product?.x_jkr_origem as string) || config.jkr.origemPadrao,
    } as any;
  });

  // 13. Monta dados do NFe
  const serie = (company.x_jkr_nfe_serie as string) || config.nfe.seriePadrao;
  const now = new Date();
  const spDate = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  const dhEmi = spDate.toISOString().substring(0, 19) + '-03:00';
  const totalNF = move.amount_total;

  // Extrai IE do emitente
  const ieEmitente = (company.x_jkr_nfe_inscricao_estadual as string) ||
                     (company.company_registry as string) ||
                     config.jkr.ieEmitente;

  // Extrai IM do emitente
  const imEmitente = config.jkr.imEmitente;

  const nfeData: NFeData = {
    emit: {
      cnpj: company._cnpj,
      xNome: company.name,
      xLgr: company.street,
      nro: company.street2,
      xBairro: (company.district as string),
      cMun: getMunicipioCode(company._cidade || '', company._uf || ''),
      xMun: company._cidade,
      uf: company._uf,
      cep: company.zip,
      cPais: '1058',
      xPais: 'Brasil',
      fone: company.phone,
      ie: ieEmitente,
      im: imEmitente,
    },
    dest: {
      cnpj: partner._cnpj,
      cpf: partner._cpf,
      xNome: isHomolog ? 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL' : (partner.legal_name || partner.name),
      xLgr: partner.street,
      nro: partner.street2,
      xBairro: (partner.district as string),
      cMun: getMunicipioCode(partner._cidade || '', partner._uf || ''),
      xMun: partner._cidade,
      uf: partner._uf,
      cep: partner.zip,
      cPais: '1058',
      xPais: 'Brasil',
      fone: partner.phone,
      email: partner.email,
      ie: isHomolog ? '' : partner._ie,
      indIEDest: isHomolog ? '9' : (partner._ie ? '1' : partner._cpf ? '9' : '2'),
    },
    produtos,
    serie,
    numero: proximoNumero,
    dhEmi,
    tipoOperacao,
    infCpl: (move.narration as string) || '',
  };

  console.log('=============================================================');
  console.log(`[NFE-EMIT] INÍCIO - Fatura ${move.name} (move_id=${moveId})`);
  console.log(`[NFE-EMIT]   nNF: ${proximoNumero} (último=${ultimoNumero}) série=${serie}`);
  console.log(`[NFE-EMIT]   Empresa: ${company.name} CNPJ=${company._cnpj}`);
  console.log(`[NFE-EMIT]   Dest: ${partner.name} CNPJ/CPF=${partner._cnpj || partner._cpf}`);
  console.log(`[NFE-EMIT]   Estoque origem: ${estoque ? `${estoque.name}${estoque.codigo ? ` (${estoque.codigo})` : ''}` : '(não informado)'}`);
  console.log(`[NFE-EMIT]   Valor: R$ ${totalNF}`);
  console.log(`[NFE-EMIT]   Operação: ${tipoOperacao}`);
  console.log(`[NFE-EMIT]   Ambiente: ${config.nfe.tpAmb === '2' ? 'HOMOLOGAÇÃO' : 'PRODUÇÃO'}`);

  // 14. Gera XML NF-e
  console.log('[NFE-EMIT] Etapa 1/4: Gerando XML NF-e...');
  const xmlNFe = gerarXmlNFe(nfeData);
  console.log(`[NFE-EMIT] XML gerado: ${xmlNFe.length} bytes`);

  // 15. Assina e autoriza na SEFAZ
  console.log('[NFE-EMIT] Etapa 2/4: Assinando e autorizando na SEFAZ...');
  const resultado = await autorizarNFe(xmlNFe);
  console.log(
    `[NFE-EMIT] Etapa 3/4: Resultado SEFAZ: sucesso=${resultado.autorizada} | cStat=${resultado.cStat}`
  );

  if (resultado.autorizada && resultado.nfeProc) {
    // Atualiza Odoo com sucesso
    let dataEmissao = new Date().toISOString().replace('T', ' ').substring(0, 19);
    const updateData: Record<string, unknown> = {
      x_jkr_nfe_status: 'autorizada',
      x_jkr_nfe_chave: resultado.chave,
      x_jkr_nfe_protocolo: resultado.protocolo,
      x_jkr_nfe_dh_emissao: dataEmissao,
      x_jkr_nfe_erro: false,
    };
    if (resultado.nfeProc && resultado.nfeProc.length < 50000) {
      updateData.x_jkr_nfe_xml = resultado.nfeProc;
    }
    await write('account.move', [moveId], updateData);

    // Mensagem no chatter (texto plain, sem HTML)
    await executeKw('mail.message', 'create', [{
      model: 'account.move',
      res_id: moveId,
      body: 'NF-e AUTORIZADA na SEFAZ <br>\n' +
            'Chave: ' + resultado.chave + ' <br>\n' +
            'Protocolo: ' + resultado.protocolo + ' <br>\n' +
            'cStat: ' + resultado.cStat + ' - ' + resultado.xMotivo + ' <br>\n' +
            'Data: ' + new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
      message_type: 'comment',
    }]);

      // Anexa XML no chatter
    try {
      const xmlNome = `NFe-${resultado.chave}.xml`;
      await uploadAnexo(
        'account.move', moveId,
        xmlNome,
        resultado.nfeProc,
        'application/xml',
        'XML NF-e ' + proximoNumero
      );
    } catch (e) {
      console.error('[NFE-EMIT] Falha ao anexar XML:', (e as Error).message);
    }

    // Anexa DANFE PDF no chatter
    console.log('[NFE-EMIT] Etapa 4/4: Gerando DANFE PDF...');
    try {
      const danfeData = extrairDadosDanfe(resultado.nfeProc, nfeData, totalNF);
      const pdfBuf = await gerarPdfDanfe(danfeData);
      const pdfNome = `DANFE-${String(proximoNumero).padStart(6, '0')}.pdf`;
      await uploadAnexo(
        'account.move', moveId,
        pdfNome, pdfBuf, 'application/pdf',
        'DANFE ' + proximoNumero
      );
    } catch (e) {
      console.error('[NFE-EMIT] Falha ao gerar/anexar DANFE:', (e as Error).message);
      // Tenta postar no chatter mesmo com erro de DANFE
      try {
        await executeKw('mail.message', 'create', [{
          model: 'account.move',
          res_id: moveId,
          body: 'AVISO: NF-e AUTORIZADA mas houve falha ao gerar o DANFE. <br>\n' +
                'Erro: ' + (e as Error).message + ' <br>\n' +
                'XML NF-e foi anexado. O DANFE pode ser baixado posteriormente.',
          message_type: 'comment',
        }]);
      } catch {}
    }

    console.log(`[NFE-EMIT] NF-e ${proximoNumero} autorizada para ${move.name}`);
    return {
      sucesso: true,
      chave: resultado.chave,
      protocolo: resultado.protocolo,
      cStat: resultado.cStat,
      xMotivo: resultado.xMotivo,
    };
  } else {
    // Atualiza erro no Odoo
    const errMsg = `SEFAZ rejeitou: ${resultado.cStat || 's/cStat'} - ${resultado.xMotivo || 'sem motivo'}`;
    await safeUpdateError(moveId, errMsg);
    return {
      sucesso: false,
      chave: resultado.chave,
      cStat: resultado.cStat,
      xMotivo: resultado.xMotivo,
      erro: errMsg,
    };
  }
}

/** Atualiza fatura como erro e posta no chatter (texto plain). */
async function safeUpdateError(moveId: number, errMsg: string) {
  try {
    await write('account.move', [moveId], {
      x_jkr_nfe_status: config.nfe.statusOnError,
      x_jkr_nfe_erro: errMsg.substring(0, 1000),
    });
    await executeKw('mail.message', 'create', [{
      model: 'account.move',
      res_id: moveId,
      body: 'ERRO na Emissão de NF-e <br>\n' +
            'Data: ' + new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) + ' <br>\n' +
            'Detalhe: ' + errMsg.substring(0, 800),
      message_type: 'comment',
    }]);
  } catch (e) {
    console.error('[NFE-EMIT] Falha ao registrar erro:', (e as Error).message);
  }
}

/**
 * Pick CFOP JKR baseado em tipo de operação, UF origem/destino e ind IE.
 * Regras (conforme NFs exemplo):
 *   - venda_consumidor (não contribuinte, CPF): 5102 (interna) ou 6108 (interestadual)
 *   - venda_revenda (contribuinte, CNPJ com IE): 5102 (interna) ou 6102 (interestadual)
 *   - entrega_futura: 5922 (interna) ou 6922 (interestadual)
 */
function pickCfopJkr(
  tipoOperacao: string,
  ufOrigem?: string,
  ufDestino?: string,
  isContribuinte?: boolean
): string {
  const cfopConfig = config.jkr.cfop;
  const isInterna = ufOrigem && ufDestino && ufOrigem === ufDestino;

  if (tipoOperacao === 'entrega_futura') {
    return isInterna ? cfopConfig.entregaFuturaInterna : cfopConfig.entregaFuturaFora;
  }
  if (tipoOperacao === 'venda_consumidor') {
    // Consumidor final (CPF, não contribuinte)
    return isInterna ? cfopConfig.vendaInternaConsumidor : cfopConfig.vendaForaConsumidor;
  }
  if (tipoOperacao === 'venda_revenda') {
    // Revenda (CNPJ com IE - contribuinte)
    return isInterna ? cfopConfig.vendaInternaRevenda : cfopConfig.vendaForaRevenda;
  }
  // Default: venda interna
  return cfopConfig.vendaInternaConsumidor;
}

/** Retorna o código IBGE (7 dígitos) do município. */
function getMunicipioCode(cidade: string, uf: string): string {
  // Map mínimo - em produção, usar tabela completa IBGE
  // Adicionado municípios das NFs JKR
  const map: Record<string, string> = {
    'Curitiba': '4106902',
    'São Paulo': '3550308',
    'Sao Paulo': '3550308',
    'Rio de Janeiro': '3304557',
    'Belo Horizonte': '3106200',
    'Porto Alegre': '4314902',
    'Florianopolis': '4205407',
    'Florianópolis': '4205407',
    // Cidades das NFs JKR
    'Torres': '4321503',  // RS (NF 5515)
    'Belém': '1501402',   // PA (NF 5573)
    'Belem': '1501402',
    'Colombo': '4105803', // PR (Topcon Express)
  };
  return map[cidade] || config.jkr.codMunEmitente;
}

/** Extrai dados completos para o DANFE a partir do XML nfeProc autorizado pela SEFAZ.
 *  Lê todos os campos do XML assinado + protocolo de autorização. */
export function extrairDadosDanfe(
  nfeProcXml: string,
  nfeData: NFeData,
  valorTotal: number
): import('./danfe-pdf').DanfeData {
  // Helper: pega primeira ocorrência da tag (sem recursão)
  function tag(name: string): string {
    const m = nfeProcXml.match(
      new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i')
    );
    return m ? m[1].trim() : '';
  }

  // Helper: pega TODAS as ocorrências (para itens e duplicatas)
  function tagAll(name: string, parentXml?: string): string[] {
    const xml = parentXml || nfeProcXml;
    const re = new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'gi');
    const out: string[] = [];
    let m;
    while ((m = re.exec(xml)) !== null) {
      out.push(m[1].trim());
    }
    return out;
  }

  // Helper: tag dentro de um trecho XML específico
  function tagIn(xml: string, name: string): string {
    const m = xml.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i'));
    return m ? m[1].trim() : '';
  }

  // === Identificação ===
  const chave = (nfeProcXml.match(/Id="(NFe\d{44})"/) || [])[1]?.slice(3) || '';
  const nNF = tag('nNF');
  const serie = tag('serie');
  const dhEmi = tag('dhEmi');
  const nProt = tag('nProt');
  const dhRecBto = tag('dhRecBto');
  const natOp = tag('natOp');
  const tpNF = tag('tpNF') || '1';
  const mod = tag('mod') || '55';
  const infCpl = tag('infCpl');

  // === Emitente ===
  const emitXml = nfeProcXml.match(/<emit>([\s\S]*?)<\/emit>/i)?.[1] || '';
  const emit = {
    nome: tagIn(emitXml, 'xNome') || tagIn(emitXml, 'xFant') || nfeData.emit.xNome || '',
    cnpj: tagIn(emitXml, 'CNPJ'),
    cpf: tagIn(emitXml, 'CPF'),
    ie: tagIn(emitXml, 'IE'),
    iest: tagIn(emitXml, 'IEST'),
    im: tagIn(emitXml, 'IM'),
    endereco: tagIn(emitXml, 'xLgr'),
    numero: tagIn(emitXml, 'nro'),
    complemento: tagIn(emitXml, 'xCpl'),
    bairro: tagIn(emitXml, 'xBairro'),
    cidade: tagIn(emitXml, 'xMun'),
    uf: tagIn(emitXml, 'UF'),
    cep: tagIn(emitXml, 'CEP'),
    fone: tagIn(emitXml, 'fone'),
    pais: tagIn(emitXml, 'xPais') || 'Brasil',
  };

  // === Destinatário ===
  const destXml = nfeProcXml.match(/<dest>([\s\S]*?)<\/dest>/i)?.[1] || '';
  const dest = destXml ? {
    nome: tagIn(destXml, 'xNome') || nfeData.dest?.xNome || '',
    cnpj: tagIn(destXml, 'CNPJ'),
    cpf: tagIn(destXml, 'CPF'),
    ie: tagIn(destXml, 'IE'),
    endereco: tagIn(destXml, 'xLgr'),
    numero: tagIn(destXml, 'nro'),
    complemento: tagIn(destXml, 'xCpl'),
    bairro: tagIn(destXml, 'xBairro'),
    cidade: tagIn(destXml, 'xMun'),
    uf: tagIn(destXml, 'UF'),
    cep: tagIn(destXml, 'CEP'),
    fone: tagIn(destXml, 'fone'),
    pais: tagIn(destXml, 'xPais') || 'Brasil',
  } : undefined;

  // === Transportadora ===
  const transpXml = nfeProcXml.match(/<transp>([\s\S]*?)<\/transp>/i)?.[1] || '';
  const transportadora = transpXml ? {
    nome: tagIn(transpXml, 'xNome'),
    fretePorConta: tagIn(transpXml, 'modFrete') || '0',
    cnpj: tagIn(transpXml, 'CNPJ') || tagIn(transpXml, 'CPF'),
    ie: tagIn(transpXml, 'IE'),
    endereco: tagIn(transpXml, 'xEnder'),
    cidade: tagIn(transpXml, 'xMun'),
    uf: tagIn(transpXml, 'UF'),
    antt: tagIn(transpXml, 'RNTC'),
    placa: tagIn(transpXml, 'placa'),
    ufVeiculo: tagIn(transpXml, 'UF') ? tagIn(transpXml, 'UF') : '',
    quantidade: tagIn(transpXml, 'qVol') ? parseFloat(tagIn(transpXml, 'qVol')) : undefined,
    especie: tagIn(transpXml, 'esp'),
    marca: tagIn(transpXml, 'marca'),
    numero: tagIn(transpXml, 'nVol'),
    pesoBruto: tagIn(transpXml, 'pesoB') ? parseFloat(tagIn(transpXml, 'pesoB')) : undefined,
    pesoLiquido: tagIn(transpXml, 'pesoL') ? parseFloat(tagIn(transpXml, 'pesoL')) : undefined,
  } : undefined;

  // === Duplicatas ===
  const dupsXml = tagAll('dup');
  const duplicatas = dupsXml.map((dupXml) => ({
    numero: tagIn(dupXml, 'nDup'),
    vencimento: formatDateBR(tagIn(dupXml, 'dVenc')),
    valor: parseFloat(tagIn(dupXml, 'vDup') || '0'),
  }));

  // === Totais ===
  const icmsTotXml = nfeProcXml.match(/<ICMSTot>([\s\S]*?)<\/ICMSTot>/i)?.[1] || '';
  const vProd = parseFloat(tagIn(icmsTotXml, 'vProd') || '0');
  const vFrete = parseFloat(tagIn(icmsTotXml, 'vFrete') || '0');
  const vSeg = parseFloat(tagIn(icmsTotXml, 'vSeg') || '0');
  const vDesc = parseFloat(tagIn(icmsTotXml, 'vDesc') || '0');
  const vOutro = parseFloat(tagIn(icmsTotXml, 'vOutro') || '0');
  const vIPI = parseFloat(tagIn(icmsTotXml, 'vIPI') || '0');
  const vNF = parseFloat(tagIn(icmsTotXml, 'vNF') || '0') || valorTotal;
  const vBC = parseFloat(tagIn(icmsTotXml, 'vBC') || '0');
  const vICMS = parseFloat(tagIn(icmsTotXml, 'vICMS') || '0');
  const vBCST = parseFloat(tagIn(icmsTotXml, 'vBCST') || '0');
  const vST = parseFloat(tagIn(icmsTotXml, 'vST') || '0');
  const vTotTrib = parseFloat(tagIn(icmsTotXml, 'vTotTrib') || '0');

  // === Produtos ===
  const detXml = tagAll('det');
  const produtos = detXml.map((det) => {
    const prodXml = tagIn(det, 'prod');
    const impostoXml = tagIn(det, 'imposto');
    const icmsXml = impostoXml.match(/<ICMS>[\s\S]*?<\/ICMS>/i)?.[0] || '';
    const ipiXml = impostoXml.match(/<IPI>[\s\S]*?<\/IPI>/i)?.[0] || '';
    // CST ICMS (pode estar dentro de ICMS00, ICMS10, ICMS20, ICMS40, ICMS41, ICMS51, ICMS60, ICMSsn100 etc)
    const icmsInner = icmsXml.match(/<ICMS\w+>([\s\S]*?)<\/ICMS\w+>/i)?.[1] || '';
    const cst = tagIn(icmsInner, 'CST') || tagIn(icmsInner, 'CSOSN') || '';
    // IPI CST
    const ipiInner = ipiXml.match(/<IPITrib>([\s\S]*?)<\/IPITrib>/i)?.[1]
                  || ipiXml.match(/<IPINT>([\s\S]*?)<\/IPINT>/i)?.[1] || '';

    return {
      codProd: tagIn(prodXml, 'cProd'),
      descricao: tagIn(prodXml, 'xProd'),
      ncm: tagIn(prodXml, 'NCM'),
      cst,
      cfop: tagIn(prodXml, 'CFOP'),
      unidade: tagIn(prodXml, 'uCom'),
      quantidade: parseFloat(tagIn(prodXml, 'qCom') || '0'),
      valorUnit: parseFloat(tagIn(prodXml, 'vUnCom') || '0'),
      valorTotal: parseFloat(tagIn(prodXml, 'vProd') || '0'),
      bcIcms: parseFloat(tagIn(icmsInner, 'vBC') || '0'),
      valorIcms: parseFloat(tagIn(icmsInner, 'vICMS') || '0'),
      valorIpi: parseFloat(tagIn(ipiInner, 'vIPI') || '0'),
      aliquotaIcms: parseFloat(tagIn(icmsInner, 'pICMS') || '0'),
      aliquotaIpi: parseFloat(tagIn(ipiInner, 'pIPI') || '0'),
    };
  });

  // === Fisco (informações adicionais do fisco) ===
  const infAdFiscoXml = nfeProcXml.match(/<infAdFisco>([\s\S]*?)<\/infAdFisco>/i)?.[1] || '';

  return {
    chave,
    nNF,
    serie,
    dhEmi,
    folhaAtual: 1,
    folhaTotal: 1,
    tpNF,
    natOp,
    emit,
    dest,
    transportadora,
    duplicatas,
    vProd, vFrete, vSeg, vDesc, vOutro, vIPI, vNF,
    vBC, vICMS, vBCST, vST, vTotTrib,
    produtos,
    protocolo: nProt,
    dhAutorizacao: dhRecBto || dhEmi,
    infCpl,
    infCplFisco: infAdFiscoXml,
  };
}

/** Formata data ISO em DD/MM/AAAA (formato BR para DANFE). */
function formatDateBR(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  } catch { return iso || ''; }
}
