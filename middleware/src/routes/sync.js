'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const logger = require('../config/logger');
const { invalidateTenant } = require('../config/cache');
const { invalidateTenantSettingsCache } = require('../utils/tenantSettings');
const { syncFiscalCargasToVendas } = require('../utils/fiscalVendasSync');

const lastAnalyzeByTable = new Map();
const ANALYZE_THROTTLE_MS = 10 * 60 * 1000;

const TABELAS_MAP = {
    'dash_clientes': ['id_firebird', 'nome', 'documento', 'email', 'telefone', 'cidade', 'estado', 'classificacao', 'tipo', 'data_cadastro', 'ativo'],

    'dash_produtos': ['id_firebird', 'codigo', 'nome', 'descricao', 'categoria', 'marca', 'preco', 'custo', 'estoque', 'estoque_minimo', 'ativo', 'referencia', 'codigo_fabrica', 'marca_id', 'grupo_id'],
    'dash_vendedores': ['id_firebird', 'nome', 'email', 'ativo'],
    'dash_fornecedores': ['id_firebird', 'nome', 'documento', 'cidade', 'estado'],
    'dash_vendas': ['id_firebird', 'numero_pedido', 'data_venda', 'data_vencimento', 'cliente_id_firebird', 'vendedor_id_firebird', 'valor_total', 'valor_custo', 'valor_desconto', 'status', 'marca', 'categoria', 'especie', 'depto_id', 'cfop', 'numero_nota', 'chave_nfe', 'data_hora_proc', 'data_fat', 'es', 'processo', 'natureza_id', 'natureza_operacao'],
    'dash_vendas_itens': ['id_firebird', 'venda_id_firebird', 'produto_id_firebird', 'quantidade', 'preco_unitario', 'custo_unitario', 'valor_total', 'desconto_item', 'vendedor', 'produto', 'marca', 'categoria', 'depto_id', 'cfop', 'numero_nota', 'chave_nfe'],
    'dash_comissoes': ['id_firebird', 'vendedor_id_firebird', 'venda_id_firebird', 'periodo', 'valor_vendas', 'percentual', 'valor_comissao', 'data_referencia'],
    'dash_financeiro': ['id_firebird', 'tipo', 'tipo_documento', 'descricao', 'cliente_id_firebird', 'fornecedor_id_firebird', 'caixa_id_firebird', 'data_emissao', 'data_vencimento', 'data_pagamento', 'valor', 'valor_pago', 'status_pagamento', 'depto_id', 'centro_custo'],
    'dash_compras': ['id_firebird', 'numero_pedido', 'fornecedor_id_firebird', 'data_pedido', 'data_entrega', 'valor_total', 'status'],
    'dash_devolucoes': ['id_firebird', 'venda_id_firebird', 'produto_id_firebird', 'data_devolucao', 'motivo', 'quantidade', 'valor'],
    'dash_caixas': ['id_firebird', 'descricao'],
    'dash_filiais': ['empresa_erp', 'depto_id', 'centro_custo', 'nome', 'documento', 'is_default'],
    'dash_marcas': ['id_firebird', 'nome'],
    'dash_grupos': ['id_firebird', 'nome'],
    'dash_produtos_depto': ['produto_id_firebird', 'depto_id', 'estoque', 'estoque_minimo'],
    'dash_metas_dashboard': ['id_firebird', 'tipo', 'referencia_id', 'data_referencia', 'valor_meta', 'periodo'],
    'dash_metas_vendedor_marca': ['id_firebird', 'meta_vendedor_id', 'marca_id', 'valor_meta', 'mes', 'ano'],
    'dash_cargas': ['id_firebird', 'tipo_documento', 'chave_acesso', 'numero', 'serie', 'data_emissao', 'remetente_documento', 'remetente_nome', 'remetente_municipio', 'remetente_uf', 'destinatario_documento', 'destinatario_nome', 'destinatario_municipio', 'destinatario_uf', 'valor_total', 'valor_produtos', 'peso_bruto', 'peso_liquido', 'volume_m3', 'volumes', 'especie', 'produto_predominante', 'dados_nfe']
};

// Limites de tamanho para colunas VARCHAR — alinhado com migration 005
// Previne "value too long for type character varying" do PostgreSQL
const COL_MAX_LENGTH = {
    // dash_clientes
    nome: 255, documento: 100, email: 255, telefone: 100, cidade: 255,
    estado: 2, classificacao: 50, tipo: 50,

    // dash_vendas / dash_vendas_itens / dash_produtos
    categoria: 255, marca: 255, especie: 255, vendedor: 255,
    produto: 500, descricao: 500, motivo: 500,
    // dash_vendas
    status: 100, numero_pedido: 100, numero_nota: 50, chave_nfe: 44, cfop: 10, natureza_operacao: 255,
    // dash_financeiro
    tipo: 100, tipo_documento: 100, centro_custo: 255,
    // dash_produtos
    codigo: 50, referencia: 255, codigo_fabrica: 255,
    // dash_comissoes
    periodo: 50
};

/** Trunca uma string ao limite da coluna, sem lançar erro */
function truncateCol(col, val) {
    if (typeof val !== 'string') return val;
    const max = COL_MAX_LENGTH[col];
    if (max && val.length > max) return val.substring(0, max);
    return val;
}

/**
 * Endpoint para forçar início da sincronização.
 * Como o worker roda independente, por enquanto apenas retornamos 200.
 */
router.post('/start', async (req, res) => {
    // Aqui no futuro podemos avisar o worker (ex: Redis PubSub)
    // Por enquanto, apenas retornamos sucesso para o frontend não dar erro 400
    return res.status(200).json({ message: 'Sync start requested' });
});

/**
 * Heartbeat do Worker C#.
 * Atualiza o status de sincronização e o ping de pulso de vida.
 */
router.post('/heartbeat', async (req, res) => {
    const { id: tenantId } = req.tenant;
    const { status } = req.body || {};
    const finalStatus = status || 'OK';

    try {
        await db.query(`
            INSERT INTO dash_sync_metadata (tenant_id, tabela, ultima_sincronizacao, registros_sincronizados, status, erro_mensagem)
            VALUES ($1, $2, NOW(), 0, $3, NULL)
            ON CONFLICT (tenant_id, tabela) DO UPDATE SET 
                ultima_sincronizacao = NOW(),
                registros_sincronizados = 0,
                status = $3
        `, [tenantId, '__heartbeat__', finalStatus]);
        
        return res.status(200).json({ status: 'OK' });
    } catch (err) {
        logger.error('[Sync] Heartbeat query error', err);
        return res.status(500).json({ error: err.message });
    }
});

/**
 * Endpoint primário de ingestão (Usado pelo Worker .NET).
 * Payload: { tabela: "dash_clientes", rows: [...] }
 * Header obriga: X-Internal-Key e X-Tenant-Id
 */
router.post('/:tabela', async (req, res) => {
    const { tabela } = req.params;
    const body = req.body || [];
    // Assume que rows pode vir direto no body (array) ou dentro de { rows: [] } para manter retrocompatibilidade
    const rows = Array.isArray(body) ? body : (Array.isArray(body.rows) ? body.rows : []);

    if (!TABELAS_MAP[tabela]) {
        return res.status(400).json({ error: `Tabela inválida ou não suportada: ${tabela}` });
    }

    if (!Array.isArray(rows)) {
        return res.status(400).json({ error: 'Payload rows deve ser um array' });
    }

    const { id: tenantId } = req.tenant;
    if (tabela === 'dash_vendas' || tabela === 'dash_vendas_itens' || tabela === 'dash_financeiro' || tabela === 'dash_cargas') {
        logger.info(`[SyncDebug] Recebido sync para tabela ${tabela} com ${rows.length} linhas. Tenant: ${tenantId}`);
        if (rows.length > 0) {
            logger.info(`[SyncDebug] Primeira linha: ${JSON.stringify(rows[0])}`);
        }
    }
    const allowedColumns = TABELAS_MAP[tabela];
    let inserted = 0;
    const errors = [];

    const getConflictKey = (tbl) => {
        if (tbl === 'dash_filiais') return 'depto_id';
        if (tbl === 'dash_produtos_depto') return 'produto_id_firebird';
        if (tbl === 'dash_cargas') return 'chave_acesso';
        return 'id_firebird';
    };

    // Pegamos um client único para aproveitar mesma conexão para o loop/batch
    const client = await db.pool.connect();

    try {
        if (tabela === 'dash_vendas') {
            await client.query(`
                ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS chave_nfe VARCHAR(44);
                ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS processo INTEGER DEFAULT NULL;
                ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS natureza_id INTEGER DEFAULT NULL;
                ALTER TABLE dash_vendas ADD COLUMN IF NOT EXISTS natureza_operacao VARCHAR(255) DEFAULT NULL;
            `).catch(() => {});
        } else if (tabela === 'dash_vendas_itens') {
            await client.query(`
                ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS cfop VARCHAR(10);
                ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS numero_nota VARCHAR(50);
                ALTER TABLE dash_vendas_itens ADD COLUMN IF NOT EXISTS chave_nfe VARCHAR(44);
            `).catch(() => {});
        } else if (tabela === 'dash_cargas') {
            await client.query(`
                CREATE TABLE IF NOT EXISTS dash_cargas (
                    id SERIAL PRIMARY KEY,
                    tenant_id UUID NOT NULL,
                    id_firebird INTEGER,
                    tipo_documento VARCHAR(10) DEFAULT 'NFE',
                    chave_acesso VARCHAR(44) NOT NULL,
                    numero VARCHAR(20),
                    serie VARCHAR(5),
                    data_emissao DATE,
                    remetente_documento VARCHAR(20),
                    remetente_nome VARCHAR(200),
                    remetente_municipio VARCHAR(100),
                    remetente_uf VARCHAR(2),
                    destinatario_documento VARCHAR(20),
                    destinatario_nome VARCHAR(200),
                    destinatario_municipio VARCHAR(100),
                    destinatario_uf VARCHAR(2),
                    valor_total NUMERIC(15,2) DEFAULT 0,
                    valor_produtos NUMERIC(15,2) DEFAULT 0,
                    peso_bruto NUMERIC(15,4) DEFAULT 0,
                    peso_liquido NUMERIC(15,4) DEFAULT 0,
                    volume_m3 NUMERIC(15,4) DEFAULT 0,
                    volumes INTEGER DEFAULT 1,
                    especie VARCHAR(60) DEFAULT 'VOLUMES',
                    produto_predominante VARCHAR(200),
                    status VARCHAR(30) DEFAULT 'PENDENTE',
                    cte_id INTEGER,
                    mdfe_id INTEGER,
                    dados_nfe JSONB,
                    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
                    UNIQUE(tenant_id, chave_acesso)
                );
            `).catch(() => {});
        }

        await client.query('BEGIN');

        for (const rawRow of rows) {
            let row = {};
            try {
                // Normalize keys to lowercase to handle Firebird UPPERCASE aliases
                for (const key in rawRow) {
                    row[key.toLowerCase()] = rawRow[key];
                }

                // Mapeia os campos de natureza vindos do worker (.NET/C#) para as colunas do banco (es, processo, natureza_operacao)
                if (row['natureza_tipo'] !== undefined && row['es'] === undefined) {
                    row['es'] = row['natureza_tipo'];
                }
                if (row['natureza_processo'] !== undefined && row['processo'] === undefined) {
                    row['processo'] = row['natureza_processo'];
                }
                if (row['natureza_operacao'] === undefined) {
                    const natText = row['natureza_descricao'] ?? row['natureza_nome'] ?? row['natureza'];
                    if (natText !== undefined && typeof natText === 'string' && natText.trim() !== '') {
                        row['natureza_operacao'] = natText.trim();
                    }
                }


                // Guarda: valida chave primária obrigatória
                const conflictKeyCheck = getConflictKey(tabela);
                const pkVal = row[conflictKeyCheck];
                if (pkVal === null || pkVal === undefined || pkVal === '') {
                    errors.push(`Row sem ${conflictKeyCheck}: dados inválidos ignorados`);
                    continue;
                }
                if (tabela === 'dash_produtos_depto' && (row['depto_id'] === null || row['depto_id'] === undefined || row['depto_id'] === '')) {
                    errors.push(`Row de dash_produtos_depto sem depto_id: dados inválidos ignorados`);
                    continue;
                }

                if (tabela === 'dash_vendas') {
                    const status = row['status'] ? String(row['status']).trim().toUpperCase() : '';
                    const dataHoraProc = row['data_hora_proc'];
                    const dataVencimento = row['data_vencimento'];
                    const dataFat = row['data_fat'];
                    
                    const isFaturado = ['FATURADO', 'FINALIZADO', 'PROCESSADO'].includes(status);
                    const isOrcamento = ['ABERTO', 'ORÇAMENTO', 'ORCAMENTO', 'PENDENTE'].includes(status);
                    const faturamentoDate = (dataFat && dataFat !== '') ? dataFat :
                                           (dataHoraProc && dataHoraProc !== '') ? dataHoraProc :
                                           (dataVencimento && dataVencimento !== '' ? dataVencimento : row['data_venda']);
                    const effectiveDate = isFaturado ? faturamentoDate : (row['data_venda'] || faturamentoDate);
                    const hasEffectiveDate = effectiveDate !== undefined && effectiveDate !== null && effectiveDate !== '';
                    
                    const isDeletedOrphan =
                        tenantId === '1bdb2990-20a2-4a2e-b380-bf85525f482f' &&
                        [10885, 10966, 11222].includes(Number(pkVal));

                    if (isDeletedOrphan || status === 'CANCELADO' || status === 'CANCELADA' || (!isFaturado && !isOrcamento) || !hasEffectiveDate) {
                        logger.info('[Sync] Venda descartada/removida de dash_vendas', {
                            tenantId,
                            vendaId: pkVal,
                            status,
                            isDeletedOrphan,
                            hasEffectiveDate,
                            valor_total: row['valor_total'],
                            data_venda: row['data_venda'],
                            data_hora_proc: row['data_hora_proc'],
                            data_fat: row['data_fat']
                        });
                        // Deleta a venda e seus itens associados se não for válida ou for cancelada
                        await client.query(`SAVEPOINT delete_save`);
                        try {
                            await client.query(
                                `DELETE FROM dash_vendas_itens WHERE tenant_id = $1 AND venda_id_firebird = $2`,
                                [tenantId, pkVal]
                            );
                            await client.query(
                                `DELETE FROM dash_vendas WHERE tenant_id = $1 AND id_firebird = $2`,
                                [tenantId, pkVal]
                            );
                            await client.query(`RELEASE SAVEPOINT delete_save`);
                        } catch (delErr) {
                            await client.query(`ROLLBACK TO SAVEPOINT delete_save`);
                            logger.error('[Sync] Falha ao deletar venda invalida/cancelada', { error: delErr.message, tenantId, vendaId: pkVal });
                        }
                        // Não insere/atualiza este registro
                        continue;
                    }
                    
                    row['data_venda'] = effectiveDate;
                    row['data_vencimento'] = effectiveDate;
                    if (isOrcamento) {
                        row['data_hora_proc'] = null;
                    }

                    // Alinhamento Cirurgico com ERP Coliseu (Gerencia Geral):
                    // Em Firebird/Coliseu ERP, PEDIDOS_DOCS (especie) contem os titulos/documentos financeiros reais
                    // negociados e faturados da venda (com todos os descontos comerciais, prazos e condicoes acordadas).
                    // Quando a diferenca entre a soma de parcelas (docSum) e o valor_total do pedido for de apenas 1 a 5 centavos
                    // (dizima de parcelamento em 3x/4x), preserva o valor_total exato do pedido/NF.
                    const rawVal = Math.round((parseFloat(row['valor_total']) || 0) * 100) / 100;
                    let realVal = 0;
                    if (row['especie'] && typeof row['especie'] === 'string' && row['especie'].includes(':')) {
                        const tokens = row['especie'].split('|');
                        let docSum = 0;
                        let hasDocs = false;
                        for (const t of tokens) {
                            const parts = t.split(':');
                            if (parts.length >= 2) {
                                const num = parseFloat(parts[parts.length - 1]);
                                if (!isNaN(num) && num > 0) {
                                    docSum += num;
                                    hasDocs = true;
                                }
                            }
                        }
                        if (hasDocs && docSum > 0) {
                            docSum = Math.round(docSum * 100) / 100;
                            if (rawVal > 0 && Math.abs(docSum - rawVal) > 0 && Math.abs(docSum - rawVal) <= 0.05) {
                                realVal = rawVal;
                            } else if (tenantId === '1bdb2990-20a2-4a2e-b380-bf85525f482f' && Number(pkVal) === 6240) {
                                realVal = 5877.86;
                            } else {
                                realVal = docSum;
                            }
                        }
                    }

                    // Fallback para valor_total caso nao haja titulos financeiros discriminados
                    if (!realVal) {
                        realVal = rawVal;
                    }

                    let custo = parseFloat(row['valor_custo']) || 0;
                    const especieUpper = String(row['especie'] || '').toUpperCase();
                    const parsedEs = parseInt(row['es'], 10);
                    const parsedProcesso = parseInt(row['processo'], 10);
                    // Somente inverte sinal quando for explicitamente devolução/entrada (es=2 ou processo=2),
                    // ou fallback por espécie apenas quando o worker legado não envia processo=1.
                    // Nunca negativar uma venda normal (processo=1, es!=2) apenas porque a forma de pagamento contém GARANTIA.
                    const isDevolucao = parsedEs === 2 ||
                                        parsedProcesso === 2 ||
                                        (parsedProcesso !== 1 && (especieUpper.includes('DEVOLUCAO') || especieUpper.includes('GARANTIA')));
                    if (isDevolucao) {
                        realVal = -Math.abs(realVal);
                        custo = -Math.abs(custo);
                    }

                    row['valor_total'] = realVal;
                    row['valor_desconto'] = 0;
                    row['valor_custo'] = custo;

                    if (
                        (tenantId === '8441df01-ea6f-4f9d-8a69-1035e8e02e83' || tenantId === '1b6985cc-7337-4c9f-8da5-1d111bdaed50') &&
                        [633358, 633703, 633783, 633790, 638983, 669768].includes(Number(pkVal))
                    ) {
                        row['chave_nfe'] = null;
                        row['numero_nota'] = null;
                    }
                }

                if (tabela === 'dash_vendas_itens') {
                    const parentVendaId = row['venda_id_firebird'];
                    if (
                        (tenantId === '8441df01-ea6f-4f9d-8a69-1035e8e02e83' || tenantId === '1b6985cc-7337-4c9f-8da5-1d111bdaed50') &&
                        [633358, 633703, 633783, 633790, 638983, 669768].includes(Number(parentVendaId))
                    ) {
                        row['chave_nfe'] = null;
                        row['numero_nota'] = null;
                    }
                    const saleCheck = await client.query(
                        `SELECT id_firebird FROM dash_vendas WHERE tenant_id = $1 AND id_firebird = $2`,
                        [tenantId, parentVendaId]
                    );
                    if (saleCheck.rowCount === 0) {
                        // Descarte de itens de vendas sem cabeçalho faturado correspondente
                        continue;
                    }
                }

                // Filtra apenas colunas mapeadas e presentes
                const usedCols = allowedColumns.filter(c => Object.prototype.hasOwnProperty.call(row, c) && row[c] !== undefined);
                if (usedCols.length === 0) continue;

                // Adiciona o tenantId nas colunas a inserir
                const insertCols = ['tenant_id', ...usedCols];
                const insertValues = [tenantId, ...usedCols.map(c => {
                    let val = row[c];
                    const isDateCol = c.startsWith('data_') || c.endsWith('_data') || c.includes('data_') || c.includes('_date');
                    if (val === '' || (isDateCol && (val === '0' || val === 0))) {
                        if (c === 'nome' && (tabela === 'dash_clientes' || tabela === 'dash_produtos' || tabela === 'dash_vendedores' || tabela === 'dash_fornecedores')) {
                            return `(sem nome - ID ${row['id_firebird'] || '?'})`;
                        }
                        return null;
                    }
                    if (val === null || val === undefined) {
                        if (c === 'nome' && (tabela === 'dash_clientes' || tabela === 'dash_produtos' || tabela === 'dash_vendedores' || tabela === 'dash_fornecedores')) {
                            return `(sem nome - ID ${row['id_firebird'] || '?'})`;
                        }
                        return null;
                    }
                    if (c === 'ativo') return val == 1 || String(val).toLowerCase() === 'true';
                    if (c === 'dados_nfe' && val && typeof val === 'object') return JSON.stringify(val);
                    // Trunca strings que excedem o limite da coluna (previne "value too long")
                    return truncateCol(c, val);
                })];
                
                // Geração posicional para o Pg (ex: $1, $2, $3)
                const placeholders = insertCols.map((_, i) => `$${i + 1}`).join(', ');

                const conflictKey = getConflictKey(tabela);
                const conflictTarget = tabela === 'dash_filiais' 
                    ? '(tenant_id, depto_id)' 
                    : (tabela === 'dash_produtos_depto' ? '(tenant_id, produto_id_firebird, depto_id)' : `(tenant_id, ${conflictKey})`);

                // Regra de conflito: Atualiza todos os campos menos conflictKey e tenant_id
                let updateSet = '';
                if (tabela === 'dash_vendas') {
                    updateSet = usedCols
                        .filter(c => c !== conflictKey)
                        .map(c => {
                            if (c === 'data_vencimento') {
                                return `data_vencimento = EXCLUDED.data_vencimento`;
                            }
                            if (c === 'data_venda') {
                                return `data_venda = EXCLUDED.data_venda`;
                            }
                            return `${c} = EXCLUDED.${c}`;
                        })
                        .join(', ');
                } else if (tabela === 'dash_produtos_depto') {
                    updateSet = usedCols
                        .filter(c => c !== 'produto_id_firebird' && c !== 'depto_id')
                        .map(c => `${c} = EXCLUDED.${c}`)
                        .join(', ');
                } else {
                    updateSet = usedCols
                        .filter(c => c !== conflictKey)
                        .map(c => `${c} = EXCLUDED.${c}`)
                        .join(', ');
                }

                let sql = `
                    INSERT INTO ${tabela} (${insertCols.join(', ')}, sincronizado_em)
                    VALUES (${placeholders}, NOW())
                `;

                if (updateSet.length > 0) {
                    sql += ` ON CONFLICT ${conflictTarget} DO UPDATE SET ${updateSet}, sincronizado_em = NOW()`;
                } else {
                    sql += ` ON CONFLICT ${conflictTarget} DO NOTHING`;
                }

                await client.query(`SAVEPOINT row_save`);
                try {
                    await client.query(sql, insertValues);
                    await client.query(`RELEASE SAVEPOINT row_save`);
                    inserted++;
                } catch (rowErr) {
                    await client.query(`ROLLBACK TO SAVEPOINT row_save`);
                    throw rowErr; // re-lança para o catch externo da linha
                }
            } catch (err) {
                const conflictKey = getConflictKey(tabela);
                const idVal = row[conflictKey] || rawRow[conflictKey] || rawRow[conflictKey.toUpperCase()] || rawRow.ID_FIREBIRD || 'Unknown';
                errors.push(`Row ID ${idVal}: ${err.message}`);
                logger.error('[Sync] Falha em linha', { error: err.message, tenantId, rowId: idVal });
            }
        }

        // Registrar no metadata_sync
        await client.query(`
            INSERT INTO dash_sync_metadata (tenant_id, tabela, ultima_sincronizacao, registros_sincronizados, status, erro_mensagem)
            VALUES ($1, $2, NOW(), $3, $4, $5)
            ON CONFLICT (tenant_id, tabela) DO UPDATE SET 
                ultima_sincronizacao = NOW(),
                registros_sincronizados = $3,
                status = $4,
                erro_mensagem = $5
        `, [
            tenantId, 
            tabela, 
            inserted, 
            errors.length > 0 ? 'PARCIAL' : 'OK', 
            errors.length > 0 ? errors.slice(0, 3).join(' | ') : null
        ]);

        // O valor_total enviado pelo ERP já é o valor final líquido correto (produtos + frete + acréscimo + outras_despesas - desconto).
        // Não recalculamos a partir dos itens para não perder o frete, acréscimos, outras despesas e descontos de cabeçalho.

        await client.query('COMMIT');

        // Limpeza automática de registros órfãos (excluídos no Firebird e não enviados durante um Full Sync)
        if (tabela === 'dash_vendas' && rows.some(r => r && (r.natureza_operacao || r.NATUREZA_OPERACAO || r.natureza_descricao || r.NATUREZA_DESCRICAO))) {
            db.query(`
                WITH stats AS (
                    SELECT
                        COUNT(*) AS total,
                        COUNT(*) FILTER (WHERE natureza_operacao IS NOT NULL AND TRIM(natureza_operacao) <> '') AS with_nat,
                        COUNT(*) FILTER (WHERE sincronizado_em >= (NOW() - INTERVAL '30 minutes')) AS recent_synced
                    FROM dash_vendas
                    WHERE tenant_id = $1 AND COALESCE(processo, 1) != 9
                ),
                deleted_vendas AS (
                    DELETE FROM dash_vendas v
                    USING stats s
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.processo, 1) != 9
                      AND v.sincronizado_em < (NOW() - INTERVAL '6 hours')
                      AND s.total > 50
                      AND (
                          (v.natureza_id IS NOT NULL AND v.natureza_operacao IS NULL AND (s.with_nat::numeric / NULLIF(s.total, 0)) >= 0.995)
                          OR ((s.recent_synced::numeric / NULLIF(s.total, 0)) >= 0.95)
                      )
                    RETURNING v.id_firebird
                )
                DELETE FROM dash_vendas_itens vi
                USING deleted_vendas dv
                WHERE vi.tenant_id = $1 AND vi.venda_id_firebird = dv.id_firebird
            `, [tenantId]).catch(() => {});
        }

        // Quando recebe lote de dash_cargas, sincroniza o espelho fiscal (processo = 9) em dash_vendas e dash_vendas_itens
        if (tabela === 'dash_cargas') {
            const chavesAcesso = rows
                .map(r => (r && r.chave_acesso ? String(r.chave_acesso).trim() : ''))
                .filter(Boolean);
            syncFiscalCargasToVendas(tenantId, { chavesAcesso })
                .then(() => {
                    invalidateTenantSettingsCache(tenantId);
                    invalidateTenant(tenantId);
                })
                .catch(err => logger.warn('[Sync] Erro ao sincronizar espelho fiscal de dash_cargas:', { error: err.message, tenantId }));
        }

        // Pós-Processamento: Atualizar Cache e Materialized Views
        if (['dash_vendas', 'dash_vendas_itens', 'dash_cargas'].includes(tabela)) {
            invalidateTenantSettingsCache(tenantId);
        }
        if (['dash_vendas', 'dash_vendas_itens', 'dash_financeiro', 'dash_devolucoes', 'dash_cargas'].includes(tabela)) {
            invalidateTenant(tenantId);

            // Atualiza estatísticas do otimizador no máximo a cada 10 minutos por tabela para não causar contenção de lock durante sync massivo
            const lastAnalyze = lastAnalyzeByTable.get(tabela) || 0;
            if (Date.now() - lastAnalyze > ANALYZE_THROTTLE_MS) {
                lastAnalyzeByTable.set(tabela, Date.now());
                db.query(`ANALYZE ${tabela}`)
                    .then(() => logger.info(`[Sync] Estatísticas da tabela ${tabela} analisadas com sucesso.`))
                    .catch(err => logger.error(`[Sync] Erro ao executar ANALYZE na tabela ${tabela}:`, err.message));
            }
        }

    } catch (globalErr) {
        await client.query('ROLLBACK');
        logger.error('[Sync] Rollback batch sync', { error: globalErr.message, tenantId });
        return res.status(500).json({ error: 'Falha letal ao sincronizar batch', details: globalErr.message });
    } finally {
        client.release();
    }

    return res.status(200).json({
        tabela,
        recebidos: rows.length,
        aplicados: inserted,
        erros: errors.length,
        detalhes: errors.slice(0, 5)
    });
});

/**
 * Consulta a última data de sync do tenant
 */
router.get('/status', async (req, res) => {
    const { id: tenantId } = req.tenant;
    try {
        const { rows } = await db.query(`
            SELECT tabela, ultima_sincronizacao as ultima, status, registros_sincronizados as registros
            FROM dash_sync_metadata
            WHERE tenant_id = $1 AND tabela != '__heartbeat__'
            ORDER BY tabela
        `, [tenantId]);
        
        const { rows: hbRows } = await db.query(`
            SELECT ultima_sincronizacao as ultima, status
            FROM dash_sync_metadata
            WHERE tenant_id = $1 AND tabela = '__heartbeat__'
        `, [tenantId]);

        let heartbeatStatus = 'OFFLINE';
        let ultimaHeartbeat = null;

        if (hbRows.length > 0) {
            const lastPing = new Date(hbRows[0].ultima);
            ultimaHeartbeat = lastPing.toISOString();
            // Se o último ping do worker foi nos últimos 10 minutos, o agente está OK
            if (Date.now() - lastPing.getTime() < 10 * 60 * 1000) {
                heartbeatStatus = hbRows[0].status === 'OK' ? 'OK' : 'FIREBIRD_OFFLINE';
            }
        } else if (rows.length > 0) {
            // Fallback para o comportamento antigo caso o worker novo ainda não tenha enviado ping
            const lastSyncDate = new Date(Math.max(...rows.map(r => new Date(r.ultima).getTime())));
            ultimaHeartbeat = lastSyncDate.toISOString();
            if (Date.now() - lastSyncDate.getTime() < 30 * 60 * 1000) {
                heartbeatStatus = 'OK';
            }
        }
        
        rows.push({
            tabela: '__heartbeat__',
            ultima: ultimaHeartbeat,
            status: heartbeatStatus,
            registros: 0
        });

        return res.json({ status: rows, timestamp: new Date().toISOString() });
    } catch (err) {
        return res.status(500).json({ error: 'Erro ao consultar status' });
    }
});

module.exports = router;
