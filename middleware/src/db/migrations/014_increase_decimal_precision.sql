-- Migration 014: Preserva 4+ casas decimais em quantidades (m³, kg, L) e custos/preços unitários
-- No PostgreSQL 9.2+/16, alterar NUMERIC(p,s) -> NUMERIC (sem typmod) é metadata-only (instantâneo, sem table rewrite).
DO $$
BEGIN
    SET LOCAL lock_timeout = '5s';

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'dash_produtos' AND column_name = 'estoque' AND numeric_scale IS NOT NULL AND numeric_scale < 4
    ) THEN
        ALTER TABLE dash_produtos
            ALTER COLUMN estoque TYPE NUMERIC,
            ALTER COLUMN estoque_minimo TYPE NUMERIC,
            ALTER COLUMN custo TYPE NUMERIC,
            ALTER COLUMN preco TYPE NUMERIC;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'dash_produtos_depto' AND column_name = 'estoque' AND numeric_scale IS NOT NULL AND numeric_scale < 4
    ) THEN
        ALTER TABLE dash_produtos_depto
            ALTER COLUMN estoque TYPE NUMERIC,
            ALTER COLUMN estoque_minimo TYPE NUMERIC;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'dash_vendas_itens' AND column_name = 'quantidade' AND numeric_scale IS NOT NULL AND numeric_scale < 4
    ) THEN
        ALTER TABLE dash_vendas_itens
            ALTER COLUMN quantidade TYPE NUMERIC,
            ALTER COLUMN custo_unitario TYPE NUMERIC,
            ALTER COLUMN preco_unitario TYPE NUMERIC;
    END IF;
END $$;
