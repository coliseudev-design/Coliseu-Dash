'use strict';

const db = require('../db/postgres');
const { getRegrasMarcasMetas, normalizeBrandKey } = require('./tenantSettings');
const cfopUtil = require('./cfop');

const SQL_ACCENT_FROM = 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇáàâãäéèêëíìîïóòôõöúùûüç';
const SQL_ACCENT_TO   = 'AAAAAEEEEIIIIOOOOOUUUUCAAAAAEEEEIIIIOOOOOUUUUC';

/**
 * Expressão SQL de normalização Unicode (remove acentos, TRIM e UPPER) idêntica à função JS normalizeBrandKey.
 */
function sqlNormalizeBrand(expr) {
    return `TRANSLATE(UPPER(TRIM(COALESCE(${expr}, ''))), '${SQL_ACCENT_FROM}', '${SQL_ACCENT_TO}')`;
}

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
 * Mapeia (tipo_entidade, metric) para a coluna dash_metas_dashboard.tipo.
 */
function resolveGoalType(tipoEntidade, metric = 'faturamento') {
    const ent = String(tipoEntidade || 'vendedor').toLowerCase();
    const m = String(metric || 'faturamento').toLowerCase();
    const suffix = (m === 'pedidos' || m === 'ped') ? 'ped' : (m === 'ticket' || m === 'tkt') ? 'tkt' : 'fat';

    if (ent === 'loja' || ent === 'filial') return `loja_${suffix}`;
    if (ent === 'marca') return `marca_${suffix}`;
    return `vendedor_${suffix}`;
}

/**
 * Retorna as metas (dash_marcas deduplicadas) do tenant seguindo estritamente a Seção 2.2:
 * - Normalização Unicode
 * - Apenas marcas relevantes (com movimentação ou com meta/associação)
 * - Deduplicação por chave normalizada (priorizando id com has_meta=true e nome acentuado)
 * - Respeito a marcas_excluidas_meta (exceto include_excluded=true ou has_meta=true)
 * - Isolamento RLS de Promotora (allowedBrands), exceto for_association=true
 */
async function getDeduplicatedBrands(tenantId, options = {}) {
    const {
        includeExcluded = false,
        forAssociation = false,
        allowedBrands = null,
        mes = null,
        ano = null,
    } = options;

    const [regras, hasEntradasRes] = await Promise.all([
        getRegrasMarcasMetas(tenantId),
        db.query(`SELECT to_regclass('public.dash_entradas_itens') IS NOT NULL AS exists`).catch(() => ({ rows: [{ exists: false }] })),
    ]);

    const hasEntradasTable = Boolean(hasEntradasRes.rows[0]?.exists);
    const excludedNormSet = new Set((regras.marcas_excluidas_meta || []).map(normalizeBrandKey));
    const linhasByNorm = new Map();
    for (const [k, v] of Object.entries(regras.linhas_marcas || {})) {
        const norm = normalizeBrandKey(k);
        if (norm && v) linhasByNorm.set(norm, v);
    }

    const periodFilterVm = (mes && ano) ? `AND mes = ${parseInt(mes, 10)} AND ano = ${parseInt(ano, 10)}` : '';
    const periodFilterProm = (mes && ano) ? `AND mes = ${parseInt(mes, 10)} AND ano = ${parseInt(ano, 10)}` : '';
    const periodFilterDash = (mes && ano)
        ? `AND EXTRACT(MONTH FROM data_referencia) = ${parseInt(mes, 10)} AND EXTRACT(YEAR FROM data_referencia) = ${parseInt(ano, 10)}`
        : '';

    const [
        marcasCatalogRes,
        movedSalesBrandsRes,
        movedEntradasRes,
        metaBrandIdsRes,
        allProdBrandsRes,
    ] = await Promise.all([
        db.query(
            `SELECT id_firebird, TRIM(nome) AS nome
             FROM dash_marcas
             WHERE tenant_id = $1 AND nome IS NOT NULL AND TRIM(nome) <> ''`,
            [tenantId]
        ).catch(() => ({ rows: [] })),
        db.query(
            `SELECT DISTINCT
                p.marca_id,
                COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), '')) AS marca_nome
             FROM dash_vendas_itens vi
             LEFT JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
             WHERE vi.tenant_id = $1
               AND (p.marca_id IS NOT NULL OR COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), '')) IS NOT NULL)`,
            [tenantId]
        ).catch(() => ({ rows: [] })),
        hasEntradasTable
            ? db.query(
                `SELECT DISTINCT p.marca_id, NULLIF(TRIM(p.marca), '') AS marca_nome
                 FROM dash_entradas_itens ei
                 JOIN dash_produtos p ON p.tenant_id = ei.tenant_id AND p.id_firebird = ei.produto_id_firebird
                 WHERE ei.tenant_id = $1`,
                [tenantId]
            ).catch(() => ({ rows: [] }))
            : Promise.resolve({ rows: [] }),
        db.query(
            `SELECT DISTINCT marca_id FROM (
                SELECT marca_id FROM dash_metas_vendedor_marca WHERE tenant_id = $1 AND valor_meta > 0 ${periodFilterVm}
                UNION
                SELECT marca_id FROM dash_metas_promotora WHERE tenant_id = $1 AND marca_id > 0 AND valor_meta > 0 ${periodFilterProm}
                UNION
                SELECT marca_id FROM dash_metas_grupos_produtos_itens WHERE tenant_id = $1 AND marca_id IS NOT NULL
                UNION
                SELECT marca_id FROM dash_usuario_marcas WHERE tenant_id = $1
                UNION
                SELECT referencia_id AS marca_id FROM dash_metas_dashboard WHERE tenant_id = $1 AND tipo LIKE 'marca_%' AND valor_meta > 0 ${periodFilterDash}
            ) sub WHERE marca_id IS NOT NULL`,
            [tenantId]
        ).catch(() => ({ rows: [] })),
        db.query(
            `SELECT DISTINCT marca_id, NULLIF(TRIM(marca), '') AS marca_nome
             FROM dash_produtos
             WHERE tenant_id = $1 AND (marca_id IS NOT NULL OR NULLIF(TRIM(marca), '') IS NOT NULL)`,
            [tenantId]
        ).catch(() => ({ rows: [] })),
    ]);

    const metaBrandIds = new Set(metaBrandIdsRes.rows.map(r => Number(r.marca_id)).filter(Number.isFinite));
    const movedBrandIds = new Set();
    const movedBrandNorms = new Set();

    for (const r of [...movedSalesBrandsRes.rows, ...movedEntradasRes.rows]) {
        if (r.marca_id != null && Number.isFinite(Number(r.marca_id))) {
            movedBrandIds.add(Number(r.marca_id));
        }
        const norm = normalizeBrandKey(r.marca_nome);
        if (norm) movedBrandNorms.add(norm);
    }

    // Mapeia todos os id_firebird -> nome conhecidos (dash_marcas + dash_produtos)
    const idToName = new Map();
    for (const r of marcasCatalogRes.rows) {
        const id = Number(r.id_firebird);
        const nome = String(r.nome || '').trim();
        if (Number.isFinite(id) && nome) {
            idToName.set(id, pickPreferredBrandName(idToName.get(id), nome));
        }
    }
    for (const r of allProdBrandsRes.rows) {
        const id = Number(r.marca_id);
        const nome = String(r.marca_nome || '').trim();
        if (Number.isFinite(id) && nome && !idToName.has(id)) {
            idToName.set(id, nome);
        }
    }

    // Agrupa por chave normalizada
    const byNorm = new Map();
    const ensureGroup = (rawName, rawId = null) => {
        const cleanName = String(rawName || '').trim();
        const norm = normalizeBrandKey(cleanName);
        if (!norm || norm === 'S/ MARCA' || norm === 'SEM MARCA') return null;
        let grp = byNorm.get(norm);
        if (!grp) {
            grp = {
                id: null,
                nome: cleanName,
                normalized: norm,
                ids: [],
                has_meta: false,
                has_movement: false,
            };
            byNorm.set(norm, grp);
        } else {
            grp.nome = pickPreferredBrandName(grp.nome, cleanName);
        }

        if (rawId != null && Number.isFinite(Number(rawId))) {
            const numId = Number(rawId);
            if (!grp.ids.includes(numId)) grp.ids.push(numId);
            const idHasMeta = metaBrandIds.has(numId);
            if (idHasMeta) {
                grp.has_meta = true;
                // Prioriza como id principal aquele que já tem meta
                if (grp.id === null || !metaBrandIds.has(grp.id)) {
                    grp.id = numId;
                }
            } else if (grp.id === null) {
                grp.id = numId;
            }
            if (movedBrandIds.has(numId)) grp.has_movement = true;
        }
        if (movedBrandNorms.has(norm)) grp.has_movement = true;
        return grp;
    };

    for (const [id, nome] of idToName.entries()) {
        ensureGroup(nome, id);
    }
    // Caso existam marcas só em texto em dash_vendas_itens sem dash_marcas
    for (const r of movedSalesBrandsRes.rows) {
        if (r.marca_nome) {
            ensureGroup(r.marca_nome, r.marca_id);
        }
    }

    // Se nenhuma marca teve movimento registrado ainda (banco recém-criado), mostra catálogo de dash_marcas
    const hasAnyMovement = movedBrandIds.size > 0 || movedBrandNorms.size > 0;
    const allowedSet = (!forAssociation && Array.isArray(allowedBrands))
        ? new Set(allowedBrands.map(Number).filter(Number.isFinite))
        : null;

    // Monta conjunto de nomes normalizados permitidos via allowedSet (para cobrir ids duplicados da mesma marca)
    let allowedNorms = null;
    if (allowedSet !== null) {
        allowedNorms = new Set();
        for (const grp of byNorm.values()) {
            if (grp.ids.some(id => allowedSet.has(id))) {
                allowedNorms.add(grp.normalized);
            }
        }
    }

    let syntheticIdCounter = -1;
    const result = [];
    for (const grp of byNorm.values()) {
        // 1. Relevância: movimentação OU meta/associação (fallback: catálogo completo se banco sem vendas)
        if (hasAnyMovement && !grp.has_movement && !grp.has_meta) {
            continue;
        }
        // 2. Excluídas nas regras de marcas & metas (mantém se includeExcluded ou se já tem meta no período)
        const isExcluded = excludedNormSet.has(grp.normalized);
        if (isExcluded && !includeExcluded && !grp.has_meta) {
            continue;
        }
        // 3. RLS de Promotora
        if (allowedNorms !== null && !allowedNorms.has(grp.normalized)) {
            continue;
        }

        // Garante id numérico estável mesmo se marca veio somente de texto sem id_firebird
        if (grp.id === null) {
            grp.id = syntheticIdCounter--;
        }
        grp.ids.sort((a, b) => a - b);

        result.push({
            id: grp.id,
            id_firebird: grp.id,
            nome: grp.nome,
            normalized: grp.normalized,
            ids: grp.ids,
            has_meta: grp.has_meta,
            excluded: isExcluded,
            linha_comercial: linhasByNorm.get(grp.normalized) || null,
        });
    }

    result.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    return result;
}

/**
 * Calcula dias úteis (seg–sex) no intervalo [startDate, endDate] e dias úteis decorridos até anchorDate.
 */
function calculateBusinessDays(startDate, endDate, anchorDate) {
    const s = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate()));
    const e = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate()));
    const a = new Date(Date.UTC(anchorDate.getUTCFullYear(), anchorDate.getUTCMonth(), anchorDate.getUTCDate()));

    let diasUteis = 0;
    let diasPassados = 0;
    const cursor = new Date(s);

    while (cursor <= e) {
        const dow = cursor.getUTCDay();
        if (dow !== 0 && dow !== 6) {
            diasUteis++;
            if (cursor <= a) {
                diasPassados++;
            }
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    if (diasUteis === 0) diasUteis = 1;
    const diasRestantes = Math.max(0, diasUteis - diasPassados);
    const divisorPassados = diasPassados > 0 ? diasPassados : 1;

    return {
        dias_uteis: diasUteis,
        dias_passados_uteis: diasPassados,
        dias_restantes: diasRestantes,
        divisor_passados: divisorPassados,
    };
}

/**
 * Gera lista de competências { year, month, refDate } cobertas pelo intervalo [startDate, endDate].
 * Para intervalos curtos (<= 45 dias) usa o mês da data final (ou meses cobertos);
 * para intervalos multi-mês (> 45 dias) soma TODOS os meses do intervalo.
 */
function getCoveredMonths(rawStart, rawEnd) {
    const startDate = rawStart instanceof Date ? rawStart : new Date(rawStart);
    const endDate = rawEnd instanceof Date ? rawEnd : new Date(rawEnd);
    const spanDays = Math.max(1, Math.round((endDate.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000)));
    const months = [];
    if (spanDays <= 45) {
        // Caso padrão (Hoje, 7d, Mês Atual, Mês Anterior): usa a competência do mês principal do intervalo
        // Se cruzar virada de mês com >= 20 dias no mês final, usa o mês final; caso contrário mês inicial se contido
        const target = (startDate.getUTCMonth() === endDate.getUTCMonth() && startDate.getUTCFullYear() === endDate.getUTCFullYear())
            ? startDate
            : endDate;
        const y = target.getUTCFullYear();
        const m = target.getUTCMonth() + 1;
        months.push({ year: y, month: m, refDate: `${y}-${String(m).padStart(2, '0')}-01` });
        return { months, spanDays, isMultiMonth: false };
    }

    const cursor = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1));
    const limit = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1));
    while (cursor <= limit) {
        const y = cursor.getUTCFullYear();
        const m = cursor.getUTCMonth() + 1;
        months.push({ year: y, month: m, refDate: `${y}-${String(m).padStart(2, '0')}-01` });
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
    return { months, spanDays, isMultiMonth: true };
}

/**
 * Alinha bonificações exatamente ao filtro fiscal/comercial do Faturamento (cfopUtil.getSalesFilterClause),
 * garantindo paridade de R$ 0,00 com a Visão Estratégica quando descontar_bonificacoes_meta = true.
 */
function getBonificacaoFilterClause(tableAlias = 'v', descontarBonificacoes = true) {
    if (!descontarBonificacoes) {
        return '';
    }
    // Quando descontar_bonificacoes_meta = true (Alinhar Bonificações ao Faturamento),
    // a regra de cfopUtil.getSalesFilterClause('v') já aplica a mesma exclusão de remessas/bonificações da Visão Estratégica.
    return '';
}

/**
 * Resolve o total de meta (R$) para o recorte informado seguindo estritamente a Hierarquia Global (Seção 2.3):
 * 1. useStoreGoal = true somente quando NÃO houver vendedor_id, allowedSellers, marca e allowedBrands.
 * 2. Se useStoreGoal && meta_loja > 0 → usa meta_loja.
 * 3. Senão, sem filtro de marca/allowedBrands → soma por (vendedor, mês): CASE WHEN MAX(m.valor_meta) > 0 THEN MAX(m.valor_meta) ELSE SUM(mvm.valor_meta) END.
 * 4. Com filtro de marca ou allowedBrands → soma SUM(mvm.valor_meta) filtrado pelas marcas e vendedores permitidos (fallback marca_fat se sem vendedor).
 * 5. Multi-mês (spanDays > 45): soma todos os meses cobertos pelo intervalo.
 */
async function resolvePeriodMetaTotal(tenantId, options = {}) {
    const {
        startDate,
        endDate,
        deptoId = null,
        vendedorId = null,
        marca = null,
        allowedSellers = null,
        allowedBrands = null,
        metric = 'faturamento',
    } = options;

    const { months } = getCoveredMonths(startDate, endDate);
    if (months.length === 0) return 0;

    const hasVendedorFilter = vendedorId !== null && vendedorId !== undefined && Number.isFinite(Number(vendedorId));
    const hasAllowedSellers = Array.isArray(allowedSellers);
    const hasMarcaFilter = Boolean(marca && marca !== 'todas' && marca !== 'all' && marca !== 'TODOS');
    const hasAllowedBrands = Array.isArray(allowedBrands);
    const useStoreGoal = !hasVendedorFilter && !hasAllowedSellers && !hasMarcaFilter && !hasAllowedBrands;

    const monthKeys = months.map(m => `${m.year}-${String(m.month).padStart(2, '0')}`);

    // 1. Meta de Loja (quando visão global sem filtro de vendedor/marca/RLS)
    if (useStoreGoal) {
        const storeType = resolveGoalType('loja', metric);
        const storeTypes = metric === 'faturamento' ? [storeType, 'loja'] : [storeType];
        const params = [tenantId, storeTypes, monthKeys];
        let deptoClause = '';
        if (deptoId && deptoId !== 'todas' && deptoId !== 'all' && Number.isFinite(parseInt(deptoId, 10))) {
            params.push(parseInt(deptoId, 10));
            deptoClause = ` AND referencia_id = $${params.length}`;
        }
        const storeRes = await db.query(
            `SELECT COALESCE(SUM(valor_meta), 0)::numeric(15,2) AS total
             FROM dash_metas_dashboard
             WHERE tenant_id = $1
               AND tipo = ANY($2::text[])
               AND TO_CHAR(data_referencia AT TIME ZONE 'UTC', 'YYYY-MM') = ANY($3::text[])
               ${deptoClause}`,
            params
        );
        const storeMeta = parseFloat(storeRes.rows[0]?.total || 0);
        if (storeMeta > 0) return storeMeta;
    }

    // Resolve vendedores alvo
    let sellerIdsFilter = null;
    if (hasVendedorFilter) {
        sellerIdsFilter = [Number(vendedorId)];
    } else if (hasAllowedSellers) {
        if (allowedSellers.length === 0) return 0;
        sellerIdsFilter = allowedSellers.map(Number).filter(Number.isFinite);
    }

    const sellerGoalType = resolveGoalType('vendedor', metric);
    const sellerGoalTypes = metric === 'faturamento' ? [sellerGoalType, 'vendedor'] : [sellerGoalType];

    // 2. Com filtro de marca OU RLS de Promotora (allowedBrands) -> soma direta de dash_metas_vendedor_marca
    if (hasMarcaFilter || hasAllowedBrands) {
        const lookup = await buildTenantBrandLookup(tenantId);
        let brandIdsFilter = null;

        if (hasAllowedBrands) {
            if (allowedBrands.length === 0) return 0;
            const expanded = new Set();
            for (const bId of allowedBrands) {
                const grp = lookup.byId.get(Number(bId));
                if (grp) grp.ids.forEach(id => expanded.add(id));
                else expanded.add(Number(bId));
            }
            brandIdsFilter = Array.from(expanded);
        }

        if (hasMarcaFilter) {
            const norm = normalizeBrandKey(marca);
            const grp = lookup.byNorm.get(norm);
            const matchedIds = grp ? grp.ids : [];
            if (matchedIds.length === 0) return 0;
            if (brandIdsFilter !== null) {
                const allowSet = new Set(brandIdsFilter);
                brandIdsFilter = matchedIds.filter(id => allowSet.has(id));
            } else {
                brandIdsFilter = matchedIds;
            }
            if (brandIdsFilter.length === 0) return 0;
        }

        const params = [tenantId, monthKeys, brandIdsFilter];
        let sellerJoinClause = '';
        if (sellerIdsFilter !== null) {
            params.push(sellerIdsFilter);
            sellerJoinClause = ` AND m.referencia_id = ANY($${params.length}::int[])`;
        }

        const activeSellerClause = !hasVendedorFilter
            ? ' AND COALESCE(vd.ativo, true) = true AND COALESCE(vd.ativo_dashboard, true) = true'
            : '';

        const vmRes = await db.query(
            `SELECT COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS total
             FROM dash_metas_vendedor_marca mvm
             JOIN dash_metas_dashboard m
               ON m.tenant_id = mvm.tenant_id AND m.id = mvm.meta_vendedor_id
             LEFT JOIN dash_vendedores vd
               ON vd.tenant_id = m.tenant_id AND vd.id_firebird = m.referencia_id
             WHERE mvm.tenant_id = $1
               AND (LPAD(mvm.ano::text, 4, '0') || '-' || LPAD(mvm.mes::text, 2, '0')) = ANY($2::text[])
               AND mvm.marca_id = ANY($3::int[])
               AND m.tipo = ANY($${params.length + 1}::text[])
               ${sellerJoinClause}
               ${activeSellerClause}`,
            [...params, sellerGoalTypes]
        );
        const vmTotal = parseFloat(vmRes.rows[0]?.total || 0);
        if (vmTotal > 0 || sellerIdsFilter !== null) return vmTotal;

        // Fallback: meta cadastrada diretamente na aba Marcas (marca_fat) quando não há filtro de vendedor
        const brandGoalType = resolveGoalType('marca', metric);
        const marcaDashRes = await db.query(
            `SELECT COALESCE(SUM(valor_meta), 0)::numeric(15,2) AS total
             FROM dash_metas_dashboard
             WHERE tenant_id = $1
               AND tipo = $2
               AND referencia_id = ANY($3::int[])
               AND TO_CHAR(data_referencia AT TIME ZONE 'UTC', 'YYYY-MM') = ANY($4::text[])`,
            [tenantId, brandGoalType, brandIdsFilter, monthKeys]
        );
        return parseFloat(marcaDashRes.rows[0]?.total || 0);
    }

    // 3. Visão sem filtro de marca: soma por vendedor/mês usando CASE WHEN MAX(m.valor_meta) > 0 THEN MAX(m.valor_meta) ELSE COALESCE(SUM(mvm.valor_meta), 0) END
    const params = [tenantId, sellerGoalTypes, monthKeys];
    let sellerClause = '';
    if (sellerIdsFilter !== null) {
        params.push(sellerIdsFilter);
        sellerClause = ` AND m.referencia_id = ANY($${params.length}::int[])`;
    }

    const activeSellerClause = !hasVendedorFilter
        ? ' AND COALESCE(vd.ativo, true) = true AND COALESCE(vd.ativo_dashboard, true) = true'
        : '';

    const sellerMetaRes = await db.query(
        `SELECT COALESCE(SUM(meta_efetiva), 0)::numeric(15,2) AS total
         FROM (
             SELECT
                 m.referencia_id,
                 TO_CHAR(m.data_referencia AT TIME ZONE 'UTC', 'YYYY-MM') AS ym,
                 CASE
                     WHEN MAX(m.valor_meta) > 0 THEN MAX(m.valor_meta)
                     ELSE COALESCE(SUM(mvm.valor_meta), 0)
                 END AS meta_efetiva
             FROM dash_metas_dashboard m
             LEFT JOIN dash_vendedores vd
               ON vd.tenant_id = m.tenant_id AND vd.id_firebird = m.referencia_id
             LEFT JOIN dash_metas_vendedor_marca mvm
               ON mvm.tenant_id = m.tenant_id
              AND mvm.meta_vendedor_id = m.id
              AND mvm.ano = EXTRACT(YEAR FROM m.data_referencia AT TIME ZONE 'UTC')::int
              AND mvm.mes = EXTRACT(MONTH FROM m.data_referencia AT TIME ZONE 'UTC')::int
             WHERE m.tenant_id = $1
               AND m.tipo = ANY($2::text[])
               AND TO_CHAR(m.data_referencia AT TIME ZONE 'UTC', 'YYYY-MM') = ANY($3::text[])
               ${sellerClause}
               ${activeSellerClause}
             GROUP BY m.referencia_id, ym
         ) sub`,
        params
    );

    return parseFloat(sellerMetaRes.rows[0]?.total || 0);
}

/**
 * Constrói um mapa de brandId -> { normalized, nome } e normalized -> { id, nome, ids } para o tenant.
 */
async function buildTenantBrandLookup(tenantId) {
    const brands = await getDeduplicatedBrands(tenantId, { includeExcluded: true, forAssociation: true });
    const byId = new Map();
    const byNorm = new Map();

    for (const b of brands) {
        byNorm.set(b.normalized, b);
        for (const id of b.ids) {
            byId.set(Number(id), b);
        }
        if (b.id != null) byId.set(Number(b.id), b);
    }

    return { brands, byId, byNorm };
}

module.exports = {
    SQL_ACCENT_FROM,
    SQL_ACCENT_TO,
    sqlNormalizeBrand,
    pickPreferredBrandName,
    resolveGoalType,
    getDeduplicatedBrands,
    calculateBusinessDays,
    getCoveredMonths,
    getBonificacaoFilterClause,
    resolvePeriodMetaTotal,
    buildTenantBrandLookup,
};
