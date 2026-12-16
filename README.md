# NF-e JKR Estruturas Metálicas — Middleware de Emissão Própria

Middleware (Next.js standalone em Node) que emite **NF-e própria (modelo 55, layout 4.00)** para a
**JKR Estruturas Metálicas** integrado com o **Odoo** (`jkr-estruturas-metalicas.odoo.com`), com
**certificado digital A1** guardado no **Firebase Firestore** (projeto `cofre-nfe-jkr`) e hospedado no
**Render**. Mesmo formato do emissor próprio da MGBP Brasil, com marca, Odoo, cofre e chaves
exclusivos da JKR.

```
Odoo (fatura com x_jkr_nfe_status = pendente)
        │  polling XML-RPC (a cada 20-60s) ou botão "Emitir NF-e (JKR)"
        ▼
Middleware NF-e no Render  ──►  Firestore cofre-nfe-jkr (certificado A1 cifrado + logo)
        │  XML NF-e assinado (RSA-SHA1 + C14N)
        ▼
SEFAZ (NFeAutorizacao4, SOAP 1.2 + mTLS)  ──►  DANFE PDF local (PDFKit + Code128)
        │  resultado
        ▼
Odoo: status/chave/protocolo/XML/PDF na fatura + mensagens no chatter
```

## Stack

- **Next.js 16 (output standalone)** + React 19 — API e painel web
- **XML-RPC** com o Odoo (compatível Odoo 16→20)
- **firebase-admin / REST** — cofre do certificado A1 e da logo no Firestore
- **node-forge + xml-crypto** — assinatura XML do certificado A1
- **PDFKit + bwip-js** — DANFE PDF local
- **Deploy:** Render (`npm install --legacy-peer-deps && npm run build` → `node start-with-logs.js`)

## Deploy no Render

Serviço: **jkr-estruturas-metalicas** (web service Node, branch `main`, autoDeploy ativo).
Health check: `/api/v1/health`. Cada `git push` neste repositório dispara build + deploy.

As variáveis de ambiente estão no painel do Render (Environment). Referência completa em
[`.env.example`](.env.example) e [`render.yaml`](render.yaml).

## Configuração do Odoo JKR

Rode o script idempotente que cria os campos `x_jkr_*` e os botões no menu **Ação**:

```bash
export ODOO_URL="https://jkr-estruturas-metalicas.odoo.com"
export ODOO_DB="jkr-estruturas-metalicas"
export ODOO_USER="marcus@nytro.com.br"
export ODOO_API_KEY="sua-api-key"
python3 odoo-scripts/setup-campos-nfe-jkr.py
```

Depois, manualmente no Odoo:

1. **Definições > Empresas**: preencher CNPJ, IE, endereço, cidade/UF, CEP, telefone da JKR
2. Opcional na empresa: `x_jkr_nfe_serie` (default "1"), `x_jkr_nfe_inscricao_estadual`,
   `x_jkr_nfe_numero` (vazio = primeira NF-e será o número 1)
3. Nos produtos: `x_jkr_ncm` (padrão geral `73089090`), `x_jkr_origem` ("0" nacional),
   `x_jkr_descricao_nfe`, `x_jkr_unidade_medida`

## Cofre Firebase (certificado A1)

1. Projeto **cofre-nfe-jkr** com Firestore criado
2. Service account `firebase-adminsdk-fbsvc@cofre-nfe-jkr.iam.gserviceaccount.com`
   (env vars `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` no Render)
3. Upload do certificado: painel web > aba **Setup** > **Certificado Digital A1** (ou
   `POST /api/v1/nfe/certificado` com `{pfxBase64, senha}`)
4. A senha do .pfx é cifrada com `NFE_CERT_KEK` antes de ir para o Firestore
5. Opcional: logo da empresa para o DANFE (aba Setup > Logo)

## Fluxo de emissão

1. No Odoo: fatura de cliente postada > **Ação > Emitir NF-e (JKR)** (marca `x_jkr_nfe_status = pendente`)
2. Middleware detecta via polling, gera XML, assina com o A1 e envia à SEFAZ
3. Autorizada: grava status/chave/protocolo/XML na fatura, anexa XML + DANFE PDF no chatter
4. Rejeitada: grava o erro (`x_jkr_nfe_erro`) e o status `erro`

Cancelamento: **Ação > Cancelar NF-e (JKR)** (status `cancelar_solicitado`; o middleware
processa o evento na SEFAZ no próximo ciclo). Justificativa mínima de 15 caracteres.

## Antes de produzir (checklist)

| Item | Como |
| --- | --- |
| Regime tributário | env `MGBP_REGIME_TRIBUTARIO` = `simples_nacional` / `lucro_presumido` / `lucro_real` |
| Alíquotas ICMS/IPI | env `JKR_ICMS_ALIQOTA`, `JKR_IPI_ALIQOTA` (default 0) |
| UF do emitente | env `NFE_UF` + cadastro da empresa no Odoo |
| Dados do emitente | Odoo (CNPJ/IE/endereço) ou envs `NFE_EMIT_*` |
| NCM padrão | env `MGBP_NCM_PADRAO` (default `73089090`) |
| Ambiente SEFAZ | `NFE_TP_AMB=2` (homologação) → `1` (produção) após testes |
| Certificado A1 válido | aba Setup do painel |

> **Nota:** o nome das env vars `MGBP_*` foi mantido na v1 por compatibilidade com o que já
> está configurado no Render. Não afeta o funcionamento.

## Endpoints principais

| Método | Rota | Função |
| --- | --- | --- |
| GET | `/api/v1/health` | Health check (+ `?keepalive=1` processa pendentes) |
| GET/POST/DELETE | `/api/v1/nfe/certificado` | Status / upload / remoção do certificado A1 |
| POST | `/api/v1/nfe/emitir` | Emitir NF-e por move_id |
| POST | `/api/v1/nfe/cancelar` | Cancelar NF-e |
| POST/GET | `/api/v1/nfe/process-pending` | Processar pendências |
| POST/GET | `/api/v1/nfe/process-cancellations` | Processar cancelamentos |
| GET | `/api/v1/nfe/dashboard` | Dados do painel |
| GET | `/api/v1/nfe/sefaz/status` | Status SEFAZ |
| GET/POST/DELETE | `/api/v1/jkr/logo` | Logo para o DANFE |
| GET | `/api/v1/odoo/test-connection` | Teste de conexão Odoo |

Todas as rotas (exceto health) exigem o header `x-api-key` com o valor de `API_KEY`.

## Painel web

Acesse a URL do serviço (`https://jkr-estruturas-metalicas.onrender.com`) e informe a API Key:

- **Painel**: KPIs (total/autorizadas/pendentes/erros/canceladas), lista de NF-e com ações
  (emitir, baixar XML/PDF, reenviar, consultar SEFAZ, cancelar)
- **Setup**: Firebase service account, certificado A1, logo DANFE, status SEFAZ e Odoo
- **Campos Odoo**: lista dos campos `x_jkr_*` para conferência
- **Documentação**: fluxo e regras

## Keep-alive (plano Free)

O plano Free do Render dorme após 15 min de inatividade. O middleware tem polling interno
(`POLLING_INTERVAL_MS`), mas para 24/7 configure um ping externo (cron-job.org ou GitHub
Actions) chamando `/api/v1/health?keepalive=1` a cada 5-10 minutos com o header `x-api-key`.

## Desenvolvimento local

```bash
cp .env.example .env   # preencher
npm install --legacy-peer-deps
npm run dev            # http://localhost:3000
```

## Segurança

- Nunca commitar `.env`, certificados (*.pfx) ou JSON de service account (ver `.gitignore`)
- Rotar a `API_KEY` e a `ODOO_API_KEY` periodicamente
- O certificado A1 fica cifrado no Firestore; a senha nunca trafega em claro
