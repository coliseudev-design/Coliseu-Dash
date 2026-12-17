-- Migration 014: Preserva data original de emissao (PEDIDOS.DATA_HORA) em dash_vendas
-- Permite separar Total Emitido (Data de Emissao) de Total Faturado (Data de Faturamento)
-- Nota: a coluna data_emissao e garantida no bootstrap (postgres.js) antes desta migracao,
-- evitando AccessExclusiveLock prolongado em dash_vendas durante backfill.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'dash_vendas' AND column_name = 'data_emissao'
    ) THEN
        ALTER TABLE dash_vendas ADD COLUMN data_emissao TIMESTAMPTZ DEFAULT NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_dash_comissoes_venda
    ON dash_comissoes(tenant_id, venda_id_firebird);

CREATE INDEX IF NOT EXISTS idx_dash_vendas_emissao
    ON dash_vendas(tenant_id, data_emissao);

-- Backfill historico por tenant (2024+): recupera data real de emissao a partir de dash_comissoes.data_referencia
DO $$
DECLARE
    t_id UUID;
BEGIN
    PERFORM set_config('statement_timeout', '0', true);
    FOR t_id IN SELECT DISTINCT tenant_id FROM dash_comissoes WHERE data_referencia >= '2024-01-01' LOOP
        WITH em AS (
            SELECT venda_id_firebird, MIN(data_referencia) AS data_emissao
            FROM dash_comissoes
            WHERE tenant_id = t_id
              AND venda_id_firebird IS NOT NULL
              AND data_referencia >= '2023-10-01'
            GROUP BY venda_id_firebird
        )
        UPDATE dash_vendas v
        SET data_emissao = em.data_emissao
        FROM em
        WHERE v.tenant_id = t_id
          AND v.id_firebird = em.venda_id_firebird
          AND v.data_emissao IS NULL
          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= '2024-01-01';
    END LOOP;
END $$;
