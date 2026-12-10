-- Migration 012: Módulo Completo de Metas, Promotoras, Grupos de Produtos e Regras de Marcas & Metas

-- 1. Suporte a perfil Promotora em dash_usuarios
ALTER TABLE dash_usuarios ADD COLUMN IF NOT EXISTS is_promotora BOOLEAN DEFAULT FALSE;

-- 1b. Suporte a regras_marcas_metas em dash_configuracoes_tenant
CREATE TABLE IF NOT EXISTS dash_configuracoes_tenant (
    tenant_id UUID PRIMARY KEY,
    somente_vendas_com_nf BOOLEAN NOT NULL DEFAULT FALSE,
    cfops_faturamento JSONB DEFAULT NULL,
    regras_marcas_metas JSONB DEFAULT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    updated_by VARCHAR(200)
);
ALTER TABLE dash_configuracoes_tenant ADD COLUMN IF NOT EXISTS cfops_faturamento JSONB DEFAULT NULL;
ALTER TABLE dash_configuracoes_tenant ADD COLUMN IF NOT EXISTS regras_marcas_metas JSONB DEFAULT NULL;

-- 2. Metas principais (Loja, Vendedor, Marca) por competência mensal
CREATE TABLE IF NOT EXISTS dash_metas_dashboard (
    id              SERIAL PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    id_firebird     INTEGER,
    tipo            VARCHAR(100) NOT NULL, -- 'loja_fat'|'loja_ped'|'loja_tkt'|'vendedor_fat'|'vendedor_ped'|'vendedor_tkt'|'marca_fat'|'marca_ped'|'marca_tkt'
    referencia_id   INTEGER NOT NULL,      -- id_firebird da loja/vendedor/marca
    data_referencia TIMESTAMPTZ NOT NULL,  -- sempre YYYY-MM-01
    valor_meta      DECIMAL(15,2) NOT NULL DEFAULT 0,
    periodo         VARCHAR(20) DEFAULT 'mensal',
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, tipo, referencia_id, data_referencia)
);
CREATE INDEX IF NOT EXISTS idx_metas_dash_tenant_tipo_ref
    ON dash_metas_dashboard (tenant_id, tipo, referencia_id, data_referencia);

-- 3. Desdobramento da meta do vendedor por marca
CREATE TABLE IF NOT EXISTS dash_metas_vendedor_marca (
    id               SERIAL PRIMARY KEY,
    tenant_id        UUID NOT NULL,
    id_firebird      INTEGER,
    meta_vendedor_id INTEGER NOT NULL,     -- vincula a dash_metas_dashboard.id (ou id_firebird legado)
    marca_id         INTEGER NOT NULL,     -- dash_marcas.id_firebird
    valor_meta       DECIMAL(15,2) NOT NULL DEFAULT 0,
    mes              INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
    ano              INTEGER NOT NULL,
    sincronizado_em  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, meta_vendedor_id, marca_id, mes, ano)
);
CREATE INDEX IF NOT EXISTS idx_metas_vm_tenant_ano_mes
    ON dash_metas_vendedor_marca (tenant_id, ano, mes, marca_id);

-- 4. Grupos customizados de produtos/marcas (para metas de Promotoras ou campanhas)
CREATE TABLE IF NOT EXISTS dash_metas_grupos_produtos (
    id        SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    nome      VARCHAR(255) NOT NULL,
    criado_em TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_metas_gp_tenant
    ON dash_metas_grupos_produtos (tenant_id);

CREATE TABLE IF NOT EXISTS dash_metas_grupos_produtos_itens (
    id                  SERIAL PRIMARY KEY,
    tenant_id           UUID NOT NULL,
    grupo_id            INTEGER NOT NULL REFERENCES dash_metas_grupos_produtos(id) ON DELETE CASCADE,
    marca_id            INTEGER,
    produto_id_firebird VARCHAR(64)
);
CREATE INDEX IF NOT EXISTS idx_metas_gp_itens_grupo
    ON dash_metas_grupos_produtos_itens (tenant_id, grupo_id);

-- 5. Metas de Promotora (por marca individual OU por grupo de produtos)
CREATE TABLE IF NOT EXISTS dash_metas_promotora (
    id              SERIAL PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    id_firebird     INTEGER,
    promotora_id    INTEGER NOT NULL,      -- dash_usuarios.id (is_promotora = true)
    marca_id        INTEGER DEFAULT 0,
    grupo_id        INTEGER REFERENCES dash_metas_grupos_produtos(id) ON DELETE CASCADE,
    valor_meta      DECIMAL(15,2) NOT NULL DEFAULT 0,
    mes             INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
    ano             INTEGER NOT NULL,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_metas_prom_tenant_ano_mes
    ON dash_metas_promotora (tenant_id, promotora_id, ano, mes);

-- 6. Vínculo direto Usuário ↔ Marcas (Isolamento RLS de Promotora)
CREATE TABLE IF NOT EXISTS dash_usuario_marcas (
    id         SERIAL PRIMARY KEY,
    usuario_id INTEGER NOT NULL REFERENCES dash_usuarios(id) ON DELETE CASCADE,
    marca_id   INTEGER NOT NULL,
    tenant_id  UUID NOT NULL,
    criado_em  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (usuario_id, marca_id)
);
CREATE INDEX IF NOT EXISTS idx_usuario_marcas_tenant_user
    ON dash_usuario_marcas (tenant_id, usuario_id);

-- 7. Controle independente de visibilidade de vendedores nas estatísticas/metas (preservado entre syncs Firebird)
ALTER TABLE dash_vendedores ADD COLUMN IF NOT EXISTS ativo_dashboard BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS idx_dash_vendedores_ativo_dash
    ON dash_vendedores (tenant_id, ativo, ativo_dashboard);
