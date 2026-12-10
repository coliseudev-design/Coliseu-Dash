'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const logger = require('../config/logger');

/**
 * Helper: constrói o fragmento SQL de filtro de departamento.
 * Retorna { clause, params } para injeção segura nas queries.
 *
 * @param {string|number|null} deptoId  - valor de req.query.depto_id
 * @param {number} nextParamIndex       - índice do próximo $N disponível
 * @param {string} alias                - alias da tabela (ex: 'v', 'f', 'c')
 * @returns {{ clause: string, params: any[] }}
 */
function buildDeptoFilter(deptoId, nextParamIndex, alias = 'v') {
    if (!deptoId || deptoId === 'todas' || deptoId === 'all') {
        return { clause: '', params: [] };
    }
    const num = parseInt(deptoId, 10);
    if (isNaN(num)) return { clause: '', params: [] };
    return {
        clause: ` AND ${alias}.depto_id = $${nextParamIndex}`,
        params: [num]
    };
}

function buildCentroCustoFilter(centroCustoId, nextParamIndex, alias = 'f') {
    if (!centroCustoId || centroCustoId === 'todas' || centroCustoId === 'all') {
        return { clause: '', params: [] };
    }
    const num = parseInt(centroCustoId, 10);
    if (isNaN(num)) return { clause: '', params: [] };
    return {
        clause: ` AND COALESCE(${alias}.centro_custo, ${alias}.depto_id) = $${nextParamIndex}`,
        params: [num]
    };
}

function buildVendedorFilter(vendedorId, nextParamIndex, alias = 'v', allowedSellers = null) {
    if (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && vendedorId !== 'TODOS') {
        const num = parseInt(vendedorId, 10);
        if (isNaN(num)) return { clause: ' AND 1=0', params: [] };

        if (allowedSellers !== null && allowedSellers !== undefined) {
            const isAllowed = allowedSellers.map(id => Number(id)).includes(num);
            if (!isAllowed) {
                return { clause: ' AND 1=0', params: [] };
            }
        }
        return {
            clause: ` AND ${alias}.vendedor_id_firebird = $${nextParamIndex}`,
            params: [num]
        };
    }

    if (allowedSellers !== null && allowedSellers !== undefined) {
        if (allowedSellers.length === 0) {
            return { clause: ' AND 1=0', params: [] };
        }
        return {
            clause: ` AND ${alias}.vendedor_id_firebird = ANY($${nextParamIndex})`,
            params: [allowedSellers]
        };
    }

    return { clause: '', params: [] };
}

function buildCidadeFilter(cidade, nextParamIndex, alias = 'c') {
    if (!cidade || cidade === 'todas' || cidade === 'all' || cidade === 'TODOS') {
        return { clause: '', params: [] };
    }
    return {
        clause: ` AND UPPER(TRIM(${alias}.cidade)) = UPPER(TRIM($${nextParamIndex}))`,
        params: [cidade]
    };
}

function buildGrupoFilter(grupo, nextParamIndex, itemAlias = 'vi', prodAlias = 'p') {
    if (!grupo || grupo === 'todas' || grupo === 'all' || grupo === 'TODOS') {
        return { clause: '', params: [] };
    }
    if (grupo === 'Sem Grupo' || grupo === 'S/ GRUPO') {
        return {
            clause: ` AND (UPPER(TRIM(COALESCE(NULLIF(TRIM(${itemAlias}.categoria), ''), NULLIF(TRIM(${prodAlias}.categoria), ''), 'S/ GRUPO'))) = 'S/ GRUPO')`,
            params: []
        };
    }
    return {
        clause: ` AND UPPER(TRIM(COALESCE(NULLIF(TRIM(${itemAlias}.categoria), ''), NULLIF(TRIM(${prodAlias}.categoria), ''), 'S/ GRUPO'))) = UPPER(TRIM($${nextParamIndex}))`,
        params: [grupo]
    };
}

function buildMarcaFilter(marca, nextParamIndex, itemAlias = 'vi', prodAlias = 'p') {
    if (!marca || marca === 'todas' || marca === 'all' || marca === 'TODOS') {
        return { clause: '', params: [] };
    }
    if (marca === 'Sem Marca' || marca === 'S/ MARCA') {
        return {
            clause: ` AND (UPPER(TRIM(COALESCE(NULLIF(TRIM(${itemAlias}.marca), ''), NULLIF(TRIM(${prodAlias}.marca), ''), 'S/ MARCA'))) = 'S/ MARCA')`,
            params: []
        };
    }
    return {
        clause: ` AND UPPER(TRIM(COALESCE(NULLIF(TRIM(${itemAlias}.marca), ''), NULLIF(TRIM(${prodAlias}.marca), ''), 'S/ MARCA'))) = UPPER(TRIM($${nextParamIndex}))`,
        params: [marca]
    };
}

// ----------------------------------------------------------------
// GET /api/filiais  →  Lista filiais do tenant (com cache de 5 min)
// ----------------------------------------------------------------
const filiaisSyncCache = new Map();
const FILIAIS_SYNC_TTL_MS = 5 * 60 * 1000;

router.get('/', async (req, res, next) => {
    const tenantId = req.tenant?.id;
    if (!tenantId) return res.status(401).json({ error: 'Tenant não autenticado.' });

    try {
        let syncDebugInfo = null;
        const cachedSync = filiaisSyncCache.get(tenantId);
        const shouldSyncIdentity = !cachedSync || cachedSync.expiresAt <= Date.now();

        // 1) Sincroniza filiais do Identity Server no máximo a cada 5 minutos por tenant
        if (shouldSyncIdentity) {
            try {
                const config = require('../config/env');
                const identityUrl = config.security?.identityApiUrl || process.env.IDENTITY_API_URL || 'https://adminlicencas.coliseusistemas.com.br';
                const internalKey = config.security?.identityInternalKey || process.env.IDENTITY_INTERNAL_KEY || 'Coliseu2026!IdentitySuperSecretKeyOauth20';

                const resp = await fetch(`${identityUrl}/internal/companies/${tenantId}/branches`, {
                    headers: { 'x-internal-api-key': internalKey },
                    signal: AbortSignal.timeout(2500),
                });

                if (resp.ok) {
                    const branches = await resp.json();
                    const validBranches = branches.filter(b => b.erpDeptoPadrao != null);
                    
                    for (const b of validBranches) {
                        await db.query(
                            `INSERT INTO dash_filiais (tenant_id, empresa_erp, depto_id, centro_custo, nome, documento, is_default, ativo, sincronizado_em)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,true,NOW())
                             ON CONFLICT (tenant_id, depto_id) DO UPDATE
                             SET empresa_erp=$2, centro_custo=$4, nome=$5, documento=$6, is_default=$7, ativo=true, sincronizado_em=NOW()`,
                            [tenantId, b.erpEmpresaId || 1, b.erpDeptoPadrao, b.erpCentroPadrao || null, b.name, b.cnpj || null, b.isDefault || false]
                        );
                    }
                } else {
                    syncDebugInfo = `HTTP ${resp.status} - ${await resp.text().catch(()=>'')}`;
                    logger.warn(`[Filiais] Falha no sync com Identity Server (HTTP ${resp.status}) para tenant ${tenantId}`);
                }
            } catch (syncErr) {
                syncDebugInfo = syncErr.message;
                logger.warn(`[Filiais] Erro ao sincronizar filiais do Identity Server: ${syncErr.message}`);
            }
            filiaisSyncCache.set(tenantId, { expiresAt: Date.now() + FILIAIS_SYNC_TTL_MS });
        }

        // 2) Retorna as filiais atualizadas
        const { rows } = await db.query(
            `SELECT id, empresa_erp, depto_id, centro_custo, nome, documento, is_default, ativo
             FROM dash_filiais
             WHERE tenant_id = $1 AND ativo = true
             ORDER BY is_default DESC, nome ASC`,
            [tenantId]
        );

        if (rows.length === 0) {
            // Fallback (Auto-discovery): Se a Identity Server falhou e a tabela está vazia,
            // tentamos extrair as filiais a partir dos dados já sincronizados em dash_vendas.
            try {
                const { rows: autoRows } = await db.query(
                    `SELECT DISTINCT depto_id 
                     FROM dash_vendas 
                     WHERE tenant_id = $1 AND depto_id IS NOT NULL
                     ORDER BY depto_id ASC
                     LIMIT 50`,
                    [tenantId]
                );
                
                if (autoRows.length > 0) {
                    for (const r of autoRows) {
                        rows.push({
                            id: r.depto_id,
                            empresa_erp: 1,
                            depto_id: r.depto_id,
                            centro_custo: null,
                            nome: `Filial ${r.depto_id}`,
                            documento: null,
                            is_default: false,
                            ativo: true
                        });
                    }
                }
            } catch (autoErr) {
                logger.error('[Filiais] Erro no auto-discovery de filiais:', autoErr.message);
            }
        }

        res.json({ filiais: rows, _debug: syncDebugInfo });
    } catch (err) {
        logger.error('[Filiais] Erro ao listar filiais:', err.message);
        next(err);
    }
});

// ----------------------------------------------------------------
// POST /api/sync/dash_filiais  →  Aceito pelo sync.js via Worker
// (Rota de leitura alternativa para o admin do tenant)
// ----------------------------------------------------------------
router.get('/check/:deptoId', async (req, res, next) => {
    const tenantId = req.tenant?.id;
    const deptoId = parseInt(req.params.deptoId, 10);
    if (!tenantId) return res.status(401).json({ error: 'Tenant não autenticado.' });

    try {
        const { rows } = await db.query(
            `SELECT EXISTS(
                SELECT 1 FROM dash_filiais
                WHERE tenant_id = $1 AND depto_id = $2 AND ativo = true
             ) AS tem_acesso`,
            [tenantId, deptoId]
        );
        res.json({ tem_acesso: rows[0]?.tem_acesso ?? false });
    } catch (err) {
        next(err);
    }
});

function getActiveSellerClause(alias = 'vd') {
    return ` AND COALESCE(${alias}.ativo, true) = true AND COALESCE(${alias}.ativo_dashboard, true) = true`;
}

module.exports = { 
    router, 
    buildDeptoFilter, 
    buildCentroCustoFilter, 
    buildVendedorFilter, 
    buildCidadeFilter, 
    buildGrupoFilter, 
    buildMarcaFilter,
    getActiveSellerClause
};
