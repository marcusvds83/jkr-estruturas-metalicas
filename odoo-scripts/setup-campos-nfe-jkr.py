#!/usr/bin/env python3
"""
setup-campos-nfe-jkr.py - Setup dos campos NF-e no Odoo da JKR
================================================================
Script IDEMPOTENTE que cria/atualiza no Odoo da JKR:

  1. Campos customizados x_jkr_nfe_* em account.move
  2. Campos customizados x_jkr_nfe_* em res.company
  3. Campos customizados x_jkr_* em product.product
  4. Campos customizados x_jkr_* em stock.location
  5. Server Actions: "Emitir NF-e (JKR)" e "Cancelar NF-e (JKR)"
     (aparecem no menu Ação (engrenagem) das faturas de cliente)

NÃO altera dados cadastrais da empresa (CNPJ/IE/endereço) - preencha
manualmente no Odoo: Definições > Empresas.

Uso (exporte as credenciais antes):
  export ODOO_URL="https://jkr-estruturas-metalicas.odoo.com"
  export ODOO_DB="jkr-estruturas-metalicas"
  export ODOO_USER="marcus@nytro.com.br"
  export ODOO_API_KEY="sua-api-key-aqui"
  python3 odoo-scripts/setup-campos-nfe-jkr.py
"""
import os
import sys
import xmlrpc.client

# ============================================================
# CONFIGURAÇÃO (via variáveis de ambiente - nada hardcoded)
# ============================================================
ODOO_URL = os.environ.get("ODOO_URL", "").rstrip("/")
ODOO_DB = os.environ.get("ODOO_DB", "")
ODOO_USER = os.environ.get("ODOO_USER", "")
ODOO_API_KEY = os.environ.get("ODOO_API_KEY", "")
MIDDLEWARE_URL = os.environ.get("MIDDLEWARE_URL", "https://jkr-estruturas-metalicas.onrender.com")

if not (ODOO_URL and ODOO_DB and ODOO_USER and ODOO_API_KEY):
    print("ERRO: exporte ODOO_URL, ODOO_DB, ODOO_USER e ODOO_API_KEY antes de rodar.")
    sys.exit(1)

# ============================================================
# AUTENTICAÇÃO
# ============================================================
print(f"Conectando em {ODOO_URL} (DB: {ODOO_DB})...")
common = xmlrpc.client.ServerProxy(f"{ODOO_URL}/xmlrpc/2/common", allow_none=True)
uid = common.authenticate(ODOO_DB, ODOO_USER, ODOO_API_KEY, {})
if not uid:
    print("ERRO: Autenticação falhou (API Key inválida?).")
    sys.exit(1)
print(f"OK Autenticado (uid={uid})")

models = xmlrpc.client.ServerProxy(f"{ODOO_URL}/xmlrpc/2/object", allow_none=True)


def kw(model, method, args=None, kwargs=None):
    return models.execute_kw(ODOO_DB, uid, ODOO_API_KEY, model, method, args or [], kwargs or {})


def upsert_field(model_id, name, field_description, ttype="char", **extra):
    existing = kw("ir.model.fields", "search", [[["model_id", "=", model_id], ["name", "=", name]]])
    values = {
        "name": name,
        "field_description": field_description,
        "ttype": ttype,
        "model_id": model_id,
        **extra,
    }
    if existing:
        kw("ir.model.fields", "write", [existing, values])
        print(f"  -> campo {name}: ATUALIZADO")
        return existing[0]
    fid = kw("ir.model.fields", "create", [values])
    print(f"  ++ campo {name}: CRIADO (id={fid})")
    return fid


# ============================================================
# CAMPOS CUSTOMIZADOS x_jkr_*
# ============================================================
print("\n" + "=" * 60)
print("ETAPA 1: Campos customizados x_jkr_*")
print("=" * 60)

# account.move
move_model_id = kw("ir.model", "search", [[["model", "=", "account.move"]]])[0]
campos_move = [
    {
        "name": "x_jkr_nfe_status",
        "field_description": "NF-e Status (JKR)",
        "ttype": "selection",
        "selection": "[('vazio','Vazio'),('pendente','Pendente'),('processando','Processando'),('autorizada','Autorizada'),('cancelada','Cancelada'),('cancelar_solicitado','Cancelamento Solicitado'),('erro','Erro')]",
    },
    {"name": "x_jkr_nfe_chave", "field_description": "NF-e Chave de Acesso (JKR)", "ttype": "char"},
    {"name": "x_jkr_nfe_protocolo", "field_description": "NF-e Protocolo (JKR)", "ttype": "char"},
    {"name": "x_jkr_nfe_xml", "field_description": "NF-e XML nfeProc (JKR)", "ttype": "text"},
    {"name": "x_jkr_nfe_erro", "field_description": "NF-e Erro (JKR)", "ttype": "text"},
    {"name": "x_jkr_nfe_dh_emissao", "field_description": "NF-e Data Emissão (JKR)", "ttype": "datetime"},
    {
        "name": "x_jkr_nfe_tipo_operacao",
        "field_description": "NF-e Tipo Operação (JKR)",
        "ttype": "selection",
        "selection": "[('venda_consumidor','Venda p/ Consumidor (5102/6108)'),('venda_revenda','Venda p/ Revenda (5102/6102)'),('entrega_futura','Entrega Futura (5922/6922)'),('venda_interna','Venda Interna (5102)')]",
    },
    {"name": "x_jkr_nfe_estoque_origem", "field_description": "Estoque Origem NF-e (JKR)", "ttype": "many2one", "relation": "stock.location"},
    {"name": "x_jkr_nfe_cfop", "field_description": "NF-e CFOP (JKR)", "ttype": "char"},
    {"name": "x_jkr_nfe_danfe_pdf", "field_description": "DANFE PDF (JKR)", "ttype": "binary"},
    {"name": "x_jkr_nfe_protocolo_cancel", "field_description": "Protocolo Cancelamento (JKR)", "ttype": "char"},
    {"name": "x_jkr_nfe_xml_cancel", "field_description": "XML Cancelamento (JKR)", "ttype": "text"},
]
for c in campos_move:
    upsert_field(move_model_id, **c)

# res.company
company_model_id = kw("ir.model", "search", [[["model", "=", "res.company"]]])[0]
campos_company = [
    {"name": "x_jkr_nfe_serie", "field_description": "NF-e Série (JKR)", "ttype": "char"},
    {"name": "x_jkr_nfe_numero", "field_description": "NF-e Último Número (JKR)", "ttype": "integer"},
    {"name": "x_jkr_nfe_inscricao_estadual", "field_description": "NF-e IE Emitente (JKR)", "ttype": "char"},
]
for c in campos_company:
    upsert_field(company_model_id, **c)

# product.product
product_model_id = kw("ir.model", "search", [[["model", "=", "product.product"]]])[0]
campos_product = [
    {"name": "x_jkr_ncm", "field_description": "NCM Específico (JKR)", "ttype": "char"},
    {"name": "x_jkr_cfop", "field_description": "CFOP Default (JKR)", "ttype": "char"},
    {"name": "x_jkr_descricao_nfe", "field_description": "Descrição NF-e (JKR)", "ttype": "text"},
    {"name": "x_jkr_unidade_medida", "field_description": "Unidade Medida NF-e (JKR)", "ttype": "char"},
    {"name": "x_jkr_produto_importado", "field_description": "Produto Importado (JKR)", "ttype": "boolean"},
    {"name": "x_jkr_origem", "field_description": "Origem Mercadoria (JKR: 0=nacional, 1=importada)", "ttype": "char"},
]
for c in campos_product:
    upsert_field(product_model_id, **c)

# stock.location
location_model_id = kw("ir.model", "search", [[["model", "=", "stock.location"]]])[0]
campos_location = [
    {"name": "x_jkr_estoque_codigo", "field_description": "Código Estoque (JKR)", "ttype": "char"},
    {"name": "x_jkr_emite_nf", "field_description": "Pode Emitir NF-e (JKR)", "ttype": "boolean"},
]
for c in campos_location:
    upsert_field(location_model_id, **c)

# ============================================================
# SERVER ACTIONS (botões Emitir/Cancelar NF-e)
# ============================================================
print("\n" + "=" * 60)
print("ETAPA 2: Server Actions (botões Emitir/Cancelar NF-e JKR)")
print("=" * 60)

# Botão "Emitir NF-e (JKR)" - marca pendente; estoque origem é OPCIONAL na v1
codigo_emitir = """
# Botão Emitir NF-e (JKR) - marca pendente; middleware processa via polling
for move in records:
    if move.x_jkr_nfe_status in ('autorizada', 'cancelada'):
        move.message_post(body="<b>Não é possível emitir NF-e.</b><br/>Status atual: %s" % move.x_jkr_nfe_status, message_type='comment')
        continue
    estoque = move.x_jkr_nfe_estoque_origem
    if estoque and hasattr(estoque, 'x_jkr_emite_nf') and estoque.x_jkr_emite_nf is False:
        move.message_post(body="<b>Estoque não autorizado para NF-e.</b><br/>%s está marcado como 'não emite NF'." % estoque.name, message_type='comment')
        continue
    move.write({'x_jkr_nfe_status': 'pendente'})
    move.message_post(body="<b>Emissão de NF-e solicitada.</b><br/>O middleware JKR NF-e processará em alguns segundos.", message_type='comment')
"""

existing_emitir = kw("ir.actions.server", "search", [[["name", "=", "Emitir NF-e (JKR)"]]])
if existing_emitir:
    kw("ir.actions.server", "unlink", [existing_emitir])

action_emitir_id = kw("ir.actions.server", "create", [{
    "name": "Emitir NF-e (JKR)",
    "model_id": move_model_id,
    "state": "code",
    "code": codigo_emitir,
    "binding_model_id": move_model_id,
    "binding_type": "action",
}])
print(f"  ++ Botão 'Emitir NF-e (JKR)' criado: id={action_emitir_id}")

# Botão "Cancelar NF-e (JKR)"
codigo_cancelar = """
# Botão Cancelar NF-e (JKR)
for move in records:
    if move.x_jkr_nfe_status != 'autorizada':
        move.message_post(body="<b>Não é possível cancelar NF-e.</b><br/>A fatura precisa estar autorizada. Status atual: %s" % (move.x_jkr_nfe_status or 'vazio'), message_type='comment')
        continue
    move.write({'x_jkr_nfe_status': 'cancelar_solicitado'})
    move.message_post(body="<b>Cancelamento solicitado.</b><br/>O middleware JKR NF-e processará em alguns segundos.", message_type='comment')
"""
existing_cancelar = kw("ir.actions.server", "search", [[["name", "=", "Cancelar NF-e (JKR)"]]])
if existing_cancelar:
    kw("ir.actions.server", "unlink", [existing_cancelar])

action_cancelar_id = kw("ir.actions.server", "create", [{
    "name": "Cancelar NF-e (JKR)",
    "model_id": move_model_id,
    "state": "code",
    "code": codigo_cancelar,
    "binding_model_id": move_model_id,
    "binding_type": "action",
}])
print(f"  ++ Botão 'Cancelar NF-e (JKR)' criado: id={action_cancelar_id}")

# ============================================================
# RESUMO
# ============================================================
print("\n" + "=" * 60)
print("SETUP CAMPOS NF-e JKR CONCLUÍDO!")
print("=" * 60)
print(f"""
Próximos passos (manuais no Odoo - Definições > Empresas):
  1. Preencher CNPJ, IE, endereço, telefone da JKR no cadastro da empresa
  2. Opcional: preencher x_jkr_nfe_serie (default "1") e
     x_jkr_nfe_inscricao_estadual na empresa
  3. Nos produtos: preencher x_jkr_ncm (default geral 73089090),
     x_jkr_origem ("0" nacional / "1" importada), x_jkr_descricao_nfe

Para emitir: Fatura de cliente > Ação (engrenagem) > "Emitir NF-e (JKR)"
Middleware: {MIDDLEWARE_URL} (polling automático a cada 60s)
""")
