'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const config = require('../config/env');
const logger = require('../config/logger');
const {
    getTenantSettings,
    updateTenantSettings,
    getUserSettings,
    updateUserSettings,
    getAvailableTenantCfops,
    normalizeBrandKey,
    normalizeRegrasMarcasMetas,
} = require('../utils/tenantSettings');
const { getUserPermissions } = require('../utils/rbac');

function scorePortugueseAccents(name) {
    const matches = String(name || '').match(/[ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇáàâãäéèêëíìîïóòôõöúùûüç]/g);
    return matches ? matches.length : 0;
}

function pickPreferredBrandName(currentName, candidateName) {
    if (!currentName) return candidateName;
    if (!candidateName) return currentName;
    const scoreCurr = scorePortugueseAccents(currentName);
    const scoreCand = scorePortugueseAccents(candidateName);
    if (scoreCand > scoreCurr) return candidateName;
    if (scoreCand === scoreCurr && candidateName.length > currentName.length) return candidateName;
    return currentName;
}

/**
 * @route GET /api/configuracoes/empresa
 * @desc Retorna dados da empresa logada a partir do Identity Server.
 */
router.get('/empresa', async (req, res) => {
    try {
        const tenantId = req.tenant?.id;
        if (!tenantId) {
            return res.json({ name: 'Coliseu Dash' });
        }

        const { identityApiUrl, identityInternalKey, expectedModuleSlug } = config.security;

        if (!identityApiUrl || !identityInternalKey) {
            return res.json({ name: 'Coliseu Dash' });
        }

        const url = `${identityApiUrl}/internal/companies/${tenantId}/modules/${expectedModuleSlug}/info`;
        
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000); // Timeout rápido para não travar a UI

        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'X-Internal-Api-Key': identityInternalKey
            },
            signal: controller.signal
        });
        clearTimeout(timeout);

        if (response.status === 200) {
            const data = await response.json();
            // Retorna todo o payload (ex: valid, deviceLimit, nomeDaEmpresa) ou pelo menos a estrutura básica
            return res.json({
                name: data.nomeDaEmpresa || 'Coliseu Dash',
                ...data
            });
        }

        logger.warn('[Configuracoes] Falha ao consultar Identity Server', { status: response.status, tenantId });
        return res.json({ name: 'Coliseu Dash' });

    } catch (err) {
        logger.error('[Configuracoes] Erro na rota de busca da empresa', { err: err.message });
        // Fallback genérico para não quebrar a UI
        return res.json({ name: 'Coliseu Dash' });
    }
});

/**
 * @route GET /api/configuracoes/parametros
 * @desc Retorna os parâmetros configuráveis da empresa no B.I IA.
 */
router.get('/parametros', async (req, res, next) => {
    try {
        const tenantId = req.tenant?.id;
        if (!tenantId) {
            return res.status(401).json({ error: 'Tenant não identificado.' });
        }
        const userKey = req.user?.email || req.user?.id || req.headers['x-user-key'] || null;
        const [settings, cfopsDisponiveis] = await Promise.all([
            getUserSettings(tenantId, userKey, null),
            getAvailableTenantCfops(tenantId),
        ]);
        return res.json({
            ...settings,
            cfops_disponiveis: cfopsDisponiveis,
        });
    } catch (err) {
        next(err);
    }
});

/**
 * @route PUT /api/configuracoes/parametros
 * @desc Atualiza os parâmetros individuais do usuário logado (ex: somente_vendas_com_nf - DEM-0028) e CFOPs que somam no projeto.
 */
router.put('/parametros', async (req, res, next) => {
    try {
        const tenantId = req.tenant?.id;
        if (!tenantId) {
            return res.status(401).json({ error: 'Tenant não identificado.' });
        }

        const userKey = req.user?.email || String(req.user?.id || req.headers['x-user-key'] || 'default');
        const patch = {};
        if (req.body?.somente_vendas_com_nf !== undefined) {
            patch.somente_vendas_com_nf = Boolean(req.body.somente_vendas_com_nf);
        }
        if (req.body?.cfops_faturamento !== undefined) {
            patch.cfops_faturamento = Array.isArray(req.body.cfops_faturamento)
                ? req.body.cfops_faturamento
                : null;
        }

        const [updated, cfopsDisponiveis] = await Promise.all([
            updateUserSettings(tenantId, userKey, patch),
            getAvailableTenantCfops(tenantId),
        ]);

        logger.info('[Configuracoes] Parâmetros atualizados com sucesso', {
            tenantId,
            userKey,
            somente_vendas_com_nf: updated.somente_vendas_com_nf,
            cfops_faturamento: updated.cfops_faturamento,
        });

        return res.json({
            ...updated,
            cfops_disponiveis: cfopsDisponiveis,
        });
    } catch (err) {
        next(err);
    }
});

/**
 * @route GET /api/configuracoes/marcas-metas
 * @desc Lista todas as marcas do tenant (consolidadas de dash_marcas e dash_produtos) + regras de metas e linhas comerciais.
 */
router.get('/marcas-metas', async (req, res, next) => {
    try {
        const tenantId = req.tenant?.id;
        if (!tenantId) {
            return res.status(401).json({ error: 'Tenant não identificado.' });
        }

        const [tenantSettings, marcasTableRes, prodBrandsRes] = await Promise.all([
            getTenantSettings(tenantId),
            db.query(
                `SELECT id_firebird, TRIM(nome) AS nome
                 FROM dash_marcas
                 WHERE tenant_id = $1 AND nome IS NOT NULL AND TRIM(nome) <> ''`,
                [tenantId]
            ).catch(() => ({ rows: [] })),
            db.query(
                `WITH prod_agg AS (
                    SELECT
                        COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), '')) AS marca_nome,
                        p.marca_id,
                        COUNT(*)::int AS qtd_produtos,
                        COUNT(*) FILTER (WHERE COALESCE(p.ativo, true) = true)::int AS produtos_ativos,
                        MODE() WITHIN GROUP (ORDER BY NULLIF(TRIM(p.categoria), '')) AS categoria_predominante
                    FROM dash_produtos p
                    LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                    WHERE p.tenant_id = $1
                      AND COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), '')) IS NOT NULL
                    GROUP BY 1, 2
                )
                SELECT * FROM prod_agg`,
                [tenantId]
            ).catch(() => ({ rows: [] })),
        ]);

        const regras = normalizeRegrasMarcasMetas(tenantSettings?.regras_marcas_metas);
        const excludedNormSet = new Set(regras.marcas_excluidas_meta.map(normalizeBrandKey));
        const linhasByNorm = new Map();
        const linhasSet = new Set();
        for (const [brandKey, linha] of Object.entries(regras.linhas_marcas || {})) {
            const norm = normalizeBrandKey(brandKey);
            if (norm && linha) {
                linhasByNorm.set(norm, linha);
                linhasSet.add(linha);
            }
        }

        const byNorm = new Map();

        const ensureEntry = (rawName, marcaId = null) => {
            const cleanName = String(rawName || '').trim();
            const norm = normalizeBrandKey(cleanName);
            if (!norm) return null;
            let entry = byNorm.get(norm);
            if (!entry) {
                entry = {
                    marca: cleanName,
                    normalized: norm,
                    ids: [],
                    qtd_produtos: 0,
                    produtos_ativos: 0,
                    categoria_predominante: null,
                    _catVotes: new Map(),
                };
                byNorm.set(norm, entry);
            } else {
                entry.marca = pickPreferredBrandName(entry.marca, cleanName);
            }
            if (marcaId != null && Number.isFinite(Number(marcaId))) {
                const numId = Number(marcaId);
                if (!entry.ids.includes(numId)) entry.ids.push(numId);
            }
            return entry;
        };

        for (const r of marcasTableRes.rows) {
            ensureEntry(r.nome, r.id_firebird);
        }

        for (const r of prodBrandsRes.rows) {
            const entry = ensureEntry(r.marca_nome, r.marca_id);
            if (!entry) continue;
            entry.qtd_produtos += Number(r.qtd_produtos || 0);
            entry.produtos_ativos += Number(r.produtos_ativos || 0);
            if (r.categoria_predominante) {
                const cat = String(r.categoria_predominante).trim();
                if (cat) {
                    entry._catVotes.set(cat, (entry._catVotes.get(cat) || 0) + Number(r.qtd_produtos || 1));
                }
            }
        }

        const marcas = Array.from(byNorm.values())
            .map((entry) => {
                let topCat = null;
                let topCount = -1;
                for (const [cat, cnt] of entry._catVotes.entries()) {
                    if (cnt > topCount) {
                        topCount = cnt;
                        topCat = cat;
                    }
                }
                const linhaComercial = linhasByNorm.get(entry.normalized) || '';
                const entraMeta = !excludedNormSet.has(entry.normalized);
                return {
                    id: entry.ids[0] ?? null,
                    ids: entry.ids,
                    marca: entry.marca,
                    normalized: entry.normalized,
                    qtd_produtos: entry.qtd_produtos,
                    produtos_ativos: entry.produtos_ativos,
                    categoria_predominante: topCat || 'Sem Categoria',
                    linha_comercial: linhaComercial,
                    entra_meta: entraMeta,
                };
            })
            .sort((a, b) => a.marca.localeCompare(b.marca, 'pt-BR'));

        const linhas_disponiveis = Array.from(linhasSet).sort((a, b) => a.localeCompare(b, 'pt-BR'));

        return res.json({
            marcas,
            regras_metas: regras,
            linhas_disponiveis,
            updated_at: tenantSettings?.updated_at || null,
            updated_by: tenantSettings?.updated_by || null,
        });
    } catch (err) {
        next(err);
    }
});

/**
 * @route PUT /api/configuracoes/marcas-metas
 * @desc Salva as regras de marcas & metas do tenant (requer permissão administrativa).
 */
router.put('/marcas-metas', async (req, res, next) => {
    try {
        const tenantId = req.tenant?.id;
        if (!tenantId) {
            return res.status(401).json({ error: 'Tenant não identificado.' });
        }

        const role = String(req.user?.role || '').toLowerCase();
        const isSuperOrAdmin = role === 'master' || role === 'admin';
        if (!isSuperOrAdmin) {
            const perms = await getUserPermissions(req.user?.id || req.user?.sub, tenantId);
            const allowed = perms.includes('config_parametros') || perms.includes('cadastro_metas') || perms.includes('usuarios');
            if (!allowed) {
                return res.status(403).json({ error: 'Acesso restrito a administradores para alterar regras de Marcas & Metas.' });
            }
        }

        const body = req.body || {};
        const regrasInput = body.regras_metas && typeof body.regras_metas === 'object' ? body.regras_metas : body;
        const normalized = normalizeRegrasMarcasMetas({
            deduzir_devolucoes_meta: regrasInput.deduzir_devolucoes_meta,
            descontar_bonificacoes_meta: regrasInput.descontar_bonificacoes_meta,
            consolidar_meta_por_marca: regrasInput.consolidar_meta_por_marca,
            linhas_marcas: regrasInput.linhas_marcas,
            marcas_excluidas_meta: regrasInput.marcas_excluidas_meta,
        });

        const updatedBy = req.user?.email || String(req.user?.id || 'admin');
        const updated = await updateTenantSettings(
            tenantId,
            { regras_marcas_metas: normalized },
            updatedBy
        );

        const linhas_disponiveis = Array.from(new Set(Object.values(updated.regras_marcas_metas.linhas_marcas || {})))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b, 'pt-BR'));

        logger.info('[Configuracoes] Regras de Marcas & Metas atualizadas', {
            tenantId,
            updatedBy,
            excluidas: updated.regras_marcas_metas.marcas_excluidas_meta.length,
            linhas: linhas_disponiveis.length,
        });

        return res.json({
            success: true,
            regras_metas: updated.regras_marcas_metas,
            linhas_disponiveis,
            updated_at: updated.updated_at,
            updated_by: updated.updated_by,
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
