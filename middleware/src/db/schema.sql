-- ================================================================
-- COLISEU DASHBOARD — Schema PostgreSQL (coliseu_dashboard)
-- Migrado da arquitetura D1 para suporte Multi-Tenant na VPS
-- ================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ------------------------------------------------------------
-- METADADOS E LOG DE TRANSAÇÕES
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dash_sync_metadata (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    tabela VARCHAR(100) NOT NULL,
    ultima_sincronizacao TIMESTAMPTZ,
    registros_sincronizados INTEGER DEFAULT 0,
    status VARCHAR(50) DEFAULT 'OK',
    erro_mensagem TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, tabela)
);

CREATE TABLE IF NOT EXISTS dash_log_atividades (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    usuario VARCHAR(200) NOT NULL,
    operacao VARCHAR(50) NOT NULL, -- INSERT, UPDATE, DELETE, SELECT, LOGIN
    tabela VARCHAR(100),
    descricao TEXT,
    data_operacao TIMESTAMPTZ NOT NULL,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_log_data ON dash_log_atividades(tenant_id, data_operacao);
CREATE INDEX IF NOT EXISTS idx_dash_log_usuario ON dash_log_atividades(tenant_id, usuario);

-- ------------------------------------------------------------
-- CADASTROS BASE SINC. DO ERP
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dash_clientes (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    nome VARCHAR(255) NOT NULL,
    documento VARCHAR(100),
    email VARCHAR(255),
    telefone VARCHAR(100),
    cidade VARCHAR(255),
    estado VARCHAR(2),
    classificacao VARCHAR(50),
    data_cadastro TIMESTAMPTZ,
    ativo BOOLEAN DEFAULT TRUE,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_clientes_nome ON dash_clientes(tenant_id, nome);
CREATE INDEX IF NOT EXISTS idx_dash_clientes_doc ON dash_clientes(tenant_id, documento);

-- Migração: Garante que a coluna classificacao seja adicionada em instalações antigas
ALTER TABLE dash_clientes ADD COLUMN IF NOT EXISTS classificacao VARCHAR(50);
-- Migração: Tipo do cadastro (CLIENTE, FORNECEDOR, AMBOS) para filtrar fornecedores puros
ALTER TABLE dash_clientes ADD COLUMN IF NOT EXISTS tipo VARCHAR(50);
CREATE INDEX IF NOT EXISTS idx_dash_clientes_tipo ON dash_clientes(tenant_id, tipo);

CREATE TABLE IF NOT EXISTS dash_produtos (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    codigo VARCHAR(50),
    nome VARCHAR(255) NOT NULL,
    descricao TEXT,
    categoria VARCHAR(255),
    marca VARCHAR(255),
    preco DECIMAL(15,2) NOT NULL DEFAULT 0,
    custo DECIMAL(15,2) NOT NULL DEFAULT 0,
    estoque DECIMAL(15,3) NOT NULL DEFAULT 0,
    estoque_minimo DECIMAL(15,3) DEFAULT 0,
    marca_id INTEGER DEFAULT NULL,
    grupo_id INTEGER DEFAULT NULL,
    ativo BOOLEAN DEFAULT TRUE,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_produtos_nome ON dash_produtos(tenant_id, nome);
CREATE INDEX IF NOT EXISTS idx_dash_produtos_cat ON dash_produtos(tenant_id, categoria);

-- Migrações de produtos
ALTER TABLE dash_produtos ADD COLUMN IF NOT EXISTS referencia VARCHAR(100);
ALTER TABLE dash_produtos ADD COLUMN IF NOT EXISTS codigo_fabrica VARCHAR(100);

CREATE TABLE IF NOT EXISTS dash_vendedores (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    nome VARCHAR(255) NOT NULL,
    email VARCHAR(255),
    ativo BOOLEAN DEFAULT TRUE,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE TABLE IF NOT EXISTS dash_fornecedores (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    nome VARCHAR(255) NOT NULL,
    documento VARCHAR(100),
    cidade VARCHAR(255),
    estado VARCHAR(2),
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE TABLE IF NOT EXISTS dash_marcas (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    nome VARCHAR(255) NOT NULL,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE TABLE IF NOT EXISTS dash_grupos (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    nome VARCHAR(255) NOT NULL,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

-- ------------------------------------------------------------
-- VENDAS E RELACIONADOS
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dash_vendas (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    numero_pedido VARCHAR(50),
    data_venda TIMESTAMPTZ NOT NULL,
    data_vencimento TIMESTAMPTZ DEFAULT NULL,
    data_hora_proc TIMESTAMPTZ DEFAULT NULL,
    cliente_id_firebird INTEGER,
    vendedor_id_firebird INTEGER,
    valor_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    valor_custo DECIMAL(15,2) NOT NULL DEFAULT 0,
    valor_desconto DECIMAL(15,2) DEFAULT 0,
    status VARCHAR(100) DEFAULT 'FATURADO',
    marca VARCHAR(255),
    categoria VARCHAR(255),
    especie VARCHAR(255),
    cfop INTEGER DEFAULT NULL,
    numero_nota INTEGER DEFAULT NULL,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_vendas_data ON dash_vendas(tenant_id, data_venda);
CREATE INDEX IF NOT EXISTS idx_dash_vendas_status ON dash_vendas(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_dash_vendas_vend ON dash_vendas(tenant_id, vendedor_id_firebird);

CREATE TABLE IF NOT EXISTS dash_vendas_itens (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    venda_id_firebird INTEGER NOT NULL,
    produto_id_firebird INTEGER,
    quantidade DECIMAL(15,3) NOT NULL DEFAULT 1,
    preco_unitario DECIMAL(15,2) NOT NULL DEFAULT 0,
    custo_unitario DECIMAL(15,2) NOT NULL DEFAULT 0,
    valor_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    desconto_item DECIMAL(10,2) DEFAULT 0,
    vendedor VARCHAR(255),
    produto VARCHAR(500),
    marca VARCHAR(255),
    categoria VARCHAR(255),
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

-- Migrações: adiciona colunas que podem não existir em instalações antigas
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS marca VARCHAR(255);
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS categoria VARCHAR(255);
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS especie VARCHAR(255);
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS depto_id INTEGER DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS cfop INTEGER DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS chave_nfe VARCHAR(50) DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS data_hora_proc TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS data_emissao TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS es INTEGER DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS processo INTEGER DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS natureza_id INTEGER DEFAULT NULL;
ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS natureza_operacao VARCHAR(255) DEFAULT NULL;
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS desconto_item DECIMAL(10,2) DEFAULT 0;
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS vendedor VARCHAR(255);
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS produto VARCHAR(500);
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS marca VARCHAR(255);
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS categoria VARCHAR(255);
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS cfop VARCHAR(20) DEFAULT NULL;
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS numero_nota VARCHAR(50) DEFAULT NULL;
ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS chave_nfe VARCHAR(50) DEFAULT NULL;
ALTER TABLE dash_vendas_itens ALTER COLUMN produto_id_firebird DROP NOT NULL;

-- Migration 005: Aumentar limites VARCHAR apenas se ainda estiverem abaixo do tamanho alvo (evita lock exclusivo e drop desnecessário da MV)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'dash_vendas' AND column_name = 'status'
          AND character_maximum_length IS NOT NULL AND character_maximum_length < 100
    ) THEN
        DROP MATERIALIZED VIEW IF EXISTS mv_dash_vendas_diario;
        ALTER TABLE dash_clientes ALTER COLUMN email     TYPE VARCHAR(255);
        ALTER TABLE dash_clientes ALTER COLUMN cidade    TYPE VARCHAR(255);
        ALTER TABLE dash_clientes ALTER COLUMN telefone  TYPE VARCHAR(100);
        ALTER TABLE dash_clientes ALTER COLUMN documento TYPE VARCHAR(100);
        ALTER TABLE dash_vendedores ALTER COLUMN email TYPE VARCHAR(255);
        ALTER TABLE dash_fornecedores ALTER COLUMN cidade TYPE VARCHAR(255);
        ALTER TABLE dash_produtos ALTER COLUMN categoria     TYPE VARCHAR(255);
        ALTER TABLE dash_produtos ALTER COLUMN marca         TYPE VARCHAR(255);
        ALTER TABLE dash_produtos ALTER COLUMN referencia    TYPE VARCHAR(255);
        ALTER TABLE dash_produtos ALTER COLUMN codigo_fabrica TYPE VARCHAR(255);
        ALTER TABLE dash_vendas ALTER COLUMN marca         TYPE VARCHAR(255);
        ALTER TABLE dash_vendas ALTER COLUMN categoria     TYPE VARCHAR(255);
        ALTER TABLE dash_vendas ALTER COLUMN especie       TYPE VARCHAR(255);
        ALTER TABLE dash_vendas ALTER COLUMN status        TYPE VARCHAR(100);
        ALTER TABLE dash_vendas_itens ALTER COLUMN vendedor  TYPE VARCHAR(255);
        ALTER TABLE dash_vendas_itens ALTER COLUMN produto   TYPE VARCHAR(500);
        ALTER TABLE dash_vendas_itens ALTER COLUMN marca     TYPE VARCHAR(255);
        ALTER TABLE dash_vendas_itens ALTER COLUMN categoria TYPE VARCHAR(255);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_dash_vend_itens_venda ON dash_vendas_itens(tenant_id, venda_id_firebird);
CREATE INDEX IF NOT EXISTS idx_dash_vend_itens_prod ON dash_vendas_itens(tenant_id, produto_id_firebird);

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_dash_vendas_diario AS
SELECT
    tenant_id,
    depto_id,
    DATE(COALESCE(
        CASE WHEN TRIM(status) IN ('FATURADO', 'FINALIZADO') THEN data_hora_proc ELSE NULL END,
        data_venda
    )) AS data_venda,
    COALESCE(SUM(valor_total), 0) AS faturamento,
    COUNT(DISTINCT id_firebird) AS qtd_pedidos,
    COALESCE(SUM(valor_desconto), 0) AS total_descontos,
    COALESCE(AVG(valor_total), 0) AS ticket_medio
FROM dash_vendas
GROUP BY
    tenant_id,
    depto_id,
    DATE(COALESCE(
        CASE WHEN TRIM(status) IN ('FATURADO', 'FINALIZADO') THEN data_hora_proc ELSE NULL END,
        data_venda
    ));

CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_vendas_diario
    ON mv_dash_vendas_diario(tenant_id, depto_id, data_venda);

CREATE TABLE IF NOT EXISTS dash_comissoes (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    vendedor_id_firebird INTEGER NOT NULL,
    venda_id_firebird INTEGER,
    periodo VARCHAR(50),
    valor_vendas DECIMAL(15,2) DEFAULT 0,
    percentual DECIMAL(5,2) DEFAULT 0,
    valor_comissao DECIMAL(15,2) DEFAULT 0,
    data_referencia TIMESTAMPTZ,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_comissoes_vend ON dash_comissoes(tenant_id, vendedor_id_firebird);
CREATE INDEX IF NOT EXISTS idx_dash_comissoes_data ON dash_comissoes(tenant_id, data_referencia);

CREATE TABLE IF NOT EXISTS dash_devolucoes (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    venda_id_firebird INTEGER,
    produto_id_firebird INTEGER,
    data_devolucao TIMESTAMPTZ NOT NULL,
    motivo TEXT,
    quantidade DECIMAL(15,3) DEFAULT 1,
    valor DECIMAL(15,2) NOT NULL DEFAULT 0,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_devolucoes_data ON dash_devolucoes(tenant_id, data_devolucao);

-- ------------------------------------------------------------
-- FINANCEIRO E COMPRAS
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dash_financeiro (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    tipo VARCHAR(20) NOT NULL, -- 'RECEBER' ou 'PAGAR'
    tipo_documento VARCHAR(50) DEFAULT NULL, -- Ex: 'TITULO COMUM', 'TITULO RENEGOCIADO'...
    descricao TEXT,
    cliente_id_firebird INTEGER,
    fornecedor_id_firebird INTEGER,
    data_emissao TIMESTAMPTZ,
    data_vencimento TIMESTAMPTZ NOT NULL,
    data_pagamento TIMESTAMPTZ,
    valor DECIMAL(15,2) NOT NULL DEFAULT 0,
    valor_pago DECIMAL(15,2) DEFAULT 0,
    status_pagamento VARCHAR(50) DEFAULT 'ABERTO', -- ABERTO, PAGO, CANCELADO
    depto_id INTEGER,
    centro_custo INTEGER,
    caixa_id_firebird INTEGER,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_financeiro_tipo ON dash_financeiro(tenant_id, tipo);
CREATE INDEX IF NOT EXISTS idx_dash_financeiro_status ON dash_financeiro(tenant_id, status_pagamento);
CREATE INDEX IF NOT EXISTS idx_dash_financeiro_venc ON dash_financeiro(tenant_id, data_vencimento);

-- Migração: adiciona tipo_documento para instalações já existentes
ALTER TABLE dash_financeiro ADD COLUMN IF NOT EXISTS tipo_documento VARCHAR(50) DEFAULT NULL;
ALTER TABLE dash_financeiro ADD COLUMN IF NOT EXISTS depto_id INTEGER;
ALTER TABLE dash_financeiro ADD COLUMN IF NOT EXISTS centro_custo INTEGER;
ALTER TABLE dash_financeiro ADD COLUMN IF NOT EXISTS caixa_id_firebird INTEGER;

CREATE TABLE IF NOT EXISTS dash_compras (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    numero_pedido VARCHAR(50),
    fornecedor_id_firebird INTEGER NOT NULL,
    data_pedido TIMESTAMPTZ NOT NULL,
    data_entrega TIMESTAMPTZ,
    valor_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    status VARCHAR(50) DEFAULT 'FINALIZADO',
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE INDEX IF NOT EXISTS idx_dash_compras_data ON dash_compras(tenant_id, data_pedido);

CREATE TABLE IF NOT EXISTS dash_caixas (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    id_firebird INTEGER NOT NULL,
    descricao VARCHAR(150),
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, id_firebird)
);

CREATE TABLE IF NOT EXISTS dash_movimentacoes_estoque (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    tipo VARCHAR(20) NOT NULL, -- 'SAIDA' ou 'ENTRADA'
    cliente_id_firebird INTEGER,
    cliente_nome VARCHAR(255),
    produto_id_firebird INTEGER NOT NULL,
    produto_nome VARCHAR(255),
    produto_codigo VARCHAR(50),
    quantidade DECIMAL(15,3) NOT NULL,
    descricao TEXT,
    usuario_nome VARCHAR(200),
    data_movimentacao TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dash_mov_tenant_data ON dash_movimentacoes_estoque(tenant_id, data_movimentacao DESC);
CREATE INDEX IF NOT EXISTS idx_dash_mov_produto ON dash_movimentacoes_estoque(tenant_id, produto_id_firebird);

-- ------------------------------------------------------------
-- SISTEMA WEB (Autenticação/Auditoria internas)
-- ------------------------------------------------------------
-- A maioria da auth agora vem do Identity Server. Contudo, em casos específicos de configuração custom 
-- ou override de permissões no escopo do dashboard mantemos esta tabela base com o tenant_id.

CREATE TABLE IF NOT EXISTS dash_usuarios (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    email VARCHAR(200) NOT NULL,
    nome VARCHAR(200) NOT NULL,
    senha_hash VARCHAR(255) NOT NULL,
    role VARCHAR(50) DEFAULT 'admin', -- admin, gerente, vendedor, viewer
    layout_version VARCHAR(10) DEFAULT 'v1.0',
    ativo BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tenant_id, email)
);

-- Garantir que colunas novas existam caso a tabela já estivesse lá
ALTER TABLE dash_usuarios ADD COLUMN IF NOT EXISTS senha_hash VARCHAR(255);
ALTER TABLE dash_usuarios ADD COLUMN IF NOT EXISTS layout_version VARCHAR(10) DEFAULT 'v1.0';
ALTER TABLE dash_usuarios ADD COLUMN IF NOT EXISTS precisa_trocar_senha BOOLEAN DEFAULT FALSE;
-- Colocar uma hash genérica pra quem não tinha senha (evitar nulo caso houvesse dados)
UPDATE dash_usuarios SET senha_hash = '' WHERE senha_hash IS NULL;

-- Seed: Criar conta mestre default (senha: AdminColiseu2026!)
INSERT INTO dash_usuarios (tenant_id, email, nome, role, ativo, senha_hash)
VALUES (
    '00000000-0000-0000-0000-000000000000', 
    'admin@coliseu.com.br', 
    'Super Admin', 
    'admin', 
    true, 
    -- bcrypt hash de AdminColiseu2026! 
    '$2b$10$WyhOyq71XTg7APhFkX8TXOR1dXWmPi6WWs4nbeAJk2AMGTCd24.za'
) ON CONFLICT (tenant_id, email) DO NOTHING;

-- Seed: Criar conta para o Tenant do teste (senha: AdminColiseu2026!)
INSERT INTO dash_usuarios (tenant_id, email, nome, role, ativo, senha_hash)
VALUES (
    'ed1d3a98-4c4d-48db-99c0-8751926eb8e5', 
    'cliente@teste.com.br', 
    'Empresa Cliente', 
    'admin', 
    true, 
    '$2b$10$WyhOyq71XTg7APhFkX8TXOR1dXWmPi6WWs4nbeAJk2AMGTCd24.za'
) ON CONFLICT (tenant_id, email) DO UPDATE SET
    nome = EXCLUDED.nome,
    role = EXCLUDED.role,
    ativo = EXCLUDED.ativo,
    senha_hash = EXCLUDED.senha_hash;

-- Correção crítica: garante tenant correto para o usuário de teste
-- (remove duplicados para evitar erro de chave única ao atualizar)
DELETE FROM dash_usuarios 
WHERE email = 'cliente@teste.com.br' 
  AND tenant_id != 'ed1d3a98-4c4d-48db-99c0-8751926eb8e5';


CREATE TABLE IF NOT EXISTS dash_auditoria (
    id SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    usuario_email VARCHAR(200),
    acao VARCHAR(100) NOT NULL,
    tabela VARCHAR(100),
    registro_id INTEGER,
    dados_antigos JSONB,
    dados_novos JSONB,
    ip_address VARCHAR(50),
    created_at TIMESTAMPTZ DEFAULT NOW()
);
