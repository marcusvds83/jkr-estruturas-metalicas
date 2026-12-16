/**
 * src/lib/config.ts - Configurações central do middleware NF-e JKR Estruturas Metálicas
 * =====================================================================
 * Middleware para emissão própria de NF-e para a JKR Estruturas Metálicas.
 * Setor: Estruturas metálicas de aço (projetos, fabricação e instalação).
 *
 * Todas as configurações são lidas de variáveis de ambiente.
 * No Render, defina-as no painel Environment Variables.
 */

export const config = {
  // === Servidor ===
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  apiKey: process.env.API_KEY || '',

  // === Odoo (autenticação via email + API Key) ===
  odoo: {
    enabled: process.env.ODOO_ENABLED === '1',
    url: (process.env.ODOO_URL || '').replace(/\/+$/, ''),
    db: process.env.ODOO_DB || '',
    user: process.env.ODOO_USER || '',
    apiKey: process.env.ODOO_API_KEY || '',
    pollingIntervalMs: parseInt(process.env.ODOO_POLLING_MS || '20000', 10),
  },

  // === Firebase (cofre do certificado A1 — projeto cofre-nfe-jkr) ===
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID || '',
    privateKey: (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL || '',
    collection: process.env.FIREBASE_CERT_COLLECTION || 'certificados',
    docId: process.env.FIREBASE_CERT_DOC_ID || 'jkr-a1',
  },

  // === NF-e (SEFAZ - emissão própria com certificado A1) ===
  nfe: {
    modo: process.env.NFE_EMISSAO_MODO || 'proprio', // 'proprio' | 'sieg'
    uf: (process.env.NFE_UF || '').toUpperCase(),
    tpAmb: process.env.NFE_TP_AMB || '2', // 1=produção, 2=homologação
    certDir: process.env.NFE_CERT_DIR || '/var/data',
    certKek: process.env.NFE_CERT_KEK || process.env.API_KEY || 'jkr-nfe-local-kek',
    danfeProvider: process.env.NFE_DANFE_PROVIDER || 'local',
    tlsInsecure: process.env.NFE_TLS_INSECURE === '1',
    statusOnError: process.env.NFE_STATUS_ON_ERROR || 'erro',
    versao: '4.00',
    seriePadrao: '1',
  },

  // === Regras de negócio JKR Estruturas Metálicas ===
  jkr: {
    // Regime tributário (simples_nacional | lucro_presumido | lucro_real)
    // ATENÇÃO: nome da env var mantido como MGBP_* por compatibilidade
    // com as variáveis já configuradas no Render (v1).
    // JKR: REGIME-A-CONFIRMAR — preencher MGBP_REGIME_TRIBUTARIO com o valor real.
    regimeTributario: process.env.MGBP_REGIME_TRIBUTARIO || 'lucro_presumido',
    // NCM padrão para estruturas metálicas (73089090 = outras estruturas de ferro/aco)
    ncmPadrao: process.env.MGBP_NCM_PADRAO || '73089090',
    // CFOP defaults (operações de venda mais comuns)
    cfop: {
      // Venda interna (mesma UF) - consumidor ou revenda
      vendaInternaConsumidor: '5102',  // Venda dentro do estado p/ consumidor final
      vendaInternaRevenda: '5102',     // Venda dentro do estado p/ contribuinte (revenda)
      // Venda interestadual
      vendaForaConsumidor: '6108',     // Venda interestadual p/ não contribuinte (DIFAL)
      vendaForaRevenda: '6102',        // Venda interestadual p/ contribuinte (revenda)
      // Entrega futura com simples faturamento (não há circulação da mercadoria)
      entregaFuturaInterna: '5922',
      entregaFuturaFora: '6922',
    },
    // Emitente — dados cadastrais da JKR (usados APENAS como fallback
    // caso o cadastro da empresa no Odoo não tenha o dado).
    // NÃO deixe valores de outra empresa aqui.
    cnpjEmitente: process.env.NFE_EMIT_CNPJ || '',
    ieEmitente: process.env.NFE_EMIT_IE || '',
    imEmitente: process.env.NFE_EMIT_IM || '',
    // Código IBGE (7 dígitos) do município do emitente (fallback)
    codMunEmitente: process.env.NFE_EMIT_COD_MUN || '',
    // Alíquotas padrão de impostos (%). JKR: CONFIRMAR antes de emitir
    // em produção. Padrão 0 = não aplica imposto calculado no middleware.
    icmsAliquota: parseFloat(process.env.JKR_ICMS_ALIQOTA || '0'),
    ipiAliquota: parseFloat(process.env.JKR_IPI_ALIQOTA || '0'),
    // Origem da mercadoria padrão (0=nacional, 1=estrangeira importação direta...)
    origemPadrao: process.env.JKR_ORIGEM_PADRAO || '0',
    // Unidade de medida padrão
    unidadePadrao: process.env.JKR_UNIDADE_PADRAO || 'UN',
    // Estoque origem obrigatório? (v1 JKR: opcional. Se '1', exige
    // x_jkr_nfe_estoque_origem preenchido na fatura)
    estoqueObrigatorio: process.env.JKR_ESTOQUE_OBRIGATORIO === '1',
  },

  // === Logs ===
  logLevel: process.env.LOG_LEVEL || 'info',
} as const;

/** Helper: ambiente é produção? */
export const isProd = config.nodeEnv === 'production';

/** Helper: ambiente é homologação? */
export const isHomolog = config.nfe.tpAmb === '2';

/** Helper: Odoo está configurado corretamente? */
export const odooConfigured = (): boolean =>
  config.odoo.enabled &&
  !!config.odoo.url &&
  !!config.odoo.db &&
  !!config.odoo.user &&
  !!config.odoo.apiKey;

/** Helper: Firebase está configurado? */
export const firebaseConfigured = (): boolean =>
  !!config.firebase.projectId &&
  !!config.firebase.clientEmail &&
  !!config.firebase.privateKey;
