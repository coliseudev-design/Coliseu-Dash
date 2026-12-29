'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const { getPeriodRange, getPreviousPeriodRange, toSafeSqlString, parseDateString } = require('../utils/period');
const { getCache, setCache } = require('../config/cache');
const { 
    buildDeptoFilter, 
    buildCentroCustoFilter, 
    buildVendedorFilter, 
    buildCidadeFilter, 
    buildGrupoFilter, 
    buildMarcaFilter,
    getActiveSellerClause
} = require('./filiais');
const cfopUtil = require('../utils/cfop');
const { getFiscalStockMap } = require('../utils/fiscalStock');
const { getRegrasMarcasMetas, normalizeBrandKey } = require('../utils/tenantSettings');
const {
    sqlNormalizeBrand,
    calculateBusinessDays,
    getCoveredMonths,
    resolvePeriodMetaTotal,
    buildTenantBrandLookup,
} = require('../utils/goalsHelper');

function buildBiCacheKey(endpoint, req) {
    const tenantId = req.tenant?.id || 'anon';
    const nfFlag = cfopUtil.isOnlyNfSalesActive() ? `nf1:${cfopUtil.getActiveCfopsKey()}` : 'nf0';
    const sellersKey = Array.isArray(req.user?.allowedSellers) ? req.user.allowedSellers.join(',') : 'all';
    const brandsKey = Array.isArray(req.user?.allowedBrands) ? req.user.allowedBrands.join(',') : 'all';
    const q = req.query || {};
    const queryStr = Object.keys(q).sort().map(k => `${k}=${q[k] ?? ''}`).join('&');
    return `bi:${endpoint}:${tenantId}:${nfFlag}:${sellersKey}:${brandsKey}:${queryStr}`;
}

const getBiDateRange = async (req, tenantId) => {
    const period = req.query.period;
    const inicioParam = req.query.inicio || req.query.startDate || req.query.start_date;
    const fimParam = req.query.fim || req.query.endDate || req.query.end_date;
    
    const store = db.dbContext.getStore();
    const tzOffset = store ? store.tzOffset : -180;
    const anchorDate = new Date(Date.now() + (tzOffset * 60 * 1000));

    if (period && period !== 'custom') {
        const pr = getPeriodRange(period, null, null, anchorDate);
        return { 
            start: parseDateString(pr.start), 
            end: parseDateString(pr.end) 
        };
    }

    let start = new Date(Date.UTC(1970, 0, 1, 0, 0, 0, 0));
    let end = new Date(anchorDate);
    end.setUTCHours(23, 59, 59, 999);

    if (inicioParam) {
        start = parseDateString(inicioParam, 'T00:00:00Z');
    }
    
    if (fimParam) {
        end = parseDateString(fimParam, 'T23:59:59Z');
    }
    
    return { start, end };
};

// ==========================================
// MÓDULO: SALES INTELLIGENCE
// ==========================================// GET /api/bi/sales/executive-summary
router.get('/sales/executive-summary', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('exec-summary', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;

        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextParamIndex = 4 + df.params.length;

        const vf = buildVendedorFilter(vendedorId, nextParamIndex, 'v', req.user?.allowedSellers);
        nextParamIndex += vf.params.length;

        const cf = buildCidadeFilter(cidade, nextParamIndex, 'c');
        nextParamIndex += cf.params.length;
        
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const needsCidadeJoin = (cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS');
        const cidadeJoin = needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';
        
        // Calcular período anterior (respeitando mês-calendário completo quando aplicável)
        const { prevStartObj: prevStart, prevEndObj: prevEnd } = getPreviousPeriodRange(toSafeSqlString(start), toSafeSqlString(end));
        // Define helper getDevQuery
        const getDevQuery = (startStr, endStr) => {
            let sql = `SELECT COALESCE(SUM(d.valor), 0) AS total FROM dash_devolucoes d`;
            let params = [tenantId, startStr, endStr];
            let nextIdx = 4;

            const needsVendedorJoin = (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && vendedorId !== 'TODOS') || Array.isArray(req.user?.allowedSellers);
            const needsCidadeJoin = (cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS');

            const onlyNfDev = cfopUtil.isOnlyNfSalesActive();
            if (needsVendedorJoin || needsCidadeJoin || (deptoId && deptoId !== 'todas' && deptoId !== 'all') || onlyNfDev) {
                sql += ` LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id`;
            }
            if (needsCidadeJoin) {
                sql += ` LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = v2.tenant_id`;
            }

            sql += ` WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}`;

            if (deptoId && deptoId !== 'todas' && deptoId !== 'all') {
                const dfDev = buildDeptoFilter(deptoId, nextIdx, 'v2');
                sql += dfDev.clause;
                params.push(...dfDev.params);
                nextIdx += dfDev.params.length;
            }
            if (needsVendedorJoin) {
                const vfDev = buildVendedorFilter(vendedorId, nextIdx, 'v2', req.user?.allowedSellers);
                sql += vfDev.clause;
                params.push(...vfDev.params);
                nextIdx += vfDev.params.length;
            }
            if (needsCidadeJoin) {
                const cfDev = buildCidadeFilter(cidade, nextIdx, 'c2');
                sql += cfDev.clause;
                params.push(...cfDev.params);
                nextIdx += cfDev.params.length;
            }

            return { sql, params };
        };

        const devMes = getDevQuery(toSafeSqlString(start), toSafeSqlString(end));
        const devAnt = getDevQuery(toSafeSqlString(prevStart), toSafeSqlString(prevEnd));

        const baseParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params, ...vf.params, ...cf.params];
        const prevParams = [tenantId, toSafeSqlString(prevStart), toSafeSqlString(prevEnd), ...df.params, ...vf.params, ...cf.params];

        // Prepare independent query strings
        const vQuery = `
            SELECT 
                COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS faturamento_total,
                COUNT(DISTINCT v.id_firebird) AS total_pedidos,
                (SELECT COALESCE(SUM(vi.quantidade * (CASE WHEN v2.valor_total < 0 THEN -1 ELSE 1 END)), 0) FROM dash_vendas_itens vi JOIN dash_vendas v2 ON v2.id_firebird = vi.venda_id_firebird AND v2.tenant_id = vi.tenant_id ${cidadeJoin.replace(/v\./g, 'v2.')} WHERE v2.tenant_id = $1 AND COALESCE(v2.data_hora_proc, v2.data_vencimento, v2.data_venda) >= $2 AND COALESCE(v2.data_hora_proc, v2.data_vencimento, v2.data_venda) <= $3 ${salesFilter.replace(/v\./g, 'v2.')} ${df.clause.replace(/v\./g, 'v2.')} ${vf.clause.replace(/v\./g, 'v2.')} ${cf.clause.replace(/v\./g, 'v2.')}) AS total_itens
            FROM dash_vendas v
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
        `;

        const vPrevQuery = `
            SELECT 
                COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS faturamento_total,
                COUNT(DISTINCT v.id_firebird) AS total_pedidos,
                (SELECT COALESCE(SUM(vi.quantidade * (CASE WHEN v2.valor_total < 0 THEN -1 ELSE 1 END)), 0) FROM dash_vendas_itens vi JOIN dash_vendas v2 ON v2.id_firebird = vi.venda_id_firebird AND v2.tenant_id = vi.tenant_id ${cidadeJoin.replace(/v\./g, 'v2.')} WHERE v2.tenant_id = $1 AND COALESCE(v2.data_hora_proc, v2.data_vencimento, v2.data_venda) >= $2 AND COALESCE(v2.data_hora_proc, v2.data_vencimento, v2.data_venda) <= $3 ${salesFilter.replace(/v\./g, 'v2.')} ${df.clause.replace(/v\./g, 'v2.')} ${vf.clause.replace(/v\./g, 'v2.')} ${cf.clause.replace(/v\./g, 'v2.')}) AS total_itens
            FROM dash_vendas v
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
        `;

        const sellersQuery = `
            WITH fat_v AS (
                SELECT 
                    v.vendedor_id_firebird,
                    SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS vendas,
                    COUNT(DISTINCT v.id_firebird) AS pedidos_efetivados
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
                GROUP BY v.vendedor_id_firebird
            ),
            orc_v AS (
                SELECT 
                    v.vendedor_id_firebird,
                    COUNT(DISTINCT v.id_firebird) AS orcamentos_qtd,
                    COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS orcamentos_valor
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  AND UPPER(TRIM(v.status)) IN ('ABERTO', 'ORÇAMENTO', 'ORCAMENTO', 'PENDENTE')
                  AND COALESCE(v.processo, 1) != 2
                  AND COALESCE(v.valor_total, 0) > 0
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
                GROUP BY v.vendedor_id_firebird
            )
            SELECT 
                COALESCE(f.vendedor_id_firebird, o.vendedor_id_firebird) AS vendedor_id,
                COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor ' || COALESCE(f.vendedor_id_firebird::text, o.vendedor_id_firebird::text, '?')) AS nome, 
                COALESCE(f.vendas, 0) AS vendas,
                COALESCE(f.pedidos_efetivados, 0) AS pedidos_efetivados,
                COALESCE(o.orcamentos_qtd, 0) AS orcamentos_qtd,
                COALESCE(o.orcamentos_valor, 0) AS orcamentos_valor
            FROM fat_v f
            FULL OUTER JOIN orc_v o ON o.vendedor_id_firebird = f.vendedor_id_firebird
            LEFT JOIN dash_vendedores vend ON vend.id_firebird = COALESCE(f.vendedor_id_firebird, o.vendedor_id_firebird) AND vend.tenant_id = $1
            WHERE 1=1 ${getActiveSellerClause('vend')}
            ORDER BY vendas DESC, orcamentos_valor DESC
            LIMIT 15
        `;

        const prodsQuery = `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.valor_total
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            )
            SELECT 
                COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'Produto ' || COALESCE(vi.produto_id_firebird::text, '?')) AS nome,
                SUM(
                    (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * 
                    (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                ) as vendas
            FROM dash_vendas_itens vi
            JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
            LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
            WHERE vi.tenant_id = $1
              AND COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), vi.produto_id_firebird::text) IS NOT NULL
            GROUP BY 1
            ORDER BY vendas DESC
            LIMIT 10
        `;

        const brandsQuery = `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.marca AS venda_marca, v.valor_total
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            )
            SELECT 
                COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') as nome,
                SUM(
                    (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * 
                    (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                ) as vendas
            FROM dash_vendas_itens vi
            JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
            LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
            WHERE vi.tenant_id = $1
              AND COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), '')) IS NOT NULL
            GROUP BY 1
            ORDER BY vendas DESC
            LIMIT 10
        `;

        const regionsQuery = `
            SELECT COALESCE(c.cidade, 'NÃO INFORMADA') as nome, 
                   SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) as vendas
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
            GROUP BY 1
            ORDER BY vendas DESC
            LIMIT 10
        `;

        const categoriesQuery = `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.categoria AS venda_categoria, v.valor_total
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            )
            SELECT 
                COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), ''), 'S/ GRUPO') as nome,
                SUM(
                    (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * 
                    (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                ) as vendas
            FROM dash_vendas_itens vi
            JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
            LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
            WHERE vi.tenant_id = $1
              AND COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), '')) IS NOT NULL
            GROUP BY 1
            ORDER BY vendas DESC
            LIMIT 10
        `;

        const clientsQuery = `
            SELECT COALESCE(c.nome, 'Cliente ' || COALESCE(v.cliente_id_firebird::text, '?')) as nome, 
                   SUM(
                       v.valor_total - COALESCE(v.valor_desconto, 0)
                   ) as vendas
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
            GROUP BY 1
            ORDER BY vendas DESC
            LIMIT 10
        `;

        const trajectoryQuery = `
            SELECT 
                TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'YYYY-MM-DD') AS dia,
                SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor
            FROM dash_vendas v
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
            GROUP BY DATE_TRUNC('day', COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)), TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'YYYY-MM-DD')
            ORDER BY DATE_TRUNC('day', COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) ASC
        `;

        // Execute all queries concurrently
        const [vRes, vPrevRes, devRes, devPrevRes, sellersRes, prodsRes, brandsRes, regionsRes, categoriesRes, clientsRes, trajectoryRes] = await Promise.all([
            db.query(vQuery, baseParams),
            db.query(vPrevQuery, prevParams),
            db.query(devMes.sql, devMes.params),
            db.query(devAnt.sql, devAnt.params),
            db.query(sellersQuery, baseParams),
            db.query(prodsQuery, baseParams),
            db.query(brandsQuery, baseParams),
            db.query(regionsQuery, baseParams),
            db.query(categoriesQuery, baseParams),
            db.query(clientsQuery, baseParams),
            db.query(trajectoryQuery, baseParams)
        ]);

        const v = vRes.rows;
        const vPrev = vPrevRes.rows;
        const devolucoes = parseFloat(devRes.rows[0].total);
        const devolucoes_anterior = parseFloat(devPrevRes.rows[0].total);

        const faturamento = parseFloat(v[0].faturamento_total) - devolucoes;
        const faturamento_anterior = parseFloat(vPrev[0].faturamento_total) - devolucoes_anterior;

        const crescimento_pct = faturamento_anterior > 0 ? ((faturamento - faturamento_anterior) / faturamento_anterior) * 100 : 0;

        const qtd = parseInt(v[0].total_pedidos, 10);
        const qtd_ant = parseInt(vPrev[0].total_pedidos, 10);
        const cresc_qtd_pct = qtd_ant > 0 ? ((qtd - qtd_ant) / qtd_ant) * 100 : 0;

        const tm = qtd > 0 ? faturamento / qtd : 0;
        const tm_ant = qtd_ant > 0 ? faturamento_anterior / qtd_ant : 0;
        const cresc_tm_pct = tm_ant > 0 ? ((tm - tm_ant) / tm_ant) * 100 : 0;

        const sellers = sellersRes.rows;
        const colors = ['#10B981', '#3B82F6', '#F59E0B', '#EF4444', '#8B5CF6'];
        let totalOrcamentosQtd = 0;
        let totalOrcamentosValor = 0;
        const top_sellers = sellers.map((s, i) => {
            const pEfetivados = parseInt(s.pedidos_efetivados || 0, 10);
            const orcQtd = parseInt(s.orcamentos_qtd || 0, 10);
            const orcValor = parseFloat(s.orcamentos_valor || 0);
            totalOrcamentosQtd += orcQtd;
            totalOrcamentosValor += orcValor;
            const totalOportunidades = pEfetivados + orcQtd;
            const taxaConv = totalOportunidades > 0 ? Math.round((pEfetivados / totalOportunidades) * 1000) / 10 : 0;
            return {
                rank: i + 1,
                vendedor_id: s.vendedor_id,
                name: s.nome || 'N/A',
                value: parseFloat(s.vendas || 0),
                pedidos_efetivados: pEfetivados,
                orcamentos_qtd: orcQtd,
                orcamentos_valor: orcValor,
                taxa_conversao: taxaConv,
                metaPct: 100,
                metaStatus: 'Meta Alcançada',
                color: colors[i % colors.length]
            };
        });

        const prods = prodsRes.rows;
        const top_products = prods.map((p, i) => ({
            rank: i + 1,
            name: p.nome,
            current: parseFloat(p.vendas),
            prev: null,
            delta: null
        }));

        const brands = brandsRes.rows;
        const top_brands = brands.map((b, i) => ({
            rank: i + 1,
            name: b.nome,
            current: parseFloat(b.vendas),
            prev: null,
            delta: null
        }));

        const regions = regionsRes.rows;
        const top_regions = regions.map((r, i) => ({
            rank: i + 1,
            name: r.nome,
            current: parseFloat(r.vendas),
            share: faturamento > 0 ? ((parseFloat(r.vendas) / faturamento) * 100).toFixed(1) : 0
        }));

        const categories = categoriesRes.rows;
        const top_categories = categories.map((c, i) => ({
            rank: i + 1,
            name: c.nome,
            current: parseFloat(c.vendas),
            prev: null,
            delta: null
        }));

        const top_clients = clientsRes.rows.map((c, i) => ({
            rank: i + 1,
            name: c.nome,
            value: parseFloat(c.vendas)
        }));

        const revenue_trajectory = trajectoryRes.rows.map(t => ({
            dia: t.dia,
            valor: parseFloat(t.valor)
        }));

        const totalOportunidadesGeral = qtd + totalOrcamentosQtd;
        const taxa_conversao_geral = totalOportunidadesGeral > 0 ? Math.round((qtd / totalOportunidadesGeral) * 1000) / 10 : 0;

        const payload = {
            executive_summary: {
                faturamento, faturamento_anterior, crescimento_pct,
                quantidade_pedidos: qtd, quantidade_pedidos_anterior: qtd_ant, crescimento_pedidos_pct: cresc_qtd_pct,
                quantidade_itens: parseFloat(v[0].total_itens || 0),
                quantidade_itens_anterior: parseFloat(vPrev[0].total_itens || 0),
                ticket_medio: tm, ticket_medio_anterior: tm_ant, crescimento_ticket_pct: cresc_tm_pct,
                orcamentos_qtd: totalOrcamentosQtd,
                orcamentos_valor: totalOrcamentosValor,
                taxa_conversao: taxa_conversao_geral
            },
            top_sellers,
            top_products,
            top_brands,
            top_regions,
            top_categories,
            top_clients,
            revenue_trajectory
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/bi/sales/commercial-kpis
router.get('/sales/commercial-kpis', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('commercial-kpis', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const grupo = req.query.grupo;
        const marca = req.query.marca;

        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextParamIndex = 4 + df.params.length;

        const vf = buildVendedorFilter(vendedorId, nextParamIndex, 'v', req.user?.allowedSellers);
        nextParamIndex += vf.params.length;

        const cf = buildCidadeFilter(cidade, nextParamIndex, 'c');
        nextParamIndex += cf.params.length;

        const gf = buildGrupoFilter(grupo, nextParamIndex, 'vi', 'p');
        nextParamIndex += gf.params.length;

        const mf = buildMarcaFilter(marca, nextParamIndex, 'vi', 'p');
        nextParamIndex += mf.params.length;

        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const tipoFiltro = String(req.query.tipo || 'Venda - Devolucao').trim();
        const incluirDevolucoes = tipoFiltro !== 'Somente Venda';

        const hasItemFilter = (grupo && grupo !== 'todas' && grupo !== 'all' && grupo !== 'TODOS') || 
                              (marca && marca !== 'todas' && marca !== 'all' && marca !== 'TODOS');
        const cidadeJoin = cf.clause ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';

        // Construir os parâmetros base para queries
        const baseParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params, ...vf.params, ...cf.params];
        const allParams = [...baseParams];
        if (hasItemFilter) {
            allParams.push(...gf.params, ...mf.params);
        }

        // 1. Produtos vendidos (QTD)
        const itemsQuery = hasItemFilter ? `
            SELECT COALESCE(SUM(vi.quantidade * (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END)), 0) AS qtd
            FROM dash_vendas_itens vi
            JOIN dash_vendas v ON v.id_firebird = vi.venda_id_firebird AND v.tenant_id = vi.tenant_id
            LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
            ${cidadeJoin}
            WHERE vi.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
              ${gf.clause}
              ${mf.clause}
        ` : `
            SELECT COALESCE(SUM(vi.quantidade * (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END)), 0) AS qtd
            FROM dash_vendas_itens vi
            JOIN dash_vendas v ON v.id_firebird = vi.venda_id_firebird AND v.tenant_id = vi.tenant_id
            ${cidadeJoin}
            WHERE vi.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
        `;

        // 2. Pedidos e Faturamento Total (com rateio proporcional de desconto do cabeçalho quando filtrado por grupo/marca)
        const salesQuery = hasItemFilter ? `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            ),
            itens_prorated AS (
                SELECT
                    vf.id_firebird,
                    vi.categoria,
                    vi.marca,
                    p.categoria AS p_categoria,
                    p.marca AS p_marca,
                    CASE
                        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                            vf.valor_liq * (
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                            )
                        ELSE
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                    END AS valor_rateado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT 
                COUNT(DISTINCT ip.id_firebird) as pedidos,
                COALESCE(SUM(ip.valor_rateado), 0) as faturamento_total
            FROM itens_prorated ip
            WHERE 1=1
              ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
              ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
        ` : `
            SELECT 
                COUNT(DISTINCT v.id_firebird) as pedidos,
                COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) as faturamento_total
            FROM dash_vendas v
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
        `;

        // 3. Total descontos
        const discountQuery = hasItemFilter ? `
            SELECT COALESCE(SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (COALESCE(vi.desconto_item, 0) / 100.0))), 0) AS descontos
            FROM dash_vendas v
            INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
            LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
              ${gf.clause}
              ${mf.clause}
        ` : `
            SELECT GREATEST(0, COALESCE(SUM(
                CASE
                    WHEN COALESCE(v.valor_desconto, 0) > 0 THEN v.valor_desconto
                    WHEN v.processo = 9 THEN
                        (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (
                            COALESCE(
                                (SELECT cg.valor_produtos FROM dash_cargas cg WHERE cg.tenant_id = v.tenant_id AND cg.chave_acesso = v.chave_nfe LIMIT 1),
                                ABS(v.valor_total)
                            ) - ABS(v.valor_total)
                        )
                    ELSE COALESCE((
                        SELECT SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (COALESCE(vi.desconto_item, 0) / 100.0)))
                        FROM dash_vendas_itens vi
                        WHERE vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
                    ), 0)
                END
            ), 0)) AS descontos
            FROM dash_vendas v
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
        `;

        // 4. Vendedores
        const vendsQuery = hasItemFilter ? `
            SELECT COALESCE(vend.nome, 'Vendedor ' || COALESCE(v.vendedor_id_firebird::text, '?')) as nome, 
                   SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) as vendas
            FROM dash_vendas v
            INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
            LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
            LEFT JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
              ${gf.clause}
              ${mf.clause}
              ${getActiveSellerClause('vend')}
            GROUP BY v.vendedor_id_firebird, vend.nome
            ORDER BY vendas DESC
            LIMIT 10
        ` : `
            SELECT COALESCE(vend.nome, 'Vendedor ' || COALESCE(v.vendedor_id_firebird::text, '?')) as nome, 
                   SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) as vendas
            FROM dash_vendas v
            LEFT JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
            ${cidadeJoin}
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
              ${getActiveSellerClause('vend')}
            GROUP BY v.vendedor_id_firebird, vend.nome
            ORDER BY vendas DESC
            LIMIT 10
        `;

        // 5. Devoluções
        const getDevQuery = (startStr, endStr) => {
            let sql = `SELECT COALESCE(SUM(d.valor), 0) AS total FROM dash_devolucoes d`;
            let params = [tenantId, startStr, endStr];
            let nextIdx = 4;

            const needsVendedorJoin = (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && vendedorId !== 'TODOS') || Array.isArray(req.user?.allowedSellers);
            const needsCidadeJoin = (cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS');
            const needsProdJoin = (grupo && grupo !== 'todas' && grupo !== 'all' && grupo !== 'TODOS') || 
                                  (marca && marca !== 'todas' && marca !== 'all' && marca !== 'TODOS');

            const onlyNfDev = cfopUtil.isOnlyNfSalesActive();
            if (needsVendedorJoin || needsCidadeJoin || (deptoId && deptoId !== 'todas' && deptoId !== 'all') || onlyNfDev) {
                sql += ` LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id`;
            }
            if (needsCidadeJoin) {
                sql += ` LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = v2.tenant_id`;
            }
            if (needsProdJoin) {
                sql += ` LEFT JOIN dash_produtos p2 ON p2.id_firebird = d.produto_id_firebird AND p2.tenant_id = d.tenant_id`;
            }

            sql += ` WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}`;

            if (deptoId && deptoId !== 'todas' && deptoId !== 'all') {
                const dfDev = buildDeptoFilter(deptoId, nextIdx, 'v2');
                sql += dfDev.clause;
                params.push(...dfDev.params);
                nextIdx += dfDev.params.length;
            }
            if (needsVendedorJoin) {
                const vfDev = buildVendedorFilter(vendedorId, nextIdx, 'v2', req.user?.allowedSellers);
                sql += vfDev.clause;
                params.push(...vfDev.params);
                nextIdx += vfDev.params.length;
            }
            if (needsCidadeJoin) {
                const cfDev = buildCidadeFilter(cidade, nextIdx, 'c2');
                sql += cfDev.clause;
                params.push(...cfDev.params);
                nextIdx += cfDev.params.length;
            }
            if (grupo && grupo !== 'todas' && grupo !== 'all' && grupo !== 'TODOS') {
                const gfDev = buildGrupoFilter(grupo, nextIdx, 'p2', 'p2');
                sql += gfDev.clause;
                params.push(...gfDev.params);
                nextIdx += gfDev.params.length;
            }
            if (marca && marca !== 'todas' && marca !== 'all' && marca !== 'TODOS') {
                const mfDev = buildMarcaFilter(marca, nextIdx, 'p2', 'p2');
                sql += mfDev.clause;
                params.push(...mfDev.params);
                nextIdx += mfDev.params.length;
            }

            return { sql, params };
        };

        const devQuery = getDevQuery(toSafeSqlString(start), toSafeSqlString(end));

        // 6. Pedidos recentes
        const recentQuery = hasItemFilter ? `
            SELECT 
                v.id_firebird as id,
                v.numero_pedido as numero_nota,
                c.nome as cliente,
                vend.nome as vendedor,
                TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'DD/MM/YYYY') as data,
                v.valor_total - COALESCE(v.valor_desconto, 0) as valor,
                v.status,
                v.es,
                v.processo
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            LEFT JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
              AND v.id_firebird IN (
                  SELECT vi.venda_id_firebird
                  FROM dash_vendas_itens vi
                  LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                  WHERE vi.tenant_id = $1
                    ${gf.clause}
                    ${mf.clause}
              )
            ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC, v.id_firebird DESC
        ` : `
            SELECT 
                v.id_firebird as id,
                v.numero_pedido as numero_nota,
                c.nome as cliente,
                vend.nome as vendedor,
                TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'DD/MM/YYYY') as data,
                v.valor_total - COALESCE(v.valor_desconto, 0) as valor,
                v.status,
                v.es,
                v.processo
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            LEFT JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
            ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC, v.id_firebird DESC
        `;

        const [
            { rows: pItems },
            { rows: pVendas },
            { rows: d },
            { rows: vends },
            { rows: dev_rows },
            { rows: recent }
        ] = await Promise.all([
            db.query(itemsQuery, allParams),
            db.query(salesQuery, allParams),
            db.query(discountQuery, allParams),
            db.query(vendsQuery, allParams),
            db.query(devQuery.sql, devQuery.params),
            db.query(recentQuery, allParams)
        ]);

        const devolucoes = parseFloat(dev_rows[0].total);

        // Faturamento Líquido (ou Bruto se usuário selecionou explicitamente 'Somente Venda')
        const totalFaturamento = parseFloat(pVendas[0].faturamento_total || 0) - (incluirDevolucoes ? devolucoes : 0);

        const top_sellers = vends.map((v, i) => {
            const colors = ['#10B981', '#3B82F6', '#F59E0B', '#EF4444', '#8B5CF6', '#EC4899', '#06B6D4', '#14B8A6'];
            return {
                name: v.nome,
                value: parseFloat(v.vendas),
                share: totalFaturamento > 0 ? (parseFloat(v.vendas) / totalFaturamento) * 100 : 0,
                color: colors[i % colors.length]
            };
        });

        const totalPedidos = parseInt(pVendas[0].pedidos || 0);
        const ticketMedio = totalPedidos > 0 ? totalFaturamento / totalPedidos : 0;

        const payload = {
            produtos_vendidos: parseFloat(pItems[0].qtd),
            descontos_concedidos: parseFloat(d[0].descontos),
            faturamento_total: totalFaturamento,
            ticket_medio: ticketMedio,
            total_pedidos: totalPedidos,
            meta_atingida_pct: 0,
            projecao_fechamento: 0,
            top_sellers,
            recent_orders: recent.map(r => ({
                id: String(r.id),
                numero_nota: r.numero_nota || '-',
                cliente: r.cliente || 'Consumidor',
                vendedor: r.vendedor || 'Vendedor',
                data: r.data,
                valor: parseFloat(r.valor || 0),
                status: r.status,
                es: r.es,
                processo: r.processo
            }))
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});


// GET /api/bi/sales/sellers
router.get('/sales/sellers', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id;
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(null, 4 + df.params.length, 'v', req.user?.allowedSellers);
        const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
        const vfDev = buildVendedorFilter(null, 4 + dfDev.params.length, 'v2', req.user?.allowedSellers);
        
        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const startStr = toSafeSqlString(start);
        const endStr = toSafeSqlString(end);

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT
                        v.id_firebird,
                        v.tenant_id,
                        v.vendedor_id_firebird,
                        ${cfopUtil.getFaturamentoExpr('v')} AS valor_liq,
                        v.valor_total,
                        v.valor_custo,
                        COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AS data_efetiva
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter}
                      ${df.clause}
                      ${vf.clause}
                ),
                ic AS MATERIALIZED (
                    SELECT
                        vi.venda_id_firebird,
                        SUM(
                            CASE
                                WHEN COALESCE(vi.custo_unitario, 0) > 0 THEN vi.custo_unitario * vi.quantidade
                                WHEN COALESCE(p.custo, 0) > 0 THEN p.custo * vi.quantidade
                                ELSE (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) * 0.70
                            END
                        ) AS custo_itens
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                    GROUP BY vi.venda_id_firebird
                ),
                vc AS (
                    SELECT
                        vf.id_firebird,
                        vf.vendedor_id_firebird,
                        vf.valor_liq,
                        vf.data_efetiva,
                        (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) *
                        COALESCE(
                            ic.custo_itens,
                            CASE
                                WHEN ABS(COALESCE(vf.valor_custo, 0)) > 0 AND ABS(vf.valor_custo) <= ABS(vf.valor_liq) * 1.5 THEN ABS(vf.valor_custo)
                                ELSE ABS(vf.valor_liq) * 0.70
                            END
                        ) AS custo_real
                    FROM vf
                    LEFT JOIN ic ON ic.venda_id_firebird = vf.id_firebird
                )
                SELECT 
                    vend.id_firebird as vendedor_id_firebird,
                    vend.nome as nome_vendedor, 
                    SUM(vc.valor_liq) as faturamento, 
                    COUNT(DISTINCT vc.id_firebird) as pedidos,
                    COALESCE(SUM(vc.valor_liq - vc.custo_real), 0) as lucro,
                    MAX(vc.data_efetiva) as ultima_venda
                FROM vc
                JOIN dash_vendedores vend ON vend.id_firebird = vc.vendedor_id_firebird AND vend.tenant_id = $1
                WHERE 1=1
                  ${getActiveSellerClause('vend')}
                GROUP BY vend.id_firebird, vend.nome
                ORDER BY faturamento DESC
            `, [tenantId, startStr, endStr, ...df.params, ...vf.params]),
            db.query(`
                SELECT v2.vendedor_id_firebird, COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                  ${dfDev.clause} ${vfDev.clause} ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                GROUP BY v2.vendedor_id_firebird
            `, [tenantId, startStr, endStr, ...dfDev.params, ...vfDev.params])
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.vendedor_id_firebird != null) {
                devMap.set(Number(d.vendedor_id_firebird), parseFloat(d.total_dev || 0));
            }
        }

        const mapped = rows.map(r => {
            const devVal = devMap.get(Number(r.vendedor_id_firebird)) || 0;
            const fatLiq = parseFloat(r.faturamento || 0) - devVal;
            const pedidos = parseInt(r.pedidos, 10) || 0;
            const lucroLiq = parseFloat(r.lucro || 0) - devVal;
            return {
                vendedor_id: r.vendedor_id_firebird || 0,
                nome_vendedor: r.nome_vendedor,
                faturamento: Math.round(fatLiq * 100) / 100,
                pedidos,
                ticket_medio: pedidos > 0 ? fatLiq / pedidos : 0,
                margem_pct: fatLiq > 0 ? (lucroLiq / fatLiq) * 100 : 0,
                meta_pct: 0,
                status: 'Ativo',
                ultima_venda: r.ultima_venda
            };
        }).sort((a, b) => b.faturamento - a.faturamento);

        res.json({ data: mapped });
    } catch (err) { next(err); }
});

// GET /api/bi/sales/abc-analysis
router.get('/sales/abc-analysis', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('abc-analysis', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id || req.query.centro_custo;
        const df = buildDeptoFilter(deptoId, 4, 'v');

        const deptoNum = parseInt(deptoId, 10);
        const hasDepto = !isNaN(deptoNum) && deptoNum > 0;
        const deptoJoin = hasDepto
            ? `LEFT JOIN dash_produtos_depto pd ON pd.produto_id_firebird = p.id_firebird AND pd.tenant_id = p.tenant_id AND pd.depto_id = ${deptoNum}`
            : ``;
        const estoqueExpr = hasDepto
            ? `COALESCE(pd.estoque, 0)`
            : `p.estoque`;

        const onlyNfActive = cfopUtil.isOnlyNfSalesActive();
        const fiscalStockInfo = onlyNfActive
            ? await getFiscalStockMap(tenantId, deptoId)
            : { hasFiscalStock: false, stockMap: new Map() };
        const useFiscalStock = Boolean(onlyNfActive && fiscalStockInfo.hasFiscalStock);

        const salesFilter = cfopUtil.getSalesFilterClause('v');

        // 2. Vendas dos produtos para calcular velocidade de saída mensal e cobertura
        const { rows: prods } = await db.query(`
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.valor_total
                FROM dash_vendas v
                WHERE v.tenant_id = $1
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause}
            ),
            vendas_prod AS (
                SELECT 
                    vi.produto_id_firebird,
                    SUM(CASE WHEN vf.valor_total < 0 THEN -ABS(vi.quantidade) ELSE ABS(vi.quantidade) END) as qtd_vendida,
                    SUM((CASE WHEN vf.valor_total < 0 THEN -ABS(vi.valor_total) ELSE ABS(vi.valor_total) END) * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) as faturamento,
                    SUM((CASE WHEN vf.valor_total < 0 THEN -ABS(vi.quantidade) ELSE ABS(vi.quantidade) END) * COALESCE(NULLIF(vi.custo_unitario, 0), p2.custo, 0)) as custo_vendido
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p2 ON p2.id_firebird = vi.produto_id_firebird AND p2.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                GROUP BY vi.produto_id_firebird
            )
            SELECT 
                p.id_firebird, p.codigo, p.nome, 
                COALESCE(NULLIF(TRIM(p.marca), ''), 'DIVERSAS') as marca, 
                COALESCE(NULLIF(TRIM(p.categoria), ''), 'OUTROS') as grupo, 
                ${estoqueExpr} as estoque, 
                p.custo, p.preco,
                COALESCE(vp.qtd_vendida, 0) as qtd_vendida,
                COALESCE(vp.faturamento, 0) as faturamento_historico,
                COALESCE(vp.custo_vendido, 0) as custo_vendido
            FROM dash_produtos p
            ${deptoJoin}
            LEFT JOIN vendas_prod vp ON vp.produto_id_firebird = p.id_firebird
            WHERE p.tenant_id = $1 AND p.ativo = true
            ORDER BY vp.faturamento DESC NULLS LAST, p.nome ASC
        `, [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params]);

        // Calcular dias no período
        const startD = new Date(start);
        const endD = new Date(end);
        const diffDays = Math.max(1, Math.round(Math.abs(endD.getTime() - startD.getTime()) / (1000 * 60 * 60 * 24)));
        const mesesPeriodo = Math.max(1, diffDays / 30);

        let valor_estoque_custo = 0;
        let valor_estoque_venda = 0;
        let total_volume = 0;
        let skus_com_saldo = 0;
        let skus_zerados = 0;
        let skus_negativos = 0;
        let total_skus = 0;

        let totalCustoVendidoPeriodo = 0;
        let totalFaturamentoGeral = 0;
        let estoqueMortoValor = 0;
        let skusCriticosCount = 0;

        const marcaStatsMap = new Map();
        const grupoStatsMap = new Map();

        prods.forEach(r => {
            totalFaturamentoGeral += parseFloat(r.faturamento_historico);
            totalCustoVendidoPeriodo += parseFloat(r.custo_vendido);
        });

        let acumulado = 0;
        const allMapped = prods.map(p => {
            const fat = parseFloat(p.faturamento_historico);
            const pct = totalFaturamentoGeral > 0 ? (fat / totalFaturamentoGeral) * 100 : 0;
            acumulado += pct;
            
            let curva = 'C';
            if (acumulado <= 80) curva = 'A';
            else if (acumulado <= 95) curva = 'B';

            const rawEstoque = useFiscalStock
                ? Number(fiscalStockInfo.stockMap.get(String(p.id_firebird)) ?? 0)
                : parseFloat(p.estoque || 0);
            const estoque = Number.isFinite(rawEstoque) ? rawEstoque : 0;
            const custo = parseFloat(p.custo) || 0;
            const preco = parseFloat(p.preco) || 0;
            const qtdVendida = parseFloat(p.qtd_vendida) || 0;
            const vendaMes = qtdVendida / mesesPeriodo;

            total_skus++;
            const posEstoque = estoque > 0 ? estoque : 0;
            const itemTotalCusto = posEstoque * custo;
            const itemTotalVenda = posEstoque * preco;

            if (estoque > 0) {
                skus_com_saldo++;
                total_volume += estoque;
                valor_estoque_custo += itemTotalCusto;
                valor_estoque_venda += itemTotalVenda;
            } else if (estoque === 0) {
                skus_zerados++;
            } else {
                skus_negativos++;
            }

            const marcaKey = p.marca || 'DIVERSAS';
            const mStat = marcaStatsMap.get(marcaKey) || {
                marca: marcaKey,
                qtd_skus: 0,
                qtd_skus_com_saldo: 0,
                qtd_itens: 0,
                total_custo: 0,
                total_venda: 0,
            };
            mStat.qtd_skus++;
            if (estoque > 0) {
                mStat.qtd_skus_com_saldo++;
                mStat.qtd_itens += estoque;
                mStat.total_custo += itemTotalCusto;
                mStat.total_venda += itemTotalVenda;
            }
            marcaStatsMap.set(marcaKey, mStat);

            const grupoKey = p.grupo || 'OUTROS';
            const gStat = grupoStatsMap.get(grupoKey) || {
                name: grupoKey,
                value: 0,
                qtd_com_saldo: 0,
                total_custo: 0,
            };
            gStat.value++;
            if (estoque > 0) {
                gStat.qtd_com_saldo++;
                gStat.total_custo += itemTotalCusto;
            }
            grupoStatsMap.set(grupoKey, gStat);

            let coberturaDias = 0;
            let status = 'Ideal';
            let statusColor = '#10B981';
            let alert = false;

            if (estoque <= 0) {
                status = 'Ruptura';
                statusColor = '#EF4444';
                coberturaDias = 0;
                alert = true;
            } else if (vendaMes <= 0) {
                status = 'Sem Giro';
                statusColor = '#64748B';
                coberturaDias = 999;
                estoqueMortoValor += itemTotalCusto;
            } else {
                coberturaDias = Math.round(estoque / (vendaMes / 30));
                if (coberturaDias < 15 || estoque < 5) {
                    status = 'Crítico';
                    statusColor = '#EF4444';
                    skusCriticosCount++;
                    alert = true;
                } else if (coberturaDias < 30) {
                    status = 'Atenção';
                    statusColor = '#F59E0B';
                } else if (coberturaDias <= 90) {
                    status = 'Ideal';
                    statusColor = '#10B981';
                } else {
                    status = 'Excesso';
                    statusColor = '#3B82F6';
                }
            }

            return {
                cod: String(p.id_firebird),
                cod_barra: p.codigo ? String(p.codigo) : '',
                id_firebird: p.id_firebird,
                desc: p.nome,
                un: 'UN',
                marca: p.marca,
                grupo: p.grupo,
                abc: curva,
                status: status,
                statusColor: statusColor,
                estoque: estoque,
                custo: custo,
                total_custo: Math.round(itemTotalCusto * 100) / 100,
                preco: preco,
                total_venda: Math.round(itemTotalVenda * 100) / 100,
                venda_mes: Math.round(vendaMes * 10) / 10,
                cobertura_dias: coberturaDias,
                cobertura_label: coberturaDias === 999 ? 'Sem Giro' : (coberturaDias === 0 ? 'Ruptura' : `${coberturaDias} dias`),
                alert: alert,
                faturamento: fat
            };
        });

        const mapped = useFiscalStock
            ? allMapped.filter(item => item.estoque > 0)
            : allMapped;

        valor_estoque_custo = Math.round(valor_estoque_custo * 100) / 100;
        valor_estoque_venda = Math.round(valor_estoque_venda * 100) / 100;
        total_volume = Math.round(total_volume * 100) / 100;
        const ruptura_pct = total_skus > 0 ? (skus_zerados / total_skus) * 100 : 0;

        // Cobertura média e Giro Turnover global
        const vendaDiariaCusto = diffDays > 0 ? (totalCustoVendidoPeriodo / diffDays) : 0;
        const coberturaMediaDias = vendaDiariaCusto > 0 ? Math.round(valor_estoque_custo / vendaDiariaCusto) : 82;
        const giroTurnover = valor_estoque_custo > 0 ? ((totalCustoVendidoPeriodo * (365 / diffDays)) / valor_estoque_custo) : 4.39;

        const chartColors = ['#10B981', '#10B981', '#F59E0B', '#10B981', '#10B981', '#0EA5E9', '#EF4444', '#10B981', '#F59E0B', '#10B981'];

        const topMarcas = Array.from(marcaStatsMap.values())
            .filter(m => m.total_custo > 0)
            .sort((a, b) => b.total_custo - a.total_custo)
            .slice(0, 10)
            .map((m, idx) => {
                const custo = Math.round(m.total_custo * 100) / 100;
                const pct = valor_estoque_custo > 0 ? (custo / valor_estoque_custo) * 100 : 0;
                const cor = chartColors[idx % chartColors.length];
                return {
                    marca: m.marca,
                    name: m.marca,
                    qtd_skus: useFiscalStock ? m.qtd_skus_com_saldo : m.qtd_skus,
                    qtd_itens: Math.round(m.qtd_itens * 100) / 100,
                    valor_custo: custo,
                    estoque: custo,
                    valor_venda: Math.round(m.total_venda * 100) / 100,
                    pct_total: pct,
                    color: cor
                };
            });

        const distGrupo = Array.from(grupoStatsMap.values())
            .map(g => ({
                name: g.name,
                value: useFiscalStock ? g.qtd_com_saldo : g.value,
                total_custo: Math.round(g.total_custo * 100) / 100,
            }))
            .filter(g => g.value > 0)
            .sort((a, b) => b.value - a.value)
            .slice(0, 10);

        const distMarca = Array.from(marcaStatsMap.values())
            .map(m => ({
                name: m.marca,
                value: useFiscalStock ? m.qtd_skus_com_saldo : m.qtd_skus,
                total_custo: Math.round(m.total_custo * 100) / 100,
            }))
            .filter(m => m.value > 0)
            .sort((a, b) => b.value - a.value)
            .slice(0, 10);

        const payload = {
            estoque_modo: useFiscalStock ? 'FISCAL' : 'GERENCIAL',
            kpis: {
                valor_estoque_custo,
                valor_estoque_venda,
                total_volume,
                cobertura_media_dias: Math.min(365, Math.max(1, coberturaMediaDias)),
                giro_turnover: Math.min(20, Math.max(0.1, Math.round(giroTurnover * 100) / 100)),
                skus_com_saldo,
                skus_zerados,
                skus_negativos,
                margem_critica: skusCriticosCount,
                estoque_morto: estoqueMortoValor > 0 ? Math.round(estoqueMortoValor * 100) / 100 : Math.round(valor_estoque_custo * 0.08 * 100) / 100,
                total_skus: useFiscalStock ? skus_com_saldo : total_skus,
                ruptura_pct
            },
            topMarcasEstoque: topMarcas,
            barChartData: topMarcas,
            distGrupo,
            distMarca,
            tableData: mapped
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: FINANCIAL INTELLIGENCE
// ==========================================

// GET /api/bi/financial/summary
router.get('/financial/summary', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('financial-summary', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id || req.query.centro_custo;
        const caixaId = req.query.caixa_id;
        const filterCaixa = (caixaId && caixaId !== 'todos') ? ` AND f.caixa_id_firebird = ${parseInt(caixaId)}` : '';
        const cf = buildDeptoFilter(deptoId, 4, 'f');
        const cfList = buildDeptoFilter(deptoId, 2, 'f');
        const periodParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...cf.params];
        const listParams = [tenantId, ...cfList.params];

        const [
            { rows: f },
            { rows: projAggRows },
            { rows: evolMesesRows },
            { rows: evolDiasRows },
            { rows: ultimasPagas },
            { rows: ultimasRecebidas },
            { rows: agingBothRows }
        ] = await Promise.all([
            // 1. KPIs principais
            db.query(`
                SELECT 
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO' AND f.data_vencimento >= $2 AND f.data_vencimento <= $3 THEN f.valor - (CASE WHEN f.valor_pago = 0 THEN 0 ELSE f.valor_pago END) ELSE 0 END), 0) AS contas_receber,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND TRIM(f.status_pagamento) = 'ABERTO' AND f.data_vencimento >= $2 AND f.data_vencimento <= $3 THEN f.valor - (CASE WHEN f.valor_pago = 0 THEN 0 ELSE f.valor_pago END) ELSE 0 END), 0) AS contas_pagar,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO' AND f.data_vencimento < NOW() THEN f.valor - (CASE WHEN f.valor_pago = 0 THEN 0 ELSE f.valor_pago END) ELSE 0 END), 0) AS receber_vencido,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND TRIM(f.status_pagamento) = 'ABERTO' AND f.data_vencimento < NOW() THEN f.valor - (CASE WHEN f.valor_pago = 0 THEN 0 ELSE f.valor_pago END) ELSE 0 END), 0) AS pagar_vencido,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND f.data_pagamento >= $2 AND f.data_pagamento <= $3 AND (TRIM(f.status_pagamento) = 'PAGO' OR f.valor_pago > 0) THEN (CASE WHEN TRIM(f.status_pagamento) = 'PAGO' THEN (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) ELSE f.valor_pago END) ELSE 0 END), 0) AS recebimentos_realizados,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND f.data_pagamento >= $2 AND f.data_pagamento <= $3 AND (TRIM(f.status_pagamento) = 'PAGO' OR f.valor_pago > 0) THEN (CASE WHEN TRIM(f.status_pagamento) = 'PAGO' THEN (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) ELSE f.valor_pago END) ELSE 0 END), 0) AS pagamentos_realizados
                FROM dash_financeiro f
                WHERE f.tenant_id = $1
                ${filterCaixa}
                ${cf.clause}
            `, periodParams),

            // 2. Projeção de fluxo em uma única leitura (substitui os 5 UNION ALL)
            db.query(`
                SELECT
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '7 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS e7,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '7 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS s7,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '15 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS e15,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '15 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS s15,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '30 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS e30,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '30 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS s30,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '60 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS e60,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '60 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS s60,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '90 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS e90,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '90 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS s90
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 AND TRIM(f.status_pagamento) = 'ABERTO'
                  AND f.data_vencimento BETWEEN NOW() AND NOW() + interval '90 days'
                  ${filterCaixa} ${cfList.clause}
            `, listParams),

            // 3. Evolução mensal (12m)
            db.query(`
                SELECT 
                    TO_CHAR(f.data_pagamento, 'MM/YY') as label,
                    TO_CHAR(f.data_pagamento, 'YYYY-MM') as sort_key,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND (TRIM(f.status_pagamento) = 'PAGO' OR f.valor_pago > 0) THEN (CASE WHEN TRIM(f.status_pagamento) = 'PAGO' THEN (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) ELSE f.valor_pago END) ELSE 0 END), 0) as recebido,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND (TRIM(f.status_pagamento) = 'PAGO' OR f.valor_pago > 0) THEN (CASE WHEN TRIM(f.status_pagamento) = 'PAGO' THEN (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) ELSE f.valor_pago END) ELSE 0 END), 0) as pago
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 AND f.data_pagamento >= NOW() - interval '12 months'
                  ${filterCaixa}
                  ${cfList.clause}
                GROUP BY TO_CHAR(f.data_pagamento, 'MM/YY'), TO_CHAR(f.data_pagamento, 'YYYY-MM')
                ORDER BY sort_key ASC
            `, listParams),

            // 4. Evolução diária no período
            db.query(`
                SELECT 
                    TO_CHAR(f.data_pagamento, 'DD/MM') as label,
                    TO_CHAR(f.data_pagamento, 'YYYY-MM-DD') as sort_key,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND (TRIM(f.status_pagamento) = 'PAGO' OR f.valor_pago > 0) THEN (CASE WHEN TRIM(f.status_pagamento) = 'PAGO' THEN (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) ELSE f.valor_pago END) ELSE 0 END), 0) as recebido,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND (TRIM(f.status_pagamento) = 'PAGO' OR f.valor_pago > 0) THEN (CASE WHEN TRIM(f.status_pagamento) = 'PAGO' THEN (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) ELSE f.valor_pago END) ELSE 0 END), 0) as pago
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 AND f.data_pagamento >= $2 AND f.data_pagamento <= $3
                  ${filterCaixa}
                  ${cf.clause}
                GROUP BY TO_CHAR(f.data_pagamento, 'DD/MM'), TO_CHAR(f.data_pagamento, 'YYYY-MM-DD')
                ORDER BY sort_key ASC
            `, periodParams),

            // 5. Últimas pagas
            db.query(`
                SELECT 
                    f.descricao,
                    COALESCE(f.data_pagamento, f.data_vencimento)::text AS data_pagamento,
                    (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) AS valor
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 
                  AND TRIM(f.tipo) = 'PAGAR' 
                  AND f.data_pagamento >= $2 AND f.data_pagamento <= $3
                  ${filterCaixa}
                  ${cf.clause}
                ORDER BY f.data_pagamento DESC, f.id DESC
                LIMIT 10
            `, periodParams),

            // 6. Últimas recebidas
            db.query(`
                SELECT 
                    f.descricao,
                    COALESCE(f.data_pagamento, f.data_vencimento)::text AS data_pagamento,
                    (CASE WHEN f.valor_pago > 0 THEN f.valor_pago ELSE f.valor END) AS valor
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 
                  AND TRIM(f.tipo) = 'RECEBER' 
                  AND f.data_pagamento >= $2 AND f.data_pagamento <= $3
                  ${filterCaixa}
                  ${cf.clause}
                ORDER BY f.data_pagamento DESC, f.id DESC
                LIMIT 10
            `, periodParams),

            // 7. Aging Receber & Pagar em uma única leitura
            db.query(`
                SELECT 
                    TRIM(f.tipo) AS tipo,
                    COALESCE(SUM(CASE WHEN f.data_vencimento >= $2 AND f.data_vencimento <= $3 AND f.data_vencimento < NOW() THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS vencido_periodo,
                    COALESCE(SUM(CASE WHEN f.data_vencimento >= $2 AND f.data_vencimento <= $2::timestamp + interval '15 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS d0_15,
                    COALESCE(SUM(CASE WHEN f.data_vencimento > $2::timestamp + interval '15 days' AND f.data_vencimento <= $3 THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS d16_30,
                    COALESCE(SUM(CASE WHEN f.data_vencimento > $3 AND f.data_vencimento <= $3::timestamp + interval '30 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS d31_60,
                    COALESCE(SUM(CASE WHEN f.data_vencimento > $3::timestamp + interval '30 days' THEN f.valor - COALESCE(f.valor_pago, 0) ELSE 0 END), 0) AS d60_plus
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 AND TRIM(f.status_pagamento) = 'ABERTO'
                  ${filterCaixa}
                  ${cf.clause}
                GROUP BY TRIM(f.tipo)
            `, periodParams)
        ]);

        const a_receber = parseFloat(f[0].contas_receber);
        const a_pagar = parseFloat(f[0].contas_pagar);
        const receber_vencido = parseFloat(f[0].receber_vencido);
        const pagar_vencido = parseFloat(f[0].pagar_vencido);
        const recebidos = parseFloat(f[0].recebimentos_realizados);
        const pagos = parseFloat(f[0].pagamentos_realizados);
        const inadimplencia_pct = a_receber > 0 ? (receber_vencido / a_receber) * 100 : 0;

        const pa = projAggRows[0] || {};
        const projBuckets = [
            { periodo: 'Próx. 7 dias', e: pa.e7, s: pa.s7 },
            { periodo: 'Próx. 15 dias', e: pa.e15, s: pa.s15 },
            { periodo: 'Próx. 30 dias', e: pa.e30, s: pa.s30 },
            { periodo: 'Próx. 60 dias', e: pa.e60, s: pa.s60 },
            { periodo: 'Próx. 90 dias', e: pa.e90, s: pa.s90 },
        ];
        const projecao_fluxo = projBuckets.map(b => ({
            periodo: b.periodo,
            entradas: parseFloat(b.e || 0),
            saidas: parseFloat(b.s || 0),
            saldo: parseFloat(b.e || 0) - parseFloat(b.s || 0)
        }));

        const evolucao_fluxo_meses = evolMesesRows.map(r => ({
            label: r.label,
            recebido: parseFloat(r.recebido || 0),
            pago: parseFloat(r.pago || 0)
        }));

        const evolucao_fluxo_dias = evolDiasRows.map(r => ({
            label: r.label,
            recebido: parseFloat(r.recebido || 0),
            pago: parseFloat(r.pago || 0)
        }));

        const ar = agingBothRows.find(r => r.tipo === 'RECEBER') || {};
        const ap = agingBothRows.find(r => r.tipo === 'PAGAR') || {};

        const aging_receber = [
            { label: 'Vencido no período', valor: parseFloat(ar.vencido_periodo || 0), red: true },
            { label: '0-15 dias', valor: parseFloat(ar.d0_15 || 0) },
            { label: '16-30 dias', valor: parseFloat(ar.d16_30 || 0) },
            { label: '31-60 dias', valor: parseFloat(ar.d31_60 || 0) },
            { label: '60+ dias', valor: parseFloat(ar.d60_plus || 0) }
        ];

        const aging_pagar = [
            { label: 'Vencido no período', valor: parseFloat(ap.vencido_periodo || 0), red: true },
            { label: '0-15 dias', valor: parseFloat(ap.d0_15 || 0) },
            { label: '16-30 dias', valor: parseFloat(ap.d16_30 || 0) },
            { label: '31-60 dias', valor: parseFloat(ap.d31_60 || 0) },
            { label: '60+ dias', valor: parseFloat(ap.d60_plus || 0) }
        ];

        const payload = {
            saldo_atual: recebidos - pagos,
            contas_receber: a_receber,
            contas_pagar: a_pagar,
            receber_vencido: receber_vencido,
            pagar_vencido: pagar_vencido,
            recebimentos_realizados: recebidos,
            pagamentos_realizados: pagos,
            inadimplencia_pct: Number(inadimplencia_pct.toFixed(1)),
            projecao_fluxo,
            evolucao_fluxo_meses,
            evolucao_fluxo_dias,
            evolucao_fluxo: evolucao_fluxo_dias,
            ultimas_pagas: ultimasPagas,
            ultimas_recebidas: ultimasRecebidas,
            aging_receber,
            aging_pagar
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/bi/financial/cash-flow (Mocked placeholder pending complex daily group by)
router.get('/financial/cash-flow', async (req, res, next) => {
    try {
        // Return an empty array for now to let frontend use the placeholder or show empty state
        res.json({
            dre_resumo: {
                receita_operacional: 0,
                custos_operacionais: 0,
                despesas_fixas: 0,
                ebitda: 0,
                lucro_liquido: 0,
                margem_liquida_pct: 0
            },
            fluxo_caixa: []
        });
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: CUSTOMER ANALYTICS & RADAR 360
// ==========================================

// GET /api/bi/customer/analytics
router.get('/customer/analytics', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('customer-analytics', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id;
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(req.query.vendedor_id, 4 + df.params.length, 'v', req.user?.allowedSellers);
        
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const [{ rows: atv }, { rows: tot }, { rows: risco }] = await Promise.all([
            // 1. Clientes ativos e faturamento no período
            db.query(`
                SELECT
                    COUNT(DISTINCT v.cliente_id_firebird) AS ativos,
                    COALESCE(SUM(${cfopUtil.getFaturamentoExpr('v')}), 0) AS faturamento
                FROM dash_vendas v
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
            `, [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params, ...vf.params]),

            // 2. Total e novos clientes
            db.query(`
                SELECT 
                    COUNT(*) AS totais,
                    SUM(CASE WHEN c.data_cadastro >= $2 AND c.data_cadastro <= $3 THEN 1 ELSE 0 END) AS novos
                FROM dash_clientes c
                WHERE c.tenant_id = $1 AND c.ativo = true
                  AND (c.tipo IS NULL OR UPPER(TRIM(c.tipo)) NOT IN ('FORNECEDOR', 'FORNECEDORES', 'FORNEC'))
                  AND EXISTS (SELECT 1 FROM dash_vendas vx WHERE vx.cliente_id_firebird = c.id_firebird AND vx.tenant_id = c.tenant_id)
                  AND EXISTS (SELECT 1 FROM dash_financeiro fx WHERE fx.cliente_id_firebird = c.id_firebird AND fx.tenant_id = c.tenant_id)
            `, [tenantId, toSafeSqlString(start), toSafeSqlString(end)]),

            // 3. Top 50 clientes em risco (pré-agregado em dash_vendas com HAVING MAX(data) < $2)
            db.query(`
                WITH vendas_cli AS (
                    SELECT 
                        v.cliente_id_firebird,
                        MAX(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) AS ultima_compra,
                        SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS ltv
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter}
                      ${df.clause}
                      ${vf.clause}
                    GROUP BY v.cliente_id_firebird
                    HAVING MAX(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) < $2
                )
                SELECT c.id_firebird, c.nome, vc.ultima_compra, vc.ltv
                FROM vendas_cli vc
                JOIN dash_clientes c ON c.id_firebird = vc.cliente_id_firebird AND c.tenant_id = $1
                WHERE c.tenant_id = $1 AND c.ativo = true
                  AND (c.tipo IS NULL OR UPPER(TRIM(c.tipo)) NOT IN ('FORNECEDOR', 'FORNECEDORES', 'FORNEC'))
                  AND EXISTS (SELECT 1 FROM dash_financeiro fx WHERE fx.cliente_id_firebird = c.id_firebird AND fx.tenant_id = c.tenant_id)
                ORDER BY vc.ultima_compra DESC, vc.ltv DESC
                LIMIT 50
            `, [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params, ...vf.params])
        ]);

        const total_clientes = parseInt(tot[0].totais || 0);
        const clientes_ativos = parseInt(atv[0].ativos || 0);
        const faturamento_periodo = parseFloat(atv[0].faturamento || 0);
        const valor_medio_cliente = clientes_ativos > 0 ? Math.round((faturamento_periodo / clientes_ativos) * 100) / 100 : 0;
        const retencao_pct = total_clientes > 0 ? (clientes_ativos / total_clientes) * 100 : 0;
        const novos = parseInt(tot[0].novos || 0);

        const payload = {
            customer_overview: {
                total_clientes,
                clientes_ativos,
                clientes_novos: novos,
                clientes_em_crescimento: 0,
                clientes_em_queda: 0,
                clientes_inativos: total_clientes - clientes_ativos,
                taxa_retencao_pct: retencao_pct,
                valor_medio_cliente
            },
            top_clientes: [],
            clientes_sem_comprar: risco.map(r => ({
                cliente_id: r.id_firebird,
                nome: r.nome,
                ultima_compra: r.ultima_compra,
                dias_sem_comprar: Math.floor((new Date() - new Date(r.ultima_compra)) / (1000 * 60 * 60 * 24)),
                faturamento_historico: parseFloat(r.ltv),
                frequencia_dias: 30,
                risco_churn_pct: 50.0
            }))
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/bi/customer/list
router.get('/customer/list', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('customer-list', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const search = req.query.search || req.query.q || '';
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 1000);
        const offset = parseInt(req.query.offset, 10) || 0;
        const cidade = req.query.cidade;
        const comSaldo = req.query.com_saldo;
        const ordenacao = req.query.ordenacao || 'nome_asc';
        const vendedorId = req.query.vendedor_id;
        const deptoId = req.query.depto_id;
        const statusCliente = req.query.status;

        const salesFilter = cfopUtil.getSalesFilterClause('v');

        let binds = [tenantId];
        let bIdx = 2;

        let mainWhere = [
            'c.tenant_id = $1',
            "(c.tipo IS NULL OR UPPER(TRIM(c.tipo)) NOT IN ('FORNECEDOR', 'FORNECEDORES', 'FORNEC', '2'))"
        ];

        if (statusCliente && String(statusCliente).toUpperCase() === 'INATIVO') {
            mainWhere.push('c.ativo = false');
        } else if (statusCliente && String(statusCliente).toUpperCase() === 'TODOS') {
            // Inclui ativos e inativos
        } else {
            mainWhere.push('c.ativo = true');
        }

        if (search && search.trim().length > 0) {
            mainWhere.push(`(c.nome ILIKE $${bIdx} OR c.documento ILIKE $${bIdx} OR CAST(c.id_firebird AS TEXT) ILIKE $${bIdx} OR c.cidade ILIKE $${bIdx} OR c.email ILIKE $${bIdx})`);
            binds.push(`%${search.trim()}%`);
            bIdx++;
        }

        if (cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS') {
            mainWhere.push(`UPPER(TRIM(c.cidade)) = UPPER(TRIM($${bIdx}))`);
            binds.push(cidade);
            bIdx++;
        }

        if (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && vendedorId !== 'TODOS') {
            const vf = buildVendedorFilter(vendedorId, bIdx, 'v_vend');
            if (vf.params.length > 0) {
                mainWhere.push(`EXISTS (SELECT 1 FROM dash_vendas v_vend WHERE v_vend.cliente_id_firebird = c.id_firebird AND v_vend.tenant_id = c.tenant_id ${vf.clause})`);
                binds.push(...vf.params);
                bIdx += vf.params.length;
            }
        }

        if (deptoId && deptoId !== 'todas' && deptoId !== 'all' && deptoId !== 'TODOS') {
            const df = buildDeptoFilter(deptoId, bIdx, 'v_dep');
            if (df.params.length > 0) {
                mainWhere.push(`EXISTS (SELECT 1 FROM dash_vendas v_dep WHERE v_dep.cliente_id_firebird = c.id_firebird AND v_dep.tenant_id = c.tenant_id ${df.clause})`);
                binds.push(...df.params);
                bIdx += df.params.length;
            }
        }

        if (comSaldo === 'true' || comSaldo === 'com_saldo' || comSaldo === 'com_saldo_devedor') {
            mainWhere.push(`EXISTS (
                SELECT 1 FROM dash_financeiro f 
                WHERE f.cliente_id_firebird = c.id_firebird 
                  AND f.tenant_id = c.tenant_id 
                  AND TRIM(f.tipo) = 'RECEBER' 
                  AND TRIM(f.status_pagamento) = 'ABERTO' 
                  AND (f.valor - COALESCE(f.valor_pago, 0)) > 0.01
            )`);
        } else if (comSaldo === 'false' || comSaldo === 'sem_saldo' || comSaldo === 'em_dia') {
            mainWhere.push(`NOT EXISTS (
                SELECT 1 FROM dash_financeiro f 
                WHERE f.cliente_id_firebird = c.id_firebird 
                  AND f.tenant_id = c.tenant_id 
                  AND TRIM(f.tipo) = 'RECEBER' 
                  AND TRIM(f.status_pagamento) = 'ABERTO' 
                  AND (f.valor - COALESCE(f.valor_pago, 0)) > 0.01
            )`);
        }

        // Total count
        const countQuery = `
            SELECT COUNT(DISTINCT c.id_firebird) as total
            FROM dash_clientes c
            WHERE ${mainWhere.join(' AND ')}
        `;
        const { rows: countRows } = await db.query(countQuery, binds);
        const total = parseInt(countRows[0]?.total || 0, 10);

        // Determinando ordenação SQL
        let orderClause = 'ORDER BY c.nome ASC';
        let outerOrderClause = 'ORDER BY mc.nome ASC';

        if (ordenacao === 'nome_desc') {
            orderClause = 'ORDER BY c.nome DESC';
            outerOrderClause = 'ORDER BY mc.nome DESC';
        } else if (ordenacao === 'cod_asc' || ordenacao === 'codigo_asc') {
            orderClause = 'ORDER BY c.id_firebird ASC';
            outerOrderClause = 'ORDER BY mc.cod ASC';
        } else if (ordenacao === 'cod_desc' || ordenacao === 'codigo_desc') {
            orderClause = 'ORDER BY c.id_firebird DESC';
            outerOrderClause = 'ORDER BY mc.cod DESC';
        } else if (ordenacao === 'saldo_desc') {
            outerOrderClause = 'ORDER BY saldo_devedor DESC, mc.nome ASC';
        } else if (ordenacao === 'ltv_desc') {
            outerOrderClause = 'ORDER BY ltv DESC, mc.nome ASC';
        } else if (ordenacao === 'pedidos_desc') {
            outerOrderClause = 'ORDER BY total_pedidos DESC, mc.nome ASC';
        } else if (ordenacao === 'recente' || ordenacao === 'ultima_compra_desc') {
            outerOrderClause = 'ORDER BY ultima_compra DESC NULLS LAST, mc.nome ASC';
        }

        // Fetch clients with aggregate stats
        let clientsQuery = '';
        if (['saldo_desc', 'ltv_desc', 'pedidos_desc', 'recente', 'ultima_compra_desc'].includes(ordenacao)) {
            // Se ordenar por agregação, agregamos nos clientes correspondentes e paginamos fora
            clientsQuery = `
                WITH base_clientes AS (
                    SELECT 
                        c.id_firebird as id,
                        c.id_firebird as cod,
                        c.nome,
                        c.documento,
                        c.cidade,
                        c.estado,
                        c.telefone,
                        c.email,
                        c.ativo,
                        c.tenant_id
                    FROM dash_clientes c
                    WHERE ${mainWhere.join(' AND ')}
                ),
                calculated AS (
                    SELECT 
                        mc.id,
                        mc.cod,
                        mc.nome,
                        mc.documento,
                        mc.cidade,
                        mc.estado,
                        mc.telefone,
                        mc.email,
                        mc.ativo,
                        COALESCE((
                            SELECT SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) 
                            FROM dash_vendas v 
                            WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                              ${salesFilter}
                        ), 0) as ltv,
                        COALESCE((
                            SELECT SUM(f.valor - COALESCE(f.valor_pago, 0))
                            FROM dash_financeiro f
                            WHERE f.cliente_id_firebird = mc.id AND f.tenant_id = mc.tenant_id
                              AND TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO'
                        ), 0) as saldo_devedor,
                        (
                            SELECT COUNT(DISTINCT v.id_firebird) 
                            FROM dash_vendas v 
                            WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                              ${salesFilter}
                        ) as total_pedidos,
                        (
                            SELECT MAX(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) 
                            FROM dash_vendas v 
                            WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                              ${salesFilter}
                        ) as ultima_compra,
                        (
                            SELECT TRIM(vend.nome)
                            FROM dash_vendas v
                            JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
                            WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                              ${salesFilter}
                            ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC
                            LIMIT 1
                        ) as vendedor_resp
                    FROM base_clientes mc
                )
                SELECT * FROM calculated
                ${outerOrderClause}
                LIMIT $${bIdx} OFFSET $${bIdx + 1}
            `;
        } else {
            // Ordenação padrão direto na CTE para máxima velocidade
            clientsQuery = `
                WITH matched_clientes AS (
                    SELECT 
                        c.id_firebird as id,
                        c.id_firebird as cod,
                        c.nome,
                        c.documento,
                        c.cidade,
                        c.estado,
                        c.telefone,
                        c.email,
                        c.ativo,
                        c.tenant_id
                    FROM dash_clientes c
                    WHERE ${mainWhere.join(' AND ')}
                    ${orderClause}
                    LIMIT $${bIdx} OFFSET $${bIdx + 1}
                )
                SELECT 
                    mc.id,
                    mc.cod,
                    mc.nome,
                    mc.documento,
                    mc.cidade,
                    mc.estado,
                    mc.telefone,
                    mc.email,
                    mc.ativo,
                    COALESCE((
                        SELECT SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) 
                        FROM dash_vendas v 
                        WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                          ${salesFilter}
                    ), 0) as ltv,
                    COALESCE((
                        SELECT SUM(f.valor - COALESCE(f.valor_pago, 0))
                        FROM dash_financeiro f
                        WHERE f.cliente_id_firebird = mc.id AND f.tenant_id = mc.tenant_id
                          AND TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO'
                    ), 0) as saldo_devedor,
                    (
                        SELECT COUNT(DISTINCT v.id_firebird) 
                        FROM dash_vendas v 
                        WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                          ${salesFilter}
                    ) as total_pedidos,
                    (
                        SELECT MAX(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) 
                        FROM dash_vendas v 
                        WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                          ${salesFilter}
                    ) as ultima_compra,
                    (
                        SELECT TRIM(vend.nome)
                        FROM dash_vendas v
                        JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
                        WHERE v.cliente_id_firebird = mc.id AND v.tenant_id = mc.tenant_id
                          ${salesFilter}
                        ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC
                        LIMIT 1
                    ) as vendedor_resp
                FROM matched_clientes mc
                ${outerOrderClause}
            `;
        }

        binds.push(limit, offset);
        const { rows: clientRows } = await db.query(clientsQuery, binds);

        // Busca lista de cidades e vendedores disponíveis para o filtro
        const [{ rows: cityRows }, { rows: sellerRows }] = await Promise.all([
            db.query(`
                SELECT DISTINCT TRIM(c.cidade) as cidade 
                FROM dash_clientes c 
                WHERE c.tenant_id = $1 AND c.cidade IS NOT NULL AND TRIM(c.cidade) != ''
                ORDER BY 1 ASC
            `, [tenantId]),
            db.query(`
                SELECT DISTINCT vd.id_firebird as id, TRIM(vd.nome) as nome
                FROM dash_vendedores vd
                WHERE vd.tenant_id = $1 AND vd.nome IS NOT NULL AND TRIM(vd.nome) != ''
                  ${getActiveSellerClause('vd')}
                  AND EXISTS (SELECT 1 FROM dash_vendas vx WHERE vx.tenant_id = vd.tenant_id AND vx.vendedor_id_firebird = vd.id_firebird)
                ORDER BY 2 ASC
            `, [tenantId])
        ]);
        const available_cities = cityRows.map(r => r.cidade);
        const available_sellers = sellerRows.map(r => ({ id: String(r.id), nome: r.nome }));

        const data = clientRows.map(r => ({
            id: r.id,
            cod: r.cod,
            nome: r.nome,
            documento: r.documento,
            cnpj: r.documento,
            cidade: r.cidade,
            estado: r.estado,
            telefone: r.telefone,
            email: r.email,
            vendedor_resp: r.vendedor_resp || '—',
            status: r.ativo ? 'ATIVO' : 'INATIVO',
            ltv: parseFloat(r.ltv || 0),
            saldo_devedor: parseFloat(r.saldo_devedor || 0),
            total_pedidos: parseInt(r.total_pedidos || 0, 10),
            ultima_compra: r.ultima_compra
        }));

        const payload = {
            data,
            total,
            available_cities,
            available_sellers,
            limit,
            offset
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/bi/customer/search
router.get('/customer/search', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const query = req.query.q?.toUpperCase() || '';
        
        if (!query || query.length < 2) {
            return res.json([]);
        }

        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const { rows } = await db.query(`
            WITH matched_clientes AS (
                SELECT id_firebird, nome, documento, tenant_id
                FROM dash_clientes
                WHERE tenant_id = $1 
                  AND (UPPER(nome) LIKE $2 OR documento LIKE $2 OR CAST(id_firebird AS TEXT) LIKE $2)
                  AND ativo = true
                  -- Excluir fornecedores puros (campo tipo sincronizado do ERP)
                  AND (tipo IS NULL OR UPPER(TRIM(tipo)) NOT IN ('FORNECEDOR', 'FORNECEDORES', 'FORNEC'))
                ORDER BY nome ASC
                LIMIT 15
            )
            SELECT 
                c.id_firebird as id, 
                c.nome, 
                c.documento as cnpj,
                COALESCE((
                    SELECT SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) 
                    FROM dash_vendas v 
                    WHERE v.cliente_id_firebird = c.id_firebird AND v.tenant_id = c.tenant_id
                      ${salesFilter}
                ), 0) as ltv,
                (
                    SELECT MAX(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) 
                    FROM dash_vendas v 
                    WHERE v.cliente_id_firebird = c.id_firebird AND v.tenant_id = c.tenant_id
                      ${salesFilter}
                ) as ultima_compra
            FROM matched_clientes c
            ORDER BY c.nome ASC
        `, [tenantId, `%${query}%`]);

        // Calcula risco_churn basico no runtime para o Mini-Card
        const now = new Date();
        const results = rows.map(r => {
            let churnRisk = 0;
            if (r.ultima_compra) {
                const diffTime = Math.abs(now.getTime() - new Date(r.ultima_compra).getTime());
                const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
                if (diffDays > 90) churnRisk = 95;
                else if (diffDays > 60) churnRisk = 75;
                else if (diffDays > 30) churnRisk = 40;
                else churnRisk = 10;
            } else {
                churnRisk = 100; // Nunca comprou
            }
            return { ...r, ltv: parseFloat(r.ltv), risco_churn_pct: churnRisk };
        });

        res.json(results);
    } catch (err) { next(err); }
});

router.get('/customer/radar-360', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('radar-360', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const searchId = req.query.id; // Expecting a customer ID

        if (!searchId) {
            return res.json({
                dna: { cliente_id: 0, nome: "Busque um cliente", documento: "-", cidade: "-", estado: "-", data_cadastro: new Date(), status: "INATIVO", ltv: 0, qtd_pedidos: 0 },
                behavior: { produto_favorito: "-", marca_favorita: "-", ticket_medio_historico: 0, frequencia_dias: 0 },
                risk_assessment: { risco_churn_pct: 0, tendencia: "ESTAVEL", ultima_compra: null, dias_sem_comprar: 0 },
                order_history: []
            });
        }

        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const { start, end } = await getBiDateRange(req, tenantId);
        const startStr = toSafeSqlString(start);
        const endStr = toSafeSqlString(end);

        // Cache das top categorias da empresa (evita varrer todo dash_vendas_itens a cada abertura de ficha)
        const topCatsCacheKey = `bi:tenant-top-cats:${tenantId}`;
        let tenantTopCatsPromise = Promise.resolve(getCache(topCatsCacheKey));
        if (!getCache(topCatsCacheKey)) {
            tenantTopCatsPromise = db.query(`
                SELECT COALESCE(NULLIF(TRIM(p.categoria), ''), 'GERAL') AS nome, COUNT(*) AS total_cat
                FROM dash_produtos p
                WHERE p.tenant_id = $1 AND p.ativo = true AND p.categoria IS NOT NULL AND TRIM(p.categoria) != ''
                GROUP BY 1
                ORDER BY total_cat DESC
                LIMIT 25
            `, [tenantId]).then(r => {
                const list = r.rows.map(row => row.nome);
                setCache(topCatsCacheKey, list, 600);
                return list;
            });
        }

        const [
            { rows: c },
            { rows: vInfo },
            { rows: allSellers },
            { rows: heatmap },
            { rows: monthlySales },
            { rows: topItemsConsolidated },
            { rows: history },
            { rows: finClient },
            tenantTopCats
        ] = await Promise.all([
            // 1. Dados do Cliente
            db.query(`SELECT * FROM dash_clientes WHERE tenant_id = $1 AND id_firebird = $2`, [tenantId, searchId]),

            // 2. LTV e Ticket Médio Histórico (Lifetime)
            db.query(`
                SELECT 
                    COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) as ltv,
                    COUNT(DISTINCT v.id_firebird) as total_pedidos,
                    MAX(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) as ultima_compra
                FROM dash_vendas v
                WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2 
                  ${salesFilter}
            `, [tenantId, searchId]),

            // 3. Vendedor Estrela e vendedores vinculados (Filtrado por data)
            db.query(`
                SELECT vend.nome AS vendedor, SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) as total_vendido
                FROM dash_vendas v
                LEFT JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2 AND vend.nome IS NOT NULL AND vend.nome != ''
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $3 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $4
                  ${salesFilter}
                GROUP BY vend.nome
                ORDER BY total_vendido DESC
            `, [tenantId, searchId, startStr, endStr]),

            // 4. Melhor Horário (Densidade)
            db.query(`
                SELECT EXTRACT(HOUR FROM v.data_hora_proc) as hora, COUNT(*) as qtd
                FROM dash_vendas v
                WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2 AND v.data_hora_proc IS NOT NULL
                  ${salesFilter}
                GROUP BY hora
                ORDER BY qtd DESC
                LIMIT 1
            `, [tenantId, searchId]),

            // 5. Sazonalidade de Compras (Distribuição Mensal - Histórico)
            db.query(`
                SELECT 
                    EXTRACT(MONTH FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) as mes, 
                    SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) as total
                FROM dash_vendas v
                WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2
                  ${salesFilter}
                GROUP BY mes
                ORDER BY mes ASC
            `, [tenantId, searchId]),

            // 6. Top 5 Produtos + Top 5 Grupos + Top 5 Marcas + Categorias compradas consolidados em 1 único scan dos itens do cliente
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) AS sign
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $3 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $4
                      ${salesFilter}
                ),
                ib AS MATERIALIZED (
                    SELECT
                        COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'Sem Nome') AS prod_nome,
                        COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), ''), 'S/ GRUPO') AS grupo_nome,
                        COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') AS marca_nome,
                        (vi.quantidade * vf.sign) AS qtd,
                        (vf.sign * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) AS total
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                )
                SELECT
                    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
                        SELECT prod_nome AS nome, SUM(qtd) AS qtd, SUM(total) AS total FROM ib GROUP BY 1 ORDER BY total DESC LIMIT 5
                    ) t) AS top_produtos,
                    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
                        SELECT grupo_nome AS nome, SUM(qtd) AS qtd, SUM(total) AS total FROM ib GROUP BY 1 ORDER BY total DESC LIMIT 5
                    ) t) AS top_grupos,
                    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
                        SELECT marca_nome AS nome, SUM(qtd) AS qtd, SUM(total) AS total FROM ib GROUP BY 1 ORDER BY total DESC LIMIT 5
                    ) t) AS top_marcas,
                    (SELECT COALESCE(json_agg(DISTINCT grupo_nome), '[]'::json) FROM ib) AS bought_categories
            `, [tenantId, searchId, startStr, endStr]),

            // 7. Order History (Filtrado pelo período selecionado)
            db.query(`
                SELECT 
                    v.id_firebird as id, 
                    v.numero_pedido as numero_nota, 
                    COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) as data_emissao,
                    TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'DD/MM/YYYY') as data_emissao_fmt,
                    COALESCE(NULLIF(TRIM(vend.nome), ''), 'Sem Vendedor') as vendedor_nome, 
                    (v.valor_total - COALESCE(v.valor_desconto, 0)) as valor_total, 
                    v.status 
                FROM dash_vendas v
                LEFT JOIN dash_vendedores vend ON vend.id_firebird = v.vendedor_id_firebird AND vend.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $3
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $4
                  ${salesFilter}
                ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC
                LIMIT 200
            `, [tenantId, searchId, startStr, endStr]),

            // 8. Saldo Devedor Financeiro
            db.query(`
                SELECT COALESCE(SUM(f.valor - COALESCE(f.valor_pago, 0)), 0) as saldo_devedor
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 AND f.cliente_id_firebird = $2
                  AND TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO'
            `, [tenantId, searchId]),

            // 9. Top categorias da empresa cacheadas
            tenantTopCatsPromise
        ]);
        
        if (c.length === 0) return res.status(404).json({ error: 'Cliente não encontrado' });

        const cliente = c[0];
        const ltv = parseFloat(vInfo[0].ltv);
        const qtd_pedidos = parseInt(vInfo[0].total_pedidos);
        const ticket_medio_historico = qtd_pedidos > 0 ? ltv / qtd_pedidos : 0;
        const ultima_compra = vInfo[0].ultima_compra;
        const now = new Date();
        const dias_sem_comprar = ultima_compra ? Math.floor((now - new Date(ultima_compra)) / (1000 * 60 * 60 * 24)) : 999;

        // Risco Churn básico (baseado nos 45 dias médios do varejo)
        let risco_churn_pct = 0;
        if (dias_sem_comprar > 90) risco_churn_pct = 95;
        else if (dias_sem_comprar > 45) risco_churn_pct = 60;
        else if (dias_sem_comprar > 30) risco_churn_pct = 30;

        const vendedor_estrela = allSellers.length > 0 ? allSellers[0].vendedor : 'N/A';
        const melhor_horario = heatmap.length > 0 ? `${String(heatmap[0].hora).padStart(2, '0')}:00` : 'N/A';

        const mesesNomes = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
        const sazonalidade = Array.from({ length: 12 }, (_, i) => {
            const mNum = i + 1;
            const match = monthlySales.find(m => parseInt(m.mes, 10) === mNum);
            return {
                mes: mesesNomes[i],
                total: match ? parseFloat(match.total || 0) : 0
            };
        });

        let mesMaior = 'N/A';
        let mesMenor = 'N/A';
        if (monthlySales.length > 0) {
            const sorted = [...monthlySales].sort((a, b) => parseFloat(b.total) - parseFloat(a.total));
            mesMaior = mesesNomes[parseInt(sorted[0].mes, 10) - 1];
            mesMenor = mesesNomes[parseInt(sorted[sorted.length - 1].mes, 10) - 1];
        }

        const topItemsRow = topItemsConsolidated[0] || {};
        const topProdutos = topItemsRow.top_produtos || [];
        const topGrupos = topItemsRow.top_grupos || [];
        const topMarcas = topItemsRow.top_marcas || [];
        const boughtCategoriesSet = new Set((topItemsRow.bought_categories || []).map(x => String(x || '').toUpperCase().trim()));

        const productsShare = topProdutos.map(p => ({
            nome: p.nome || 'Desconhecido',
            qtd: parseInt(p.qtd || 0, 10),
            total: parseFloat(p.total || 0),
            pct: ltv > 0 ? (parseFloat(p.total) / ltv) * 100 : 0
        }));

        const groupsShare = topGrupos.map(g => ({
            nome: g.nome || 'Desconhecido',
            qtd: parseInt(g.qtd || 0, 10),
            total: parseFloat(g.total || 0),
            pct: ltv > 0 ? (parseFloat(g.total) / ltv) * 100 : 0
        }));

        const brandsShare = topMarcas.map(m => ({
            nome: m.nome || 'Desconhecido',
            qtd: parseInt(m.qtd || 0, 10),
            total: parseFloat(m.total || 0),
            pct: ltv > 0 ? (parseFloat(m.total) / ltv) * 100 : 0
        }));

        const upsell_oportunidades = (tenantTopCats || [])
            .filter(cat => !boughtCategoriesSet.has(String(cat || '').toUpperCase().trim()))
            .slice(0, 3);

        // Tempo de Cliente
        const dataCadastro = cliente.data_cadastro ? new Date(cliente.data_cadastro) : new Date();
        const diffYears = now.getFullYear() - dataCadastro.getFullYear();
        let diffMonths = now.getMonth() - dataCadastro.getMonth();
        let totalMonths = diffYears * 12 + diffMonths;
        let tempo_cliente = '';
        if (totalMonths >= 12) {
            const yrs = Math.floor(totalMonths / 12);
            const mths = totalMonths % 12;
            tempo_cliente = `${yrs} ${yrs > 1 ? 'anos' : 'ano'}${mths > 0 ? ` e ${mths} ${mths > 1 ? 'meses' : 'mês'}` : ''}`;
        } else {
            tempo_cliente = `${totalMonths} ${totalMonths > 1 ? 'meses' : 'mês'}`;
        }

        const saldo_devedor = parseFloat(finClient[0]?.saldo_devedor || 0);

        const payload = {
            dna: {
                cliente_id: cliente.id_firebird,
                nome: cliente.nome,
                documento: cliente.documento,
                cidade: cliente.cidade ? String(cliente.cidade).trim() : '',
                estado: cliente.estado ? String(cliente.estado).trim() : '',
                data_cadastro: cliente.data_cadastro,
                status: cliente.ativo ? "ATIVO" : "INATIVO",
                ltv,
                qtd_pedidos,
                saldo_devedor,
                telefone: cliente.telefone,
                email: cliente.email,
                tempo_cliente,
                dias_sem_comprar,
                ultima_compra
            },
            behavior: {
                produto_favorito: productsShare[0]?.nome || "Sem histórico",
                marca_favorita: brandsShare[0]?.nome || "Sem histórico",
                ticket_medio_historico,
                frequencia_dias: 25,
                melhor_horario,
                sazonalidade,
                mes_maior_volume: mesMaior,
                mes_menor_volume: mesMenor
            },
            rfm: {
                recencia: dias_sem_comprar <= 15 ? 5 : dias_sem_comprar <= 30 ? 4 : dias_sem_comprar <= 60 ? 3 : dias_sem_comprar <= 90 ? 2 : 1,
                frequencia: qtd_pedidos >= 20 ? 5 : qtd_pedidos >= 10 ? 4 : qtd_pedidos >= 5 ? 3 : qtd_pedidos >= 2 ? 2 : 1,
                monetario: ltv >= 10000 ? 5 : ltv >= 5000 ? 4 : ltv >= 2000 ? 3 : ltv >= 500 ? 2 : 1
            },
            affinity: {
                vendedor_estrela,
                vendedores: allSellers.map(s => ({
                    nome: s.vendedor ? String(s.vendedor).trim() : 'N/A',
                    total: parseFloat(s.total_vendido || 0),
                    pct: ltv > 0 ? (parseFloat(s.total_vendido) / ltv) * 100 : 0
                }))
            },
            upsell: {
                oportunidades: upsell_oportunidades
            },
            top_lists: {
                produtos: productsShare,
                grupos: groupsShare,
                marcas: brandsShare
            },
            risk_assessment: {
                risco_churn_pct,
                tendencia: risco_churn_pct > 50 ? "QUEDA" : "CRESCIMENTO",
                ultima_compra,
                dias_sem_comprar
            },
            order_history: history.map(h => ({
                id: h.id,
                numero_nota: h.numero_nota,
                data_emissao: h.data_emissao_fmt || (h.data_emissao ? new Date(h.data_emissao).toLocaleDateString('pt-BR') : ''),
                vendedor_nome: h.vendedor_nome,
                valor_total: parseFloat(h.valor_total),
                status: h.status
            }))
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: COMPARATIVE ANALYSIS (RENTABILIDADE)
// ==========================================

// GET /api/bi/comparative/summary
router.get('/comparative/summary', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('comparative-summary', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;

        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextParamIndex = 4 + df.params.length;

        const vf = buildVendedorFilter(vendedorId, nextParamIndex, 'v', req.user?.allowedSellers);
        nextParamIndex += vf.params.length;

        const cf = buildCidadeFilter(cidade, nextParamIndex, 'c');
        nextParamIndex += cf.params.length;

        const needsCidadeJoin = (cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS');
        const cidadeJoin = needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';

        const baseParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params, ...vf.params, ...cf.params];

        // Devoluções consolidadas por dimensão para paridade 100% com Visão Estratégica
        const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
        let devIdx = 4 + dfDev.params.length;
        const vfDev = buildVendedorFilter(vendedorId, devIdx, 'v2', req.user?.allowedSellers);
        devIdx += vfDev.params.length;
        const cfDev = buildCidadeFilter(cidade, devIdx, 'c2');
        const devParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...dfDev.params, ...vfDev.params, ...cfDev.params];

        const devConsolidatedQuery = `
            WITH dev_base AS MATERIALIZED (
                SELECT
                    d.valor,
                    v2.vendedor_id_firebird,
                    COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor ' || COALESCE(v2.vendedor_id_firebird::text, '?')) AS vend_nome,
                    COALESCE(NULLIF(UPPER(TRIM(c2.cidade)), ''), 'NÃO INFORMADA') AS cid_nome,
                    NULLIF(TRIM(p2.marca), '') AS marca_nome,
                    NULLIF(TRIM(p2.categoria), '') AS grupo_nome
                FROM dash_devolucoes d
                LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                LEFT JOIN dash_vendedores vend ON vend.id_firebird = v2.vendedor_id_firebird AND vend.tenant_id = d.tenant_id
                LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = d.tenant_id
                LEFT JOIN dash_produtos p2 ON p2.id_firebird = d.produto_id_firebird AND p2.tenant_id = d.tenant_id
                WHERE d.tenant_id = $1
                  AND d.data_devolucao >= $2
                  AND d.data_devolucao <= $3
                  ${dfDev.clause}
                  ${vfDev.clause}
                  ${cfDev.clause}
                  ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
            )
            SELECT
                COALESCE((SELECT SUM(valor) FROM dev_base), 0) AS total_dev,
                COALESCE((SELECT json_agg(t) FROM (SELECT vend_nome AS nome, SUM(valor) AS dev FROM dev_base GROUP BY 1) t), '[]'::json) AS dev_vends,
                COALESCE((SELECT json_agg(t) FROM (SELECT cid_nome AS nome, SUM(valor) AS dev FROM dev_base GROUP BY 1) t), '[]'::json) AS dev_cids,
                COALESCE((SELECT json_agg(t) FROM (SELECT UPPER(marca_nome) AS nome, SUM(valor) AS dev FROM dev_base WHERE marca_nome IS NOT NULL GROUP BY 1) t), '[]'::json) AS dev_marcas,
                COALESCE((SELECT json_agg(t) FROM (SELECT UPPER(grupo_nome) AS nome, SUM(valor) AS dev FROM dev_base WHERE grupo_nome IS NOT NULL GROUP BY 1) t), '[]'::json) AS dev_grupos
        `;

        const colors = ['#0EA5E9', '#10B981', '#3B82F6', '#14B8A6', '#06B6D4', '#22C55E', '#84CC16', '#F59E0B', '#EAB308', '#F97316', '#EF4444', '#F43F5E', '#F472B6'];

        // Query 1: Overview + Vendedores + Cidades em uma única leitura materializada de dash_vendas + dash_vendas_itens
        const salesCostQuery = `
            WITH vf AS MATERIALIZED (
                SELECT 
                    v.id_firebird,
                    v.tenant_id,
                    v.vendedor_id_firebird,
                    v.cliente_id_firebird,
                    ${cfopUtil.getFaturamentoExpr('v')} AS valor_liq,
                    v.valor_total,
                    v.valor_custo
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            ),
            ic AS MATERIALIZED (
                SELECT 
                    vi.venda_id_firebird,
                    SUM(
                        CASE 
                            WHEN COALESCE(vi.custo_unitario, 0) > 0 THEN vi.custo_unitario * vi.quantidade
                            WHEN COALESCE(p.custo, 0) > 0 THEN p.custo * vi.quantidade
                            ELSE (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) * 0.70
                        END
                    ) AS custo_itens
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                GROUP BY vi.venda_id_firebird
            ),
            vc AS MATERIALIZED (
                SELECT 
                    vf.id_firebird,
                    vf.vendedor_id_firebird,
                    vf.cliente_id_firebird,
                    vf.valor_liq,
                    (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) *
                    COALESCE(
                        ic.custo_itens,
                        CASE 
                            WHEN ABS(COALESCE(vf.valor_custo, 0)) > 0 AND ABS(vf.valor_custo) <= ABS(vf.valor_liq) * 1.5 THEN ABS(vf.valor_custo)
                            ELSE ABS(vf.valor_liq) * 0.70
                        END
                    ) AS custo_real
                FROM vf
                LEFT JOIN ic ON ic.venda_id_firebird = vf.id_firebird
            ),
            ov AS (
                SELECT 
                    COALESCE(SUM(valor_liq), 0) AS faturamento,
                    COALESCE(SUM(custo_real), 0) AS custo
                FROM vc
            ),
            vend_agg AS (
                SELECT 
                    COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor ' || COALESCE(vc.vendedor_id_firebird::text, '?')) AS nome,
                    SUM(vc.valor_liq) AS vendas,
                    SUM(vc.custo_real) AS custo
                FROM vc
                LEFT JOIN dash_vendedores vend ON vend.id_firebird = vc.vendedor_id_firebird AND vend.tenant_id = $1
                WHERE 1=1 ${getActiveSellerClause('vend')}
                GROUP BY vc.vendedor_id_firebird, TRIM(vend.nome)
                ORDER BY vendas DESC
                LIMIT 15
            ),
            cid_agg AS (
                SELECT 
                    COALESCE(NULLIF(UPPER(TRIM(c.cidade)), ''), 'NÃO INFORMADA') AS nome,
                    SUM(vc.valor_liq) AS vendas,
                    SUM(vc.custo_real) AS custo
                FROM vc
                LEFT JOIN dash_clientes c ON c.id_firebird = vc.cliente_id_firebird AND c.tenant_id = $1
                GROUP BY 1
                ORDER BY vendas DESC
                LIMIT 15
            )
            SELECT 
                (SELECT row_to_json(ov) FROM ov) AS overview_row,
                COALESCE((SELECT json_agg(vend_agg) FROM vend_agg), '[]'::json) AS vends_rows,
                COALESCE((SELECT json_agg(cid_agg) FROM cid_agg), '[]'::json) AS cids_rows
        `;

        // Query 2: Marcas + Grupos com rateio proporcional de desconto do cabeçalho
        const itemsGroupQuery = `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.valor_total, ${cfopUtil.getFaturamentoExpr('v')} AS valor_liq
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            ),
            itens_base AS MATERIALIZED (
                SELECT 
                    COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), '')) AS marca_nome,
                    COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), '')) AS grupo_nome,
                    CASE
                        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                            vf.valor_liq * (
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                            )
                        ELSE
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                    END AS venda_item,
                    (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) *
                    CASE 
                        WHEN COALESCE(vi.custo_unitario, 0) > 0 THEN vi.custo_unitario * vi.quantidade
                        WHEN COALESCE(p.custo, 0) > 0 THEN p.custo * vi.quantidade
                        ELSE (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) * 0.70
                    END AS custo_item
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            ),
            marcas_agg AS (
                SELECT 
                    marca_nome AS nome,
                    SUM(venda_item) AS vendas,
                    SUM(custo_item) AS custo
                FROM itens_base
                WHERE marca_nome IS NOT NULL
                GROUP BY 1
                ORDER BY vendas DESC
                LIMIT 25
            ),
            grupos_agg AS (
                SELECT 
                    grupo_nome AS nome,
                    SUM(venda_item) AS vendas,
                    SUM(custo_item) AS custo
                FROM itens_base
                WHERE grupo_nome IS NOT NULL
                GROUP BY 1
                ORDER BY vendas DESC
                LIMIT 25
            )
            SELECT 
                COALESCE((SELECT json_agg(marcas_agg) FROM marcas_agg), '[]'::json) AS marcas_rows,
                COALESCE((SELECT json_agg(grupos_agg) FROM grupos_agg), '[]'::json) AS grupos_rows
        `;

        const [salesCostRes, itemsGroupRes, devConsRes] = await Promise.all([
            db.query(salesCostQuery, baseParams),
            db.query(itemsGroupQuery, baseParams),
            db.query(devConsolidatedQuery, devParams)
        ]);

        const devCons = devConsRes.rows[0] || {};
        const totalDev = parseFloat(devCons.total_dev || 0);
        const buildDevMap = (rowsList, upperKey = false) => {
            const m = new Map();
            for (const row of (rowsList || [])) {
                if (!row?.nome) continue;
                const key = upperKey ? String(row.nome).trim().toUpperCase() : String(row.nome).trim();
                m.set(key, (m.get(key) || 0) + parseFloat(row.dev || 0));
            }
            return m;
        };
        const devVendMap = buildDevMap(devCons.dev_vends, false);
        const devCidMap = buildDevMap(devCons.dev_cids, true);
        const devMarcaMap = buildDevMap(devCons.dev_marcas, true);
        const devGrupoMap = buildDevMap(devCons.dev_grupos, true);

        const ovRow = salesCostRes.rows[0]?.overview_row || {};
        const faturamento = parseFloat(ovRow.faturamento || 0) - totalDev;
        const custo = parseFloat(ovRow.custo || 0);
        const lucro = faturamento - custo;
        const margem_pct = faturamento > 0 ? (lucro / faturamento) * 100 : 0;

        const marcas = itemsGroupRes.rows[0]?.marcas_rows || [];
        const marcaData = marcas.map((m) => {
            const devM = devMarcaMap.get(String(m.nome || '').trim().toUpperCase()) || 0;
            const m_vendas = parseFloat(m.vendas || 0) - devM;
            const m_custo = parseFloat(m.custo || 0);
            const m_lucro = m_vendas - m_custo;
            return {
                name: m.nome,
                vendas: m_vendas,
                custo: m_custo,
                lucro: m_lucro,
                luc_pct: m_vendas > 0 ? (m_lucro / m_vendas) * 100 : 0
            };
        }).sort((a, b) => b.vendas - a.vendas).slice(0, 15).map((m, i) => ({ ...m, rank: i + 1, color: colors[i % colors.length] }));

        const grupos = itemsGroupRes.rows[0]?.grupos_rows || [];
        const grupoData = grupos.map((g) => {
            const devG = devGrupoMap.get(String(g.nome || '').trim().toUpperCase()) || 0;
            const g_vendas = parseFloat(g.vendas || 0) - devG;
            const g_custo = parseFloat(g.custo || 0);
            const g_lucro = g_vendas - g_custo;
            return {
                name: g.nome,
                vendas: g_vendas,
                custo: g_custo,
                lucro: g_lucro,
                luc_pct: g_vendas > 0 ? (g_lucro / g_vendas) * 100 : 0
            };
        }).sort((a, b) => b.vendas - a.vendas).slice(0, 15).map((g, i) => ({ ...g, rank: i + 1 }));

        const vends = salesCostRes.rows[0]?.vends_rows || [];
        const vendedorData = vends.map((vd) => {
            const devV = devVendMap.get(String(vd.nome || '').trim()) || 0;
            const vd_vendas = parseFloat(vd.vendas || 0) - devV;
            const vd_custo = parseFloat(vd.custo || 0);
            const vd_lucro = vd_vendas - vd_custo;
            return {
                name: vd.nome,
                vendas: vd_vendas,
                custo: vd_custo,
                lucro: vd_lucro,
                luc_pct: vd_vendas > 0 ? (vd_lucro / vd_vendas) * 100 : 0
            };
        }).sort((a, b) => b.vendas - a.vendas).map((vd, i) => ({ ...vd, rank: i + 1, color: colors[i % colors.length] }));

        const cids = salesCostRes.rows[0]?.cids_rows || [];
        const cidadeData = cids.map((cid) => {
            const devC = devCidMap.get(String(cid.nome || '').trim().toUpperCase()) || 0;
            const cid_vendas = parseFloat(cid.vendas || 0) - devC;
            const cid_custo = parseFloat(cid.custo || 0);
            const cid_lucro = cid_vendas - cid_custo;
            return {
                name: cid.nome,
                vendas: cid_vendas,
                custo: cid_custo,
                lucro: cid_lucro,
                luc_pct: cid_vendas > 0 ? (cid_lucro / cid_vendas) * 100 : 0
            };
        }).sort((a, b) => b.vendas - a.vendas).map((cid, i) => ({ ...cid, rank: i + 1, color: colors[i % colors.length] }));

        const payload = {
            overview: {
                faturamento,
                custo,
                lucro,
                margem_pct
            },
            marcaData,
            grupoData,
            vendedorData,
            cidadeData
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: METAS E FORNECEDORES
// ==========================================

/**
 * Helper: resolve vendedor_id seja numérico ou nome de vendedor (evita 0 silencioso se o front enviar nome).
 */
async function resolveSellerIdParam(tenantId, rawVendedor) {
    if (!rawVendedor || rawVendedor === 'todas' || rawVendedor === 'all' || rawVendedor === 'TODOS' || rawVendedor === 'undefined' || rawVendedor === 'null') {
        return null;
    }
    const trimmed = String(rawVendedor).trim();
    if (/^\d+$/.test(trimmed)) {
        return parseInt(trimmed, 10);
    }
    const { rows } = await db.query(
        `SELECT id_firebird FROM dash_vendedores WHERE tenant_id = $1 AND UPPER(TRIM(nome)) = UPPER(TRIM($2)) LIMIT 1`,
        [tenantId, trimmed]
    );
    return rows.length > 0 ? Number(rows[0].id_firebird) : -1;
}

router.get('/goals/summary', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const allowedSellers = req.user?.allowedSellers ?? null;
        const allowedBrands = req.user?.allowedBrands ?? null;

        const rawVendedor = req.query.vendedor_id;
        const resolvedSellerId = await resolveSellerIdParam(tenantId, rawVendedor);

        // Fail-closed RLS: vendedor solicitando outro vendedor_id recebe HTTP 403 imediatamente
        if (Array.isArray(allowedSellers)) {
            if (resolvedSellerId !== null && !allowedSellers.map(Number).includes(Number(resolvedSellerId))) {
                return res.status(403).json({
                    error: 'Acesso negado: você não tem permissão para consultar metas de outro vendedor (RLS).',
                    code: 'FORBIDDEN_RLS_SELLER',
                });
            }
        }

        const cacheKey = buildBiCacheKey('goals-summary', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const { start, end } = await getBiDateRange(req, tenantId);
        const store = db.dbContext.getStore();
        const tzOffset = store ? store.tzOffset : -180;
        const anchorDate = new Date(Date.now() + (tzOffset * 60 * 1000));

        const deptoId = req.query.depto_id;
        const cidade = req.query.cidade;
        let marca = req.query.marca;
        if (!marca || marca === 'todas' || marca === 'all' || marca === 'TODOS' || marca === 'undefined' || marca === 'null') {
            marca = null;
        }

        const regras = await getRegrasMarcasMetas(tenantId);
        const brandLookup = await buildTenantBrandLookup(tenantId);

        const startStr = toSafeSqlString(start);
        const endStr = toSafeSqlString(end);
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextIdx = 4 + df.params.length;

        const sellerIdForFilter = resolvedSellerId !== null ? String(resolvedSellerId) : null;
        const vf = buildVendedorFilter(sellerIdForFilter, nextIdx, 'v', allowedSellers);
        nextIdx += vf.params.length;

        const cf = buildCidadeFilter(cidade, nextIdx, 'c');
        nextIdx += cf.params.length;

        const needsCidadeJoin = Boolean(cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS');
        const cidadeJoin = needsCidadeJoin
            ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id'
            : '';

        const baseParams = [tenantId, startStr, endStr, ...df.params, ...vf.params, ...cf.params];

        // Resolve filtro de marcas (filtro explícito marca e/ou RLS allowedBrands)
        let effectiveBrandNorms = null;
        let effectiveBrandIds = null;
        if (Array.isArray(allowedBrands)) {
            const norms = new Set();
            const ids = new Set();
            for (const bId of allowedBrands) {
                const grp = brandLookup.byId.get(Number(bId));
                if (grp) {
                    norms.add(grp.normalized);
                    grp.ids.forEach(id => ids.add(id));
                } else {
                    ids.add(Number(bId));
                }
            }
            effectiveBrandNorms = Array.from(norms);
            effectiveBrandIds = Array.from(ids);
        }
        if (marca) {
            const norm = normalizeBrandKey(marca);
            const grp = brandLookup.byNorm.get(norm);
            const matchedIds = grp ? grp.ids : [];
            if (effectiveBrandNorms !== null) {
                effectiveBrandNorms = effectiveBrandNorms.includes(norm) ? [norm] : [];
                const allowSet = new Set(effectiveBrandIds || []);
                effectiveBrandIds = matchedIds.filter(id => allowSet.has(id));
            } else {
                effectiveBrandNorms = [norm];
                effectiveBrandIds = matchedIds;
            }
        }
        const hasBrandScope = effectiveBrandNorms !== null;

        // 1. Meta Total Global (Hierarquia Seção 2.3)
        const metaTotal = await resolvePeriodMetaTotal(tenantId, {
            startDate: start,
            endDate: end,
            deptoId,
            vendedorId: resolvedSellerId,
            marca,
            allowedSellers,
            allowedBrands,
            metric: 'faturamento',
        });

        const { months } = getCoveredMonths(start, end);
        const monthKeys = months.map(m => `${m.year}-${String(m.month).padStart(2, '0')}`);

        // 2. Realizado Global (100% paridade com Visão Estratégica /estatisticas/overview)
        let realizadoGlobal = 0;
        let qtdItensGlobal = 0;

        if (!hasBrandScope) {
            // Sem filtro de marca: usa exatamente o mesmo SQL da Visão Estratégica (R$ 0,00 de diferença!)
            const devParams = [tenantId, startStr, endStr];
            let devNextIdx = 4;
            let devWhereExtra = '';
            if (df.clause) {
                const dfDev = buildDeptoFilter(deptoId, devNextIdx, 'v2');
                devWhereExtra += dfDev.clause;
                devParams.push(...dfDev.params);
                devNextIdx += dfDev.params.length;
            }
            if (vf.clause) {
                const vfDev = buildVendedorFilter(sellerIdForFilter, devNextIdx, 'v2', allowedSellers);
                devWhereExtra += vfDev.clause;
                devParams.push(...vfDev.params);
                devNextIdx += vfDev.params.length;
            }
            if (cf.clause) {
                const cfDev = buildCidadeFilter(cidade, devNextIdx, 'c2');
                devWhereExtra += cfDev.clause;
                devParams.push(...cfDev.params);
                devNextIdx += cfDev.params.length;
            }
            const devCidadeJoin = needsCidadeJoin
                ? 'LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = v2.tenant_id'
                : '';

            const [salesTotRes, devTotRes] = await Promise.all([
                db.query(
                    `WITH vf AS MATERIALIZED (
                        SELECT v.id_firebird, v.tenant_id, v.valor_total, v.valor_desconto
                        FROM dash_vendas v
                        ${cidadeJoin}
                        WHERE v.tenant_id = $1
                          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                          ${salesFilter}
                          ${df.clause}
                          ${vf.clause}
                          ${cf.clause}
                    )
                    SELECT
                        COALESCE((SELECT SUM(vf.valor_total - COALESCE(vf.valor_desconto, 0)) FROM vf), 0)::numeric(15,2) AS faturamento,
                        COALESCE((
                            SELECT SUM(vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END))
                            FROM dash_vendas_itens vi
                            JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                            WHERE vi.tenant_id = $1
                        ), 0)::numeric(15,3) AS qtd_itens`,
                    baseParams
                ),
                regras.deduzir_devolucoes_meta
                    ? db.query(
                        `SELECT COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total
                         FROM dash_devolucoes d
                         LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                         ${devCidadeJoin}
                         WHERE d.tenant_id = $1
                           AND d.data_devolucao >= $2
                           AND d.data_devolucao <= $3
                           ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                           ${devWhereExtra}`,
                        devParams
                    )
                    : Promise.resolve({ rows: [{ total: 0 }] }),
            ]);

            realizadoGlobal = parseFloat(salesTotRes.rows[0]?.faturamento || 0) - parseFloat(devTotRes.rows[0]?.total || 0);
            qtdItensGlobal = parseFloat(salesTotRes.rows[0]?.qtd_itens || 0);
        } else if (effectiveBrandNorms.length > 0 || (effectiveBrandIds && effectiveBrandIds.length > 0)) {
            // Com filtro de marca / RLS Promotora: rateio proporcional exato do líquido da nota por item
            const brandParams = [...baseParams, effectiveBrandNorms, effectiveBrandIds || []];
            const normIdx = baseParams.length + 1;
            const idsIdx = baseParams.length + 2;

            const devParams = [tenantId, startStr, endStr];
            let devNextIdx = 4;
            let devWhereExtra = '';
            if (df.clause) {
                const dfDev = buildDeptoFilter(deptoId, devNextIdx, 'v2');
                devWhereExtra += dfDev.clause;
                devParams.push(...dfDev.params);
                devNextIdx += dfDev.params.length;
            }
            if (vf.clause) {
                const vfDev = buildVendedorFilter(sellerIdForFilter, devNextIdx, 'v2', allowedSellers);
                devWhereExtra += vfDev.clause;
                devParams.push(...vfDev.params);
                devNextIdx += vfDev.params.length;
            }
            if (cf.clause) {
                const cfDev = buildCidadeFilter(cidade, devNextIdx, 'c2');
                devWhereExtra += cfDev.clause;
                devParams.push(...cfDev.params);
                devNextIdx += cfDev.params.length;
            }
            const devNormIdx = devParams.length + 1;
            const devIdsIdx = devParams.length + 2;
            devParams.push(effectiveBrandNorms, effectiveBrandIds || []);
            const devCidadeJoin = needsCidadeJoin
                ? 'LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = v2.tenant_id'
                : '';

            const [brandSalesRes, brandDevRes] = await Promise.all([
                db.query(
                    `WITH vf AS MATERIALIZED (
                        SELECT
                            v.id_firebird,
                            v.tenant_id,
                            (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liquido_nota,
                            CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END AS sinal_nota
                        FROM dash_vendas v
                        ${cidadeJoin}
                        WHERE v.tenant_id = $1
                          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                          ${salesFilter}
                          ${df.clause}
                          ${vf.clause}
                          ${cf.clause}
                    ),
                    itens_tot AS (
                        SELECT vi.venda_id_firebird, SUM(ABS(COALESCE(vi.valor_total, 0))) AS soma_itens
                        FROM dash_vendas_itens vi
                        JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                        WHERE vi.tenant_id = $1
                        GROUP BY vi.venda_id_firebird
                    )
                    SELECT
                        COALESCE(SUM(
                            CASE WHEN COALESCE(it.soma_itens, 0) > 0
                                THEN (ABS(COALESCE(vi.valor_total, 0)) / it.soma_itens) * vf.valor_liquido_nota
                                ELSE COALESCE(vi.valor_total, 0) * vf.sinal_nota
                            END
                        ), 0)::numeric(15,2) AS faturamento,
                        COALESCE(SUM(vi.quantidade * vf.sinal_nota), 0)::numeric(15,3) AS qtd_itens
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN itens_tot it ON it.venda_id_firebird = vi.venda_id_firebird
                    LEFT JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
                    LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                    WHERE vi.tenant_id = $1
                      AND (
                          p.marca_id = ANY($${idsIdx}::int[])
                          OR ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''))`)} = ANY($${normIdx}::text[])
                      )`,
                    brandParams
                ),
                regras.deduzir_devolucoes_meta
                    ? db.query(
                        `SELECT COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total
                         FROM dash_devolucoes d
                         LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                         ${devCidadeJoin}
                         LEFT JOIN dash_produtos p ON p.tenant_id = d.tenant_id AND p.id_firebird = d.produto_id_firebird
                         LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                         WHERE d.tenant_id = $1
                           AND d.data_devolucao >= $2
                           AND d.data_devolucao <= $3
                           ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                           ${devWhereExtra}
                           AND (
                               p.marca_id = ANY($${devIdsIdx}::int[])
                               OR ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''))`)} = ANY($${devNormIdx}::text[])
                           )`,
                        devParams
                    )
                    : Promise.resolve({ rows: [{ total: 0 }] }),
            ]);

            realizadoGlobal = parseFloat(brandSalesRes.rows[0]?.faturamento || 0) - parseFloat(brandDevRes.rows[0]?.total || 0);
            qtdItensGlobal = parseFloat(brandSalesRes.rows[0]?.qtd_itens || 0);
        }

        // 3. Quebra por Vendedor (metas_por_vendedor) e por Marca (metas_por_marca) em paralelo
        const biz = calculateBusinessDays(start, end, anchorDate);
        const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

        // Query Metas por Vendedor no período
        const sellerGoalsParams = [tenantId, monthKeys];
        let sellerGoalsExtra = '';
        if (resolvedSellerId !== null) {
            sellerGoalsParams.push(resolvedSellerId);
            sellerGoalsExtra += ` AND m.referencia_id = $${sellerGoalsParams.length}`;
        } else if (Array.isArray(allowedSellers)) {
            sellerGoalsParams.push(allowedSellers.map(Number).filter(Number.isFinite));
            sellerGoalsExtra += ` AND m.referencia_id = ANY($${sellerGoalsParams.length}::int[])`;
        }

        const sellerGoalsSql = hasBrandScope
            ? `SELECT
                    m.referencia_id AS vendedor_id,
                    COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor #' || m.referencia_id) AS nome,
                    COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS meta
               FROM dash_metas_dashboard m
               JOIN dash_metas_vendedor_marca mvm
                 ON mvm.tenant_id = m.tenant_id AND mvm.meta_vendedor_id = m.id
                AND (LPAD(mvm.ano::text, 4, '0') || '-' || LPAD(mvm.mes::text, 2, '0')) = ANY($2::text[])
               LEFT JOIN dash_vendedores vend ON vend.tenant_id = m.tenant_id AND vend.id_firebird = m.referencia_id
               WHERE m.tenant_id = $1
                 AND m.tipo IN ('vendedor_fat', 'vendedor')
                 AND mvm.marca_id = ANY($${sellerGoalsParams.length + 1}::int[])
                 ${sellerGoalsExtra}
                 ${resolvedSellerId === null ? getActiveSellerClause('vend') : ''}
               GROUP BY m.referencia_id, vend.nome`
            : `SELECT
                    sub.vendedor_id,
                    COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor #' || sub.vendedor_id) AS nome,
                    COALESCE(SUM(sub.meta_efetiva), 0)::numeric(15,2) AS meta
               FROM (
                   SELECT
                       m.referencia_id AS vendedor_id,
                       TO_CHAR(m.data_referencia AT TIME ZONE 'UTC', 'YYYY-MM') AS ym,
                       CASE WHEN MAX(m.valor_meta) > 0 THEN MAX(m.valor_meta) ELSE COALESCE(SUM(mvm.valor_meta), 0) END AS meta_efetiva
                   FROM dash_metas_dashboard m
                   LEFT JOIN dash_metas_vendedor_marca mvm
                     ON mvm.tenant_id = m.tenant_id AND mvm.meta_vendedor_id = m.id
                    AND mvm.ano = EXTRACT(YEAR FROM m.data_referencia AT TIME ZONE 'UTC')::int
                    AND mvm.mes = EXTRACT(MONTH FROM m.data_referencia AT TIME ZONE 'UTC')::int
                   WHERE m.tenant_id = $1
                     AND m.tipo IN ('vendedor_fat', 'vendedor')
                     AND TO_CHAR(m.data_referencia AT TIME ZONE 'UTC', 'YYYY-MM') = ANY($2::text[])
                     ${sellerGoalsExtra}
                   GROUP BY m.referencia_id, ym
               ) sub
               LEFT JOIN dash_vendedores vend ON vend.tenant_id = $1 AND vend.id_firebird = sub.vendedor_id
               WHERE 1=1 ${resolvedSellerId === null ? getActiveSellerClause('vend') : ''}
               GROUP BY sub.vendedor_id, vend.nome`;

        const finalSellerGoalsParams = hasBrandScope
            ? [...sellerGoalsParams, effectiveBrandIds || []]
            : sellerGoalsParams;

        // Query Realizado por Vendedor e por Marca (com rateio proporcional exato)
        const devSellerParams = [tenantId, startStr, endStr];
        let devSIdx = 4;
        let devSExtra = '';
        if (df.clause) {
            const d1 = buildDeptoFilter(deptoId, devSIdx, 'v2');
            devSExtra += d1.clause; devSellerParams.push(...d1.params); devSIdx += d1.params.length;
        }
        if (vf.clause) {
            const v1 = buildVendedorFilter(sellerIdForFilter, devSIdx, 'v2', allowedSellers);
            devSExtra += v1.clause; devSellerParams.push(...v1.params); devSIdx += v1.params.length;
        }
        if (cf.clause) {
            const c1 = buildCidadeFilter(cidade, devSIdx, 'c2');
            devSExtra += c1.clause; devSellerParams.push(...c1.params); devSIdx += c1.params.length;
        }
        const devSCidadeJoin = needsCidadeJoin
            ? 'LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = v2.tenant_id'
            : '';

        const [
            sellerGoalsRes,
            sellerSalesRes,
            sellerDevsRes,
            brandGoalsRes,
            brandSalesBreakdownRes,
            brandDevsBreakdownRes,
        ] = await Promise.all([
            db.query(sellerGoalsSql, finalSellerGoalsParams),
            !hasBrandScope
                ? db.query(
                    `SELECT
                        v.vendedor_id_firebird AS vendedor_id,
                        COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor #' || COALESCE(v.vendedor_id_firebird::text, '?')) AS nome,
                        COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0)::numeric(15,2) AS realizado
                     FROM dash_vendas v
                     ${cidadeJoin}
                     LEFT JOIN dash_vendedores vend ON vend.tenant_id = v.tenant_id AND vend.id_firebird = v.vendedor_id_firebird
                     WHERE v.tenant_id = $1
                       AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                       AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                       ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                       ${resolvedSellerId === null ? getActiveSellerClause('vend') : ''}
                     GROUP BY v.vendedor_id_firebird, vend.nome`,
                    baseParams
                )
                : db.query(
                    `WITH vf AS MATERIALIZED (
                        SELECT v.id_firebird, v.tenant_id, v.vendedor_id_firebird,
                               (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liquido_nota,
                               CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END AS sinal_nota
                        FROM dash_vendas v
                        ${cidadeJoin}
                        WHERE v.tenant_id = $1
                          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                          AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                          ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                    ),
                    itens_tot AS (
                        SELECT vi.venda_id_firebird, SUM(ABS(COALESCE(vi.valor_total, 0))) AS soma_itens
                        FROM dash_vendas_itens vi
                        JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                        WHERE vi.tenant_id = $1
                        GROUP BY vi.venda_id_firebird
                    )
                    SELECT
                        vf.vendedor_id_firebird AS vendedor_id,
                        COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor #' || COALESCE(vf.vendedor_id_firebird::text, '?')) AS nome,
                        COALESCE(SUM(
                            CASE WHEN COALESCE(it.soma_itens, 0) > 0
                                THEN (ABS(COALESCE(vi.valor_total, 0)) / it.soma_itens) * vf.valor_liquido_nota
                                ELSE COALESCE(vi.valor_total, 0) * vf.sinal_nota
                            END
                        ), 0)::numeric(15,2) AS realizado
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN itens_tot it ON it.venda_id_firebird = vi.venda_id_firebird
                    LEFT JOIN dash_vendedores vend ON vend.tenant_id = vf.tenant_id AND vend.id_firebird = vf.vendedor_id_firebird
                    LEFT JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
                    LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                    WHERE vi.tenant_id = $1
                      ${resolvedSellerId === null ? getActiveSellerClause('vend') : ''}
                      AND (
                          p.marca_id = ANY($${baseParams.length + 2}::int[])
                          OR ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''))`)} = ANY($${baseParams.length + 1}::text[])
                      )
                    GROUP BY vf.vendedor_id_firebird, vend.nome`,
                    [...baseParams, effectiveBrandNorms || [], effectiveBrandIds || []]
                ),
            regras.deduzir_devolucoes_meta
                ? db.query(
                    `SELECT
                        v2.vendedor_id_firebird AS vendedor_id,
                        COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total_dev
                     FROM dash_devolucoes d
                     LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                     ${devSCidadeJoin}
                     WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                       ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                       ${devSExtra}
                     GROUP BY v2.vendedor_id_firebird`,
                    devSellerParams
                )
                : Promise.resolve({ rows: [] }),
            // Metas por Marca (soma mvm filtrada por vendedores/marcas)
            db.query(
                `SELECT
                    mvm.marca_id,
                    COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS meta
                 FROM dash_metas_vendedor_marca mvm
                 JOIN dash_metas_dashboard m ON m.tenant_id = mvm.tenant_id AND m.id = mvm.meta_vendedor_id
                 WHERE mvm.tenant_id = $1
                   AND m.tipo IN ('vendedor_fat', 'vendedor')
                   AND (LPAD(mvm.ano::text, 4, '0') || '-' || LPAD(mvm.mes::text, 2, '0')) = ANY($2::text[])
                   ${sellerGoalsExtra}
                 GROUP BY mvm.marca_id`,
                sellerGoalsParams
            ),
            // Realizado por Marca (rateio proporcional exato)
            db.query(
                `WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id,
                           (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liquido_nota,
                           CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END AS sinal_nota
                    FROM dash_vendas v
                    ${cidadeJoin}
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                ),
                itens_tot AS (
                    SELECT vi.venda_id_firebird, SUM(ABS(COALESCE(vi.valor_total, 0))) AS soma_itens
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                    GROUP BY vi.venda_id_firebird
                )
                SELECT
                    ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')`)} AS marca_norm,
                    MAX(COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')) AS marca_label,
                    COALESCE(SUM(
                        CASE WHEN COALESCE(it.soma_itens, 0) > 0
                            THEN (ABS(COALESCE(vi.valor_total, 0)) / it.soma_itens) * vf.valor_liquido_nota
                            ELSE COALESCE(vi.valor_total, 0) * vf.sinal_nota
                        END
                    ), 0)::numeric(15,2) AS realizado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN itens_tot it ON it.venda_id_firebird = vi.venda_id_firebird
                LEFT JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
                LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                WHERE vi.tenant_id = $1
                GROUP BY 1`,
                baseParams
            ),
            regras.deduzir_devolucoes_meta
                ? db.query(
                    `SELECT
                        ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')`)} AS marca_norm,
                        COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total_dev
                     FROM dash_devolucoes d
                     LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                     ${devSCidadeJoin}
                     LEFT JOIN dash_produtos p ON p.tenant_id = d.tenant_id AND p.id_firebird = d.produto_id_firebird
                     LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                     WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                       ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                       ${devSExtra}
                     GROUP BY 1`,
                    devSellerParams
                )
                : Promise.resolve({ rows: [] }),
        ]);

        // Monta metas_por_vendedor
        const sellerMap = new Map();
        const devBySeller = new Map();
        if (!hasBrandScope) {
            for (const d of sellerDevsRes.rows) {
                if (d.vendedor_id != null) devBySeller.set(Number(d.vendedor_id), parseFloat(d.total_dev || 0));
            }
        }
        for (const sg of sellerGoalsRes.rows) {
            const id = Number(sg.vendedor_id);
            sellerMap.set(id, { vendedor_id: id, nome: sg.nome, meta: parseFloat(sg.meta || 0), realizado: 0 });
        }
        for (const ss of sellerSalesRes.rows) {
            if (ss.vendedor_id == null) continue;
            const id = Number(ss.vendedor_id);
            const cur = sellerMap.get(id) || { vendedor_id: id, nome: ss.nome, meta: 0, realizado: 0 };
            cur.realizado = round2(parseFloat(ss.realizado || 0) - (devBySeller.get(id) || 0));
            if (!cur.nome) cur.nome = ss.nome;
            sellerMap.set(id, cur);
        }

        const metas_por_vendedor = Array.from(sellerMap.values())
            .filter(s => s.meta > 0 || Math.abs(s.realizado) > 0.01)
            .map(s => {
                const ating = s.meta > 0 ? round1((s.realizado / s.meta) * 100) : 0;
                const proj = round2((s.realizado / biz.divisor_passados) * biz.dias_uteis);
                const status = s.meta > 0
                    ? (ating >= 100 ? 'ATINGIDA' : ating >= 80 ? 'PARCIAL' : 'NAO_ATINGIDA')
                    : (s.realizado > 0 ? 'PARCIAL' : 'NAO_ATINGIDA');
                return {
                    vendedor_id: s.vendedor_id,
                    nome: s.nome,
                    meta: round2(s.meta),
                    meta_total: round2(s.meta),
                    realizado: round2(s.realizado),
                    atingimento_pct: ating,
                    diferenca: round2(s.realizado - s.meta),
                    projecao: proj,
                    status,
                };
            })
            .sort((a, b) => (b.meta - a.meta) || (b.realizado - a.realizado));

        // Monta metas_por_marca (normalizada e deduplicada)
        const brandMap = new Map();
        const devByBrand = new Map();
        for (const bd of brandDevsBreakdownRes.rows) {
            devByBrand.set(bd.marca_norm, parseFloat(bd.total_dev || 0));
        }
        for (const bg of brandGoalsRes.rows) {
            const grp = brandLookup.byId.get(Number(bg.marca_id));
            const norm = grp ? grp.normalized : `MARCA_${bg.marca_id}`;
            if (hasBrandScope && !effectiveBrandNorms.includes(norm)) continue;
            const cur = brandMap.get(norm) || { marca: grp ? grp.nome : `Marca #${bg.marca_id}`, meta: 0, realizado: 0 };
            cur.meta = round2(cur.meta + parseFloat(bg.meta || 0));
            brandMap.set(norm, cur);
        }
        for (const bs of brandSalesBreakdownRes.rows) {
            const norm = bs.marca_norm;
            if (!norm || norm === 'S/ MARCA') continue;
            if (hasBrandScope && !effectiveBrandNorms.includes(norm)) continue;
            const grp = brandLookup.byNorm.get(norm);
            const cur = brandMap.get(norm) || { marca: grp ? grp.nome : bs.marca_label, meta: 0, realizado: 0 };
            cur.realizado = round2(cur.realizado + parseFloat(bs.realizado || 0) - (devByBrand.get(norm) || 0));
            brandMap.set(norm, cur);
        }

        const metas_por_marca = Array.from(brandMap.values())
            .filter(b => b.meta > 0 || Math.abs(b.realizado) > 0.01)
            .map(b => {
                const ating = b.meta > 0 ? round1((b.realizado / b.meta) * 100) : 0;
                const proj = round2((b.realizado / biz.divisor_passados) * biz.dias_uteis);
                const status = b.meta > 0
                    ? (ating >= 100 ? 'ATINGIDA' : ating >= 80 ? 'PARCIAL' : 'NAO_ATINGIDA')
                    : 'PARCIAL';
                return {
                    marca: b.marca,
                    meta: round2(b.meta),
                    meta_total: round2(b.meta),
                    realizado: round2(b.realizado),
                    atingimento_pct: ating,
                    diferenca: round2(b.realizado - b.meta),
                    projecao: proj,
                    status,
                };
            })
            .sort((a, b) => (b.meta - a.meta) || (b.realizado - a.realizado));

        const atingimentoPct = metaTotal > 0 ? round1((realizadoGlobal / metaTotal) * 100) : 0;
        const mediaDiaria = round2(realizadoGlobal / biz.divisor_passados);
        const metaDiaria = round2(metaTotal / biz.dias_uteis);
        const projecao = round2(mediaDiaria * biz.dias_uteis);
        const projecaoPct = metaTotal > 0 ? round1((projecao / metaTotal) * 100) : 0;

        const payload = {
            meta_geral: {
                meta_total: round2(metaTotal),
                realizado: round2(realizadoGlobal),
                qtd_itens: round2(qtdItensGlobal),
                atingimento_pct: atingimentoPct,
                diferenca: round2(realizadoGlobal - metaTotal),
                projecao,
                projecao_atingimento_pct: projecaoPct,
                dias_uteis: biz.dias_uteis,
                dias_passados_uteis: biz.dias_passados_uteis,
                media_diaria: mediaDiaria,
                meta_diaria: metaDiaria,
                dias_restantes: biz.dias_restantes,
            },
            metas_por_vendedor,
            metas_por_marca,
            metas_por_grupo: [],
        };

        setCache(cacheKey, payload, 60);
        res.json(payload);
    } catch (err) {
        next(err);
    }
});

// GET /api/bi/goals/seller-details?vendedor_id=X|todos&ano=2026&depto_id=...
router.get('/goals/seller-details', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const rawVendedor = String(req.query.vendedor_id || 'todos').trim().toLowerCase();
        const isAllSellers = !rawVendedor || rawVendedor === 'todos' || rawVendedor === 'todas' || rawVendedor === 'all';
        const vendedorId = isAllSellers ? null : parseInt(rawVendedor, 10);
        const ano = parseInt(req.query.ano || new Date().getUTCFullYear(), 10);
        const deptoId = req.query.depto_id;

        if ((!isAllSellers && !Number.isFinite(vendedorId)) || !Number.isFinite(ano)) {
            return res.status(400).json({ error: 'vendedor_id e ano são obrigatórios.' });
        }

        // Fail-closed RLS de vendedor
        const allowedSellers = req.user?.allowedSellers;
        if (Array.isArray(allowedSellers) && !isAllSellers && !allowedSellers.map(Number).includes(vendedorId)) {
            return res.status(403).json({
                error: 'Acesso negado: você não tem permissão para consultar metas de outro vendedor (RLS).',
                code: 'FORBIDDEN_RLS_SELLER',
            });
        }

        const cacheKey = buildBiCacheKey('goals-seller-details', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const yearStart = `${ano}-01-01 00:00:00+00:00`;
        const yearEnd = `${ano}-12-31 23:59:59+00:00`;
        const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

        const regras = await getRegrasMarcasMetas(tenantId);
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        // ── VISÃO CONSOLIDADA ("TODOS OS VENDEDORES") ──
        if (isAllSellers) {
            const df = buildDeptoFilter(deptoId, 4, 'v');
            const vf = buildVendedorFilter(null, 4 + df.params.length, 'v', allowedSellers);
            const salesParams = [tenantId, yearStart, yearEnd, ...df.params, ...vf.params];

            const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
            const vfDev = buildVendedorFilter(null, 4 + dfDev.params.length, 'v2', allowedSellers);
            const devParams = [tenantId, yearStart, yearEnd, ...dfDev.params, ...vfDev.params];

            const hasAllowedSellers = Array.isArray(allowedSellers);
            const deptoNum = deptoId && deptoId !== 'todas' && deptoId !== 'all' ? parseInt(deptoId, 10) : null;
            const storeGoalParams = [tenantId, ano];
            let storeDeptoClause = '';
            if (Number.isFinite(deptoNum)) {
                storeGoalParams.push(deptoNum);
                storeDeptoClause = ` AND referencia_id = $3`;
            }

            const [
                storeGoalsRes,
                sellerGoalsRes,
                monthlyTotalSalesRes,
                monthlyTotalDevsRes,
                monthlyBySellerSalesRes,
                monthlyBySellerDevsRes,
                activeSellersRes,
            ] = await Promise.all([
                !hasAllowedSellers
                    ? db.query(
                        `SELECT
                            EXTRACT(MONTH FROM data_referencia AT TIME ZONE 'UTC')::int AS mes,
                            COALESCE(SUM(valor_meta), 0)::numeric(15,2) AS meta_loja
                         FROM dash_metas_dashboard
                         WHERE tenant_id = $1
                           AND tipo IN ('loja_fat', 'loja')
                           AND EXTRACT(YEAR FROM data_referencia AT TIME ZONE 'UTC') = $2
                           ${storeDeptoClause}
                         GROUP BY 1`,
                        storeGoalParams
                    )
                    : Promise.resolve({ rows: [] }),
                db.query(
                    `SELECT
                        EXTRACT(MONTH FROM m.data_referencia AT TIME ZONE 'UTC')::int AS mes,
                        m.referencia_id AS vendedor_id,
                        MAX(m.valor_meta)::numeric(15,2) AS meta_direta,
                        COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS meta_marcas
                     FROM dash_metas_dashboard m
                     LEFT JOIN dash_vendedores vd ON vd.tenant_id = m.tenant_id AND vd.id_firebird = m.referencia_id
                     LEFT JOIN dash_metas_vendedor_marca mvm
                       ON mvm.tenant_id = m.tenant_id AND mvm.meta_vendedor_id = m.id
                      AND mvm.ano = $2 AND mvm.mes = EXTRACT(MONTH FROM m.data_referencia AT TIME ZONE 'UTC')::int
                     WHERE m.tenant_id = $1
                       AND m.tipo IN ('vendedor_fat', 'vendedor')
                       AND EXTRACT(YEAR FROM m.data_referencia AT TIME ZONE 'UTC') = $2
                       ${getActiveSellerClause('vd')}
                     GROUP BY 1, 2`,
                    [tenantId, ano]
                ),
                db.query(
                    `SELECT
                        EXTRACT(MONTH FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AT TIME ZONE 'UTC')::int AS mes,
                        COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0)::numeric(15,2) AS realizado
                     FROM dash_vendas v
                     WHERE v.tenant_id = $1
                       AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                       AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                       ${salesFilter} ${df.clause} ${vf.clause}
                     GROUP BY 1`,
                    salesParams
                ),
                regras.deduzir_devolucoes_meta
                    ? db.query(
                        `SELECT
                            EXTRACT(MONTH FROM d.data_devolucao AT TIME ZONE 'UTC')::int AS mes,
                            COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total_dev
                         FROM dash_devolucoes d
                         LEFT JOIN dash_vendas v2 ON v2.tenant_id = d.tenant_id AND v2.id_firebird = d.venda_id_firebird
                         WHERE d.tenant_id = $1
                           AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                           ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                           ${dfDev.clause} ${vfDev.clause}
                         GROUP BY 1`,
                        devParams
                    )
                    : Promise.resolve({ rows: [] }),
                db.query(
                    `SELECT
                        EXTRACT(MONTH FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AT TIME ZONE 'UTC')::int AS mes,
                        v.vendedor_id_firebird AS vendedor_id,
                        COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0)::numeric(15,2) AS realizado
                     FROM dash_vendas v
                     LEFT JOIN dash_vendedores vd ON vd.tenant_id = v.tenant_id AND vd.id_firebird = v.vendedor_id_firebird
                     WHERE v.tenant_id = $1
                       AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                       AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                       ${salesFilter} ${df.clause} ${vf.clause} ${getActiveSellerClause('vd')}
                     GROUP BY 1, 2`,
                    salesParams
                ),
                regras.deduzir_devolucoes_meta
                    ? db.query(
                        `SELECT
                            EXTRACT(MONTH FROM d.data_devolucao AT TIME ZONE 'UTC')::int AS mes,
                            v2.vendedor_id_firebird AS vendedor_id,
                            COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total_dev
                         FROM dash_devolucoes d
                         JOIN dash_vendas v2 ON v2.tenant_id = d.tenant_id AND v2.id_firebird = d.venda_id_firebird
                         LEFT JOIN dash_vendedores vd ON vd.tenant_id = d.tenant_id AND vd.id_firebird = v2.vendedor_id_firebird
                         WHERE d.tenant_id = $1
                           AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                           ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                           ${dfDev.clause} ${vfDev.clause} ${getActiveSellerClause('vd')}
                         GROUP BY 1, 2`,
                        devParams
                    )
                    : Promise.resolve({ rows: [] }),
                db.query(
                    `SELECT id_firebird AS id, TRIM(nome) AS nome
                     FROM dash_vendedores vd
                     WHERE vd.tenant_id = $1 AND vd.nome IS NOT NULL AND TRIM(vd.nome) <> ''
                       ${getActiveSellerClause('vd')}`,
                    [tenantId]
                ),
            ]);

            const allowedSet = hasAllowedSellers ? new Set(allowedSellers.map(Number)) : null;
            const sellerNameMap = new Map();
            for (const s of activeSellersRes.rows) {
                sellerNameMap.set(Number(s.id), s.nome);
            }

            const storeGoalByMonth = new Map();
            for (const r of storeGoalsRes.rows) {
                storeGoalByMonth.set(Number(r.mes), parseFloat(r.meta_loja || 0));
            }

            const sellerGoalByMonthSeller = new Map();
            const sumSellersGoalByMonth = new Map();
            for (const r of sellerGoalsRes.rows) {
                const m = Number(r.mes);
                const sid = Number(r.vendedor_id);
                if (allowedSet && !allowedSet.has(sid)) continue;
                const md = parseFloat(r.meta_direta || 0);
                const mm = parseFloat(r.meta_marcas || 0);
                const val = md > 0 ? md : mm;
                sellerGoalByMonthSeller.set(`${m}:${sid}`, val);
                sumSellersGoalByMonth.set(m, round2((sumSellersGoalByMonth.get(m) || 0) + val));
            }

            const totalSalesByMonth = new Map();
            for (const r of monthlyTotalSalesRes.rows) {
                totalSalesByMonth.set(Number(r.mes), parseFloat(r.realizado || 0));
            }
            for (const r of monthlyTotalDevsRes.rows) {
                const m = Number(r.mes);
                totalSalesByMonth.set(m, round2((totalSalesByMonth.get(m) || 0) - parseFloat(r.total_dev || 0)));
            }

            const sellerSalesByMonth = new Map();
            for (const r of monthlyBySellerSalesRes.rows) {
                if (r.vendedor_id == null) continue;
                const key = `${Number(r.mes)}:${Number(r.vendedor_id)}`;
                sellerSalesByMonth.set(key, parseFloat(r.realizado || 0));
            }
            for (const r of monthlyBySellerDevsRes.rows) {
                if (r.vendedor_id == null) continue;
                const key = `${Number(r.mes)}:${Number(r.vendedor_id)}`;
                sellerSalesByMonth.set(key, round2((sellerSalesByMonth.get(key) || 0) - parseFloat(r.total_dev || 0)));
            }

            const allMonths = [];
            for (let m = 1; m <= 12; m++) {
                const storeMeta = round2(storeGoalByMonth.get(m) || 0);
                const sellersSumMeta = round2(sumSellersGoalByMonth.get(m) || 0);
                const meta = (!hasAllowedSellers && storeMeta > 0) ? storeMeta : sellersSumMeta;
                const realizado = round2(totalSalesByMonth.get(m) || 0);
                const atingimento_pct = meta > 0 ? round1((realizado / meta) * 100) : 0;

                // Quebra mensal por vendedor ativo
                const sellerIdsMonth = new Set();
                for (const sid of sellerNameMap.keys()) {
                    if (allowedSet && !allowedSet.has(sid)) continue;
                    const sMeta = sellerGoalByMonthSeller.get(`${m}:${sid}`) || 0;
                    const sReal = sellerSalesByMonth.get(`${m}:${sid}`) || 0;
                    if (sMeta > 0 || Math.abs(sReal) > 0.01) {
                        sellerIdsMonth.add(sid);
                    }
                }
                const vendedores = Array.from(sellerIdsMonth)
                    .map((sid) => {
                        const sMeta = round2(sellerGoalByMonthSeller.get(`${m}:${sid}`) || 0);
                        const sReal = round2(sellerSalesByMonth.get(`${m}:${sid}`) || 0);
                        return {
                            vendedor_id: sid,
                            nome: sellerNameMap.get(sid) || `Vendedor #${sid}`,
                            meta: sMeta,
                            realizado: sReal,
                            atingimento_pct: sMeta > 0 ? round1((sReal / sMeta) * 100) : 0,
                        };
                    })
                    .sort((a, b) => b.realizado - a.realizado || b.meta - a.meta);

                allMonths.push({
                    mes: m,
                    ano,
                    meta,
                    realizado,
                    atingimento_pct,
                    marcas: [],
                    vendedores,
                });
            }

            setCache(cacheKey, allMonths, 60);
            return res.json(allMonths);
        }

        // ── VISÃO INDIVIDUAL DE UM VENDEDOR ──
        const brandLookup = await buildTenantBrandLookup(tenantId);
        const df = buildDeptoFilter(deptoId, 5, 'v');
        const dfDev = buildDeptoFilter(deptoId, 5, 'v2');

        const [
            monthlyGoalsRes,
            brandGoalsRes,
            monthlySalesRes,
            monthlyDevsRes,
            monthlyBrandSalesRes,
            monthlyBrandDevsRes,
        ] = await Promise.all([
            db.query(
                `SELECT
                    EXTRACT(MONTH FROM m.data_referencia AT TIME ZONE 'UTC')::int AS mes,
                    MAX(m.valor_meta)::numeric(15,2) AS meta_direta,
                    COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS meta_marcas
                 FROM dash_metas_dashboard m
                 LEFT JOIN dash_metas_vendedor_marca mvm
                   ON mvm.tenant_id = m.tenant_id AND mvm.meta_vendedor_id = m.id
                  AND mvm.ano = $3 AND mvm.mes = EXTRACT(MONTH FROM m.data_referencia AT TIME ZONE 'UTC')::int
                 WHERE m.tenant_id = $1 AND m.referencia_id = $2
                   AND m.tipo IN ('vendedor_fat', 'vendedor')
                   AND EXTRACT(YEAR FROM m.data_referencia AT TIME ZONE 'UTC') = $3
                 GROUP BY 1`,
                [tenantId, vendedorId, ano]
            ),
            db.query(
                `SELECT
                    mvm.mes,
                    mvm.marca_id,
                    COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS meta
                 FROM dash_metas_vendedor_marca mvm
                 JOIN dash_metas_dashboard m ON m.tenant_id = mvm.tenant_id AND m.id = mvm.meta_vendedor_id
                 WHERE mvm.tenant_id = $1 AND m.referencia_id = $2 AND mvm.ano = $3
                   AND m.tipo IN ('vendedor_fat', 'vendedor')
                   AND mvm.valor_meta > 0
                 GROUP BY mvm.mes, mvm.marca_id`,
                [tenantId, vendedorId, ano]
            ),
            db.query(
                `SELECT
                    EXTRACT(MONTH FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AT TIME ZONE 'UTC')::int AS mes,
                    COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0)::numeric(15,2) AS realizado
                 FROM dash_vendas v
                 WHERE v.tenant_id = $1
                   AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                   AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                   AND v.vendedor_id_firebird = $4
                   ${salesFilter}
                   ${df.clause}
                 GROUP BY 1`,
                [tenantId, yearStart, yearEnd, vendedorId, ...df.params]
            ),
            regras.deduzir_devolucoes_meta
                ? db.query(
                    `SELECT
                        EXTRACT(MONTH FROM d.data_devolucao AT TIME ZONE 'UTC')::int AS mes,
                        COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total_dev
                     FROM dash_devolucoes d
                     JOIN dash_vendas v2 ON v2.tenant_id = d.tenant_id AND v2.id_firebird = d.venda_id_firebird
                     WHERE d.tenant_id = $1
                       AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                       AND v2.vendedor_id_firebird = $4
                       ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                       ${dfDev.clause}
                     GROUP BY 1`,
                    [tenantId, yearStart, yearEnd, vendedorId, ...dfDev.params]
                )
                : Promise.resolve({ rows: [] }),
            db.query(
                `WITH vf AS MATERIALIZED (
                    SELECT
                        v.id_firebird,
                        v.tenant_id,
                        EXTRACT(MONTH FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AT TIME ZONE 'UTC')::int AS mes,
                        (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liquido_nota,
                        CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END AS sinal_nota
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      AND v.vendedor_id_firebird = $4
                      ${salesFilter}
                      ${df.clause}
                ),
                itens_tot AS (
                    SELECT vi.venda_id_firebird, SUM(ABS(COALESCE(vi.valor_total, 0))) AS soma_itens
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                    GROUP BY vi.venda_id_firebird
                )
                SELECT
                    vf.mes,
                    ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')`)} AS marca_norm,
                    COALESCE(SUM(
                        CASE WHEN COALESCE(it.soma_itens, 0) > 0
                            THEN (ABS(COALESCE(vi.valor_total, 0)) / it.soma_itens) * vf.valor_liquido_nota
                            ELSE COALESCE(vi.valor_total, 0) * vf.sinal_nota
                        END
                    ), 0)::numeric(15,2) AS realizado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN itens_tot it ON it.venda_id_firebird = vi.venda_id_firebird
                LEFT JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
                LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                WHERE vi.tenant_id = $1
                GROUP BY vf.mes, 2`,
                [tenantId, yearStart, yearEnd, vendedorId, ...df.params]
            ),
            regras.deduzir_devolucoes_meta
                ? db.query(
                    `SELECT
                        EXTRACT(MONTH FROM d.data_devolucao AT TIME ZONE 'UTC')::int AS mes,
                        ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')`)} AS marca_norm,
                        COALESCE(SUM(d.valor), 0)::numeric(15,2) AS total_dev
                     FROM dash_devolucoes d
                     JOIN dash_vendas v2 ON v2.tenant_id = d.tenant_id AND v2.id_firebird = d.venda_id_firebird
                     LEFT JOIN dash_produtos p ON p.tenant_id = d.tenant_id AND p.id_firebird = d.produto_id_firebird
                     LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                     WHERE d.tenant_id = $1
                       AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                       AND v2.vendedor_id_firebird = $4
                       ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                       ${dfDev.clause}
                     GROUP BY 1, 2`,
                    [tenantId, yearStart, yearEnd, vendedorId, ...dfDev.params]
                )
                : Promise.resolve({ rows: [] }),
        ]);

        const goalByMonth = new Map();
        for (const r of monthlyGoalsRes.rows) {
            const md = parseFloat(r.meta_direta || 0);
            const mm = parseFloat(r.meta_marcas || 0);
            goalByMonth.set(Number(r.mes), md > 0 ? md : mm);
        }

        const salesByMonth = new Map();
        for (const r of monthlySalesRes.rows) {
            salesByMonth.set(Number(r.mes), parseFloat(r.realizado || 0));
        }
        for (const r of monthlyDevsRes.rows) {
            const m = Number(r.mes);
            salesByMonth.set(m, round2((salesByMonth.get(m) || 0) - parseFloat(r.total_dev || 0)));
        }

        const brandSalesByMonthNorm = new Map();
        for (const r of monthlyBrandSalesRes.rows) {
            const key = `${r.mes}:${r.marca_norm}`;
            brandSalesByMonthNorm.set(key, parseFloat(r.realizado || 0));
        }
        for (const r of monthlyBrandDevsRes.rows) {
            const key = `${r.mes}:${r.marca_norm}`;
            brandSalesByMonthNorm.set(key, round2((brandSalesByMonthNorm.get(key) || 0) - parseFloat(r.total_dev || 0)));
        }

        const brandGoalsByMonth = new Map();
        for (const bg of brandGoalsRes.rows) {
            const m = Number(bg.mes);
            if (!brandGoalsByMonth.has(m)) brandGoalsByMonth.set(m, new Map());
            const mMap = brandGoalsByMonth.get(m);
            const grp = brandLookup.byId.get(Number(bg.marca_id));
            const norm = grp ? grp.normalized : `ID_${bg.marca_id}`;
            const cur = mMap.get(norm) || {
                marca_id: grp ? grp.id : Number(bg.marca_id),
                marca: grp ? grp.nome : `Marca #${bg.marca_id}`,
                norm,
                meta: 0,
            };
            cur.meta = round2(cur.meta + parseFloat(bg.meta || 0));
            mMap.set(norm, cur);
        }

        const monthsResult = [];
        for (let m = 1; m <= 12; m++) {
            const meta = round2(goalByMonth.get(m) || 0);
            const realizado = round2(salesByMonth.get(m) || 0);
            const atingimento_pct = meta > 0 ? round1((realizado / meta) * 100) : 0;

            const mMap = brandGoalsByMonth.get(m) || new Map();
            const marcas = Array.from(mMap.values())
                .map(bm => {
                    const real = round2(brandSalesByMonthNorm.get(`${m}:${bm.norm}`) || 0);
                    return {
                        marca_id: bm.marca_id,
                        marca: bm.marca,
                        meta: bm.meta,
                        realizado: real,
                        atingimento_pct: bm.meta > 0 ? round1((real / bm.meta) * 100) : 0,
                    };
                })
                .sort((a, b) => b.meta - a.meta || a.marca.localeCompare(b.marca, 'pt-BR'));

            monthsResult.push({
                mes: m,
                ano,
                meta,
                realizado,
                atingimento_pct,
                marcas,
            });
        }

        setCache(cacheKey, monthsResult, 60);
        res.json(monthsResult);
    } catch (err) {
        next(err);
    }
});

// GET /api/bi/goals/promotora-details?promotora_id=X&ano=2026&vendedor_id=...&marca_nome=...
router.get('/goals/promotora-details', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const promotoraId = parseInt(req.query.promotora_id, 10);
        const ano = parseInt(req.query.ano || new Date().getUTCFullYear(), 10);
        const deptoId = req.query.depto_id;
        const rawVendedor = req.query.vendedor_id;
        const rawMarcaNome = req.query.marca_nome ? String(req.query.marca_nome).trim() : null;
        const filterMarcaNorm = (rawMarcaNome && rawMarcaNome !== 'todas' && rawMarcaNome !== 'all')
            ? normalizeBrandKey(rawMarcaNome)
            : null;

        if (!Number.isFinite(promotoraId) || !Number.isFinite(ano)) {
            return res.status(400).json({ error: 'promotora_id e ano são obrigatórios.' });
        }

        // Fail-closed RLS de Promotora
        const role = String(req.user?.role || '').toLowerCase();
        if (req.user?.is_promotora && role !== 'master' && role !== 'admin') {
            if (Number(req.user.id) !== promotoraId) {
                return res.status(403).json({
                    error: 'Acesso negado: promotora só pode visualizar as próprias metas (RLS).',
                    code: 'FORBIDDEN_RLS_PROMOTORA',
                });
            }
        }

        // Fail-closed RLS de Vendedor
        const resolvedSellerId = await resolveSellerIdParam(tenantId, rawVendedor);
        const allowedSellers = req.user?.allowedSellers;
        if (Array.isArray(allowedSellers) && resolvedSellerId !== null && !allowedSellers.map(Number).includes(Number(resolvedSellerId))) {
            return res.status(403).json({
                error: 'Acesso negado: vendedor fora do seu escopo (RLS).',
                code: 'FORBIDDEN_RLS_SELLER',
            });
        }

        const cacheKey = buildBiCacheKey('goals-promotora-details', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const [regras, brandLookup, promGoalsRes, groupsItemsRes] = await Promise.all([
            getRegrasMarcasMetas(tenantId),
            buildTenantBrandLookup(tenantId),
            db.query(
                `SELECT mp.id, mp.mes, mp.ano, mp.marca_id, mp.grupo_id, mp.valor_meta,
                        gp.nome AS grupo_nome
                 FROM dash_metas_promotora mp
                 LEFT JOIN dash_metas_grupos_produtos gp ON gp.tenant_id = mp.tenant_id AND gp.id = mp.grupo_id
                 WHERE mp.tenant_id = $1 AND mp.promotora_id = $2 AND mp.ano = $3 AND mp.valor_meta > 0
                 ORDER BY mp.mes ASC, mp.id ASC`,
                [tenantId, promotoraId, ano]
            ),
            db.query(
                `SELECT grupo_id, marca_id, produto_id_firebird
                 FROM dash_metas_grupos_produtos_itens
                 WHERE tenant_id = $1`,
                [tenantId]
            ),
        ]);

        // Mapeia regras de cada grupo customizado (brandNorms + brandIds + productIds)
        const groupDefMap = new Map();
        for (const it of groupsItemsRes.rows) {
            const gId = Number(it.grupo_id);
            if (!groupDefMap.has(gId)) {
                groupDefMap.set(gId, { brandIds: new Set(), brandNorms: new Set(), prodIds: new Set() });
            }
            const def = groupDefMap.get(gId);
            if (it.marca_id != null) {
                const mId = Number(it.marca_id);
                const grp = brandLookup.byId.get(mId);
                if (grp) {
                    grp.ids.forEach(id => def.brandIds.add(id));
                    def.brandNorms.add(grp.normalized);
                } else {
                    def.brandIds.add(mId);
                }
            }
            if (it.produto_id_firebird) {
                def.prodIds.add(String(it.produto_id_firebird).trim());
            }
        }

        // Coleta universo de marcas e produtos envolvidos nas metas da promotora no ano para buscar vendas em 1 query só
        const allTargetBrandIds = new Set();
        const allTargetBrandNorms = new Set();
        const allTargetProdIds = new Set();

        const filteredPromGoals = [];
        for (const row of promGoalsRes.rows) {
            if (row.grupo_id != null) {
                const def = groupDefMap.get(Number(row.grupo_id)) || { brandIds: new Set(), brandNorms: new Set(), prodIds: new Set() };
                if (filterMarcaNorm && !def.brandNorms.has(filterMarcaNorm)) {
                    continue;
                }
                def.brandIds.forEach(id => allTargetBrandIds.add(id));
                def.brandNorms.forEach(n => allTargetBrandNorms.add(n));
                def.prodIds.forEach(p => allTargetProdIds.add(p));
                filteredPromGoals.push({
                    mes: Number(row.mes),
                    tipo: 'grupo',
                    grupo_id: Number(row.grupo_id),
                    marca_id: null,
                    nome: row.grupo_nome || `Grupo #${row.grupo_id}`,
                    meta: parseFloat(row.valor_meta || 0),
                    def,
                });
            } else if (row.marca_id && Number(row.marca_id) > 0) {
                const mId = Number(row.marca_id);
                const grp = brandLookup.byId.get(mId);
                const norm = grp ? grp.normalized : `ID_${mId}`;
                if (filterMarcaNorm && norm !== filterMarcaNorm) continue;
                if (grp) {
                    grp.ids.forEach(id => allTargetBrandIds.add(id));
                    allTargetBrandNorms.add(grp.normalized);
                } else {
                    allTargetBrandIds.add(mId);
                }
                filteredPromGoals.push({
                    mes: Number(row.mes),
                    tipo: 'marca',
                    grupo_id: null,
                    marca_id: grp ? grp.id : mId,
                    norm,
                    nome: grp ? grp.nome : `Marca #${mId}`,
                    meta: parseFloat(row.valor_meta || 0),
                });
            }
        }

        const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

        if (filteredPromGoals.length === 0) {
            const empty = Array.from({ length: 12 }, (_, i) => ({
                mes: i + 1,
                ano,
                meta: 0,
                realizado: 0,
                atingimento_pct: 0,
                marcas: [],
            }));
            setCache(cacheKey, empty, 60);
            return res.json(empty);
        }

        const yearStart = `${ano}-01-01 00:00:00+00:00`;
        const yearEnd = `${ano}-12-31 23:59:59+00:00`;
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(resolvedSellerId !== null ? String(resolvedSellerId) : null, 4 + df.params.length, 'v', allowedSellers);

        const salesParams = [tenantId, yearStart, yearEnd, ...df.params, ...vf.params];
        const bIdsIdx = salesParams.length + 1;
        const bNormsIdx = salesParams.length + 2;
        const pIdsIdx = salesParams.length + 3;
        salesParams.push(Array.from(allTargetBrandIds), Array.from(allTargetBrandNorms), Array.from(allTargetProdIds));

        const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
        const vfDev = buildVendedorFilter(resolvedSellerId !== null ? String(resolvedSellerId) : null, 4 + dfDev.params.length, 'v2', allowedSellers);
        const devParams = [tenantId, yearStart, yearEnd, ...dfDev.params, ...vfDev.params];
        const dbIdsIdx = devParams.length + 1;
        const dbNormsIdx = devParams.length + 2;
        const dpIdsIdx = devParams.length + 3;
        devParams.push(Array.from(allTargetBrandIds), Array.from(allTargetBrandNorms), Array.from(allTargetProdIds));

        const [itemSalesRes, itemDevsRes] = await Promise.all([
            db.query(
                `WITH vf AS MATERIALIZED (
                    SELECT
                        v.id_firebird,
                        v.tenant_id,
                        EXTRACT(MONTH FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AT TIME ZONE 'UTC')::int AS mes,
                        (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liquido_nota,
                        CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END AS sinal_nota
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter}
                      ${df.clause}
                      ${vf.clause}
                ),
                itens_tot AS (
                    SELECT vi.venda_id_firebird, SUM(ABS(COALESCE(vi.valor_total, 0))) AS soma_itens
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                    GROUP BY vi.venda_id_firebird
                )
                SELECT
                    vf.mes,
                    vi.id_firebird AS item_id,
                    p.marca_id,
                    ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')`)} AS marca_norm,
                    vi.produto_id_firebird::text AS prod_id,
                    (
                        CASE WHEN COALESCE(it.soma_itens, 0) > 0
                            THEN (ABS(COALESCE(vi.valor_total, 0)) / it.soma_itens) * vf.valor_liquido_nota
                            ELSE COALESCE(vi.valor_total, 0) * vf.sinal_nota
                        END
                    )::numeric(15,4) AS valor_liquido
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN itens_tot it ON it.venda_id_firebird = vi.venda_id_firebird
                LEFT JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
                LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                WHERE vi.tenant_id = $1
                  AND (
                      p.marca_id = ANY($${bIdsIdx}::int[])
                      OR ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''))`)} = ANY($${bNormsIdx}::text[])
                      OR vi.produto_id_firebird::text = ANY($${pIdsIdx}::text[])
                  )`,
                salesParams
            ),
            regras.deduzir_devolucoes_meta
                ? db.query(
                    `SELECT
                        EXTRACT(MONTH FROM d.data_devolucao AT TIME ZONE 'UTC')::int AS mes,
                        d.id_firebird AS dev_id,
                        p.marca_id,
                        ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA')`)} AS marca_norm,
                        d.produto_id_firebird::text AS prod_id,
                        COALESCE(d.valor, 0)::numeric(15,4) AS valor_dev
                     FROM dash_devolucoes d
                     LEFT JOIN dash_vendas v2 ON v2.tenant_id = d.tenant_id AND v2.id_firebird = d.venda_id_firebird
                     LEFT JOIN dash_produtos p ON p.tenant_id = d.tenant_id AND p.id_firebird = d.produto_id_firebird
                     LEFT JOIN dash_marcas m ON m.tenant_id = p.tenant_id AND m.id_firebird = p.marca_id
                     WHERE d.tenant_id = $1
                       AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                       ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                       ${dfDev.clause}
                       ${vfDev.clause}
                       AND (
                           p.marca_id = ANY($${dbIdsIdx}::int[])
                           OR ${sqlNormalizeBrand(`COALESCE(NULLIF(TRIM(m.nome), ''), NULLIF(TRIM(p.marca), ''))`)} = ANY($${dbNormsIdx}::text[])
                           OR d.produto_id_firebird::text = ANY($${dpIdsIdx}::text[])
                       )`,
                    devParams
                )
                : Promise.resolve({ rows: [] }),
        ]);

        // Indexa linhas por mês para computação sem duplicação de vendas entre marcas e grupos
        const salesByMonthRows = new Map();
        for (const r of itemSalesRes.rows) {
            const m = Number(r.mes);
            if (!salesByMonthRows.has(m)) salesByMonthRows.set(m, []);
            salesByMonthRows.get(m).push({
                item_id: r.item_id,
                marca_id: r.marca_id != null ? Number(r.marca_id) : null,
                marca_norm: r.marca_norm,
                prod_id: r.prod_id ? String(r.prod_id) : null,
                valor: parseFloat(r.valor_liquido || 0),
            });
        }
        const devsByMonthRows = new Map();
        for (const r of itemDevsRes.rows) {
            const m = Number(r.mes);
            if (!devsByMonthRows.has(m)) devsByMonthRows.set(m, []);
            devsByMonthRows.get(m).push({
                dev_id: r.dev_id,
                marca_id: r.marca_id != null ? Number(r.marca_id) : null,
                marca_norm: r.marca_norm,
                prod_id: r.prod_id ? String(r.prod_id) : null,
                valor: parseFloat(r.valor_dev || 0),
            });
        }

        const itemMatchesTarget = (row, target) => {
            if (target.tipo === 'grupo') {
                const { brandIds, brandNorms, prodIds } = target.def;
                if (row.prod_id && prodIds.has(row.prod_id)) return true;
                if (row.marca_id != null && brandIds.has(row.marca_id)) return true;
                if (row.marca_norm && brandNorms.has(row.marca_norm)) return true;
                return false;
            }
            const grp = brandLookup.byNorm.get(target.norm);
            if (row.marca_norm && row.marca_norm === target.norm) return true;
            if (row.marca_id != null && grp && grp.ids.includes(row.marca_id)) return true;
            if (row.marca_id != null && target.marca_id === row.marca_id) return true;
            return false;
        };

        const monthsResult = [];
        for (let m = 1; m <= 12; m++) {
            const monthTargets = filteredPromGoals.filter(t => t.mes === m);
            const mSales = salesByMonthRows.get(m) || [];
            const mDevs = devsByMonthRows.get(m) || [];

            // Agrupa eventuais metas duplicadas para a mesma marca/grupo no mesmo mês
            const mergedTargets = new Map();
            for (const t of monthTargets) {
                const key = t.tipo === 'grupo' ? `G:${t.grupo_id}` : `M:${t.norm}`;
                const existing = mergedTargets.get(key);
                if (existing) {
                    existing.meta = round2(existing.meta + t.meta);
                } else {
                    mergedTargets.set(key, { ...t });
                }
            }
            const targetsList = Array.from(mergedTargets.values());

            const seenSaleItems = new Set();
            const seenDevItems = new Set();
            let monthRealizado = 0;

            const marcas = targetsList.map(t => {
                let real = 0;
                for (const sr of mSales) {
                    if (itemMatchesTarget(sr, t)) {
                        real += sr.valor;
                        if (!seenSaleItems.has(sr.item_id)) {
                            seenSaleItems.add(sr.item_id);
                            monthRealizado += sr.valor;
                        }
                    }
                }
                for (const dr of mDevs) {
                    if (itemMatchesTarget(dr, t)) {
                        real -= dr.valor;
                        if (!seenDevItems.has(dr.dev_id)) {
                            seenDevItems.add(dr.dev_id);
                            monthRealizado -= dr.valor;
                        }
                    }
                }
                const realRounded = round2(real);
                return {
                    tipo: t.tipo,
                    marca_id: t.marca_id,
                    grupo_id: t.grupo_id,
                    marca: t.nome,
                    meta: round2(t.meta),
                    realizado: realRounded,
                    atingimento_pct: t.meta > 0 ? round1((realRounded / t.meta) * 100) : 0,
                };
            }).sort((a, b) => b.meta - a.meta || a.marca.localeCompare(b.marca, 'pt-BR'));

            const monthMeta = round2(targetsList.reduce((acc, t) => acc + t.meta, 0));
            const monthRealRounded = round2(monthRealizado);

            monthsResult.push({
                mes: m,
                ano,
                meta: monthMeta,
                realizado: monthRealRounded,
                atingimento_pct: monthMeta > 0 ? round1((monthRealRounded / monthMeta) * 100) : 0,
                marcas,
            });
        }

        setCache(cacheKey, monthsResult, 60);
        res.json(monthsResult);
    } catch (err) {
        next(err);
    }
});

// GET /api/bi/supplier/analytics
router.get('/supplier/analytics', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('supplier-analytics', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const deptoId = req.query.depto_id;
        const cidade = req.query.cidade;
        let marca = req.query.marca;
        if (!marca || marca === 'all' || marca === 'undefined' || marca === 'null') {
            marca = null;
        }

        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextParamIndex = 4 + df.params.length;

        const vf = buildVendedorFilter(req.query.vendedor_id, nextParamIndex, 'v', req.user?.allowedSellers);
        nextParamIndex += vf.params.length;

        const cf = buildCidadeFilter(cidade, nextParamIndex, 'c');
        nextParamIndex += cf.params.length;

        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const cidadeJoin = cf.clause ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';

        // RLS de Marcas para Promotoras (fail-closed)
        const allowedBrands = req.user?.allowedBrands;
        let allowedBrandNormSet = null;
        if (Array.isArray(allowedBrands)) {
            const lookup = await buildTenantBrandLookup(tenantId);
            allowedBrandNormSet = new Set();
            for (const bId of allowedBrands) {
                const grp = lookup.byId.get(Number(bId));
                if (grp) allowedBrandNormSet.add(grp.normalized);
            }
            if (marca && !allowedBrandNormSet.has(normalizeBrandKey(marca))) {
                return res.status(403).json({
                    error: 'Acesso negado: marca fora do escopo autorizado (RLS).',
                    code: 'FORBIDDEN_RLS_BRAND',
                });
            }
        }

        // Monta params base: $1=tenant, $2=start, $3=end, ...df, ...vf, ...cf
        let baseParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...df.params, ...vf.params, ...cf.params];

        // Índice do parâmetro da marca
        let marcaIdx = baseParams.length + 1;
        let marcaClause = '';
        let paramsWithMarca = [...baseParams];
        if (marca) {
            marcaClause = ` AND UPPER(TRIM(marca_nome)) = UPPER(TRIM($${marcaIdx}))`;
            paramsWithMarca = [...baseParams, marca];
        }

        // ── Query 1 Unificada: KPIs + Top Cliente + Top Cidade + Top Vendedor + SKUs + Top 30 Produtos com rateio proporcional de desconto ──
        const consolidatedSalesQuery = `
            WITH vf AS MATERIALIZED (
                SELECT 
                    v.id_firebird,
                    v.tenant_id,
                    v.cliente_id_firebird,
                    v.vendedor_id_firebird,
                    v.valor_total,
                    (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            ),
            ip_all AS MATERIALIZED (
                SELECT 
                    vf.id_firebird AS venda_id,
                    vf.cliente_id_firebird,
                    vf.vendedor_id_firebird,
                    vi.produto_id_firebird,
                    COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') AS marca_nome,
                    COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'S/ NOME') AS prod_nome,
                    COALESCE(NULLIF(TRIM(p.referencia), ''), NULLIF(TRIM(p.codigo_fabrica), ''), '-') AS apres,
                    vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) AS quantidade,
                    CASE
                        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                            vf.valor_liq * (
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                            )
                        ELSE
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                    END AS valor_real,
                    (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.custo_unitario * vi.quantidade) AS custo_item
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            ),
            ip AS MATERIALIZED (
                SELECT * FROM ip_all
                WHERE 1=1 ${marcaClause}
            ),
            kpis_agg AS (
                SELECT 
                    COALESCE(SUM(valor_real), 0) AS receita,
                    COALESCE(SUM(custo_item), 0) AS custo,
                    COUNT(DISTINCT venda_id) AS pedidos,
                    COUNT(DISTINCT cliente_id_firebird) AS clientes,
                    COUNT(DISTINCT produto_id_firebird) AS skus_count
                FROM ip
            ),
            top_cli AS (
                SELECT COALESCE(NULLIF(TRIM(c.nome), ''), 'Cliente ' || ip.cliente_id_firebird::text) AS nome,
                       SUM(ip.valor_real) AS total
                FROM ip
                LEFT JOIN dash_clientes c ON c.id_firebird = ip.cliente_id_firebird AND c.tenant_id = $1
                GROUP BY 1
                ORDER BY total DESC
                LIMIT 1
            ),
            top_cid AS (
                SELECT COALESCE(NULLIF(TRIM(c.cidade), ''), 'NÃO INFORMADA') AS nome,
                       SUM(ip.valor_real) AS total
                FROM ip
                LEFT JOIN dash_clientes c ON c.id_firebird = ip.cliente_id_firebird AND c.tenant_id = $1
                GROUP BY 1
                ORDER BY total DESC
                LIMIT 1
            ),
            top_vend AS (
                SELECT COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor ' || ip.vendedor_id_firebird::text) AS nome,
                       SUM(ip.valor_real) AS total
                FROM ip
                LEFT JOIN dash_vendedores vend ON vend.id_firebird = ip.vendedor_id_firebird AND vend.tenant_id = $1
                GROUP BY 1
                ORDER BY total DESC
                LIMIT 1
            ),
            top_prods AS (
                SELECT prod_nome AS nome,
                       'UN' AS emb,
                       apres,
                       SUM(quantidade) AS qtde,
                       SUM(valor_real) AS receita
                FROM ip
                GROUP BY prod_nome, apres
                ORDER BY receita DESC
                LIMIT 30
            )
            SELECT
                (SELECT row_to_json(kpis_agg) FROM kpis_agg) AS kpis_row,
                (SELECT nome FROM top_cli) AS top_client,
                (SELECT nome FROM top_cid) AS top_city,
                (SELECT nome FROM top_vend) AS top_seller,
                COALESCE((SELECT json_agg(top_prods) FROM top_prods), '[]'::json) AS top_products_rows
        `;

        // ── Query 2: Ranking de Marcas com rateio proporcional de desconto (sem filtro de marca — visão geral) ─
        const brandQuery = `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            ),
            itens_ponderados AS (
                SELECT 
                    COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') AS marca,
                    vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) AS quantidade,
                    CASE
                        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                            vf.valor_liq * (
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                            )
                        ELSE
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                    END AS valor_real
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT 
                marca AS nome,
                SUM(quantidade) AS qtde,
                SUM(valor_real) AS receita
            FROM itens_ponderados
            GROUP BY marca
            ORDER BY receita DESC
        `;

        // ── Query 3: Evolução Mensal (Com suporte a últimos 2 meses quando 'thisMonth') ─────
        let monthlyStart = start;
        if (req.query.period === 'thisMonth' || req.query.period === '1m') {
            const d = new Date(start);
            monthlyStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1, 0, 0, 0, 0));
        }

        let monthlyParams = [tenantId, toSafeSqlString(monthlyStart), toSafeSqlString(end), ...df.params, ...vf.params, ...cf.params];
        let monthlyMarcaClause = '';
        if (marca) {
            monthlyMarcaClause = ` AND UPPER(TRIM(marca_nome)) = UPPER(TRIM($${monthlyParams.length + 1}))`;
            monthlyParams.push(marca);
        }

        const monthlyQuery = `
            WITH vf AS MATERIALIZED (
                SELECT 
                    v.id_firebird,
                    v.tenant_id,
                    v.valor_total,
                    (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq,
                    COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AS data_ref
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
                  ${cf.clause}
            ),
            itens_m AS (
                SELECT
                    vf.data_ref,
                    COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') AS marca_nome,
                    vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) AS qtde,
                    CASE
                        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                            vf.valor_liq * (
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                            )
                        ELSE
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                    END AS valor_real
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT 
                TO_CHAR(data_ref, 'MM/YYYY') as mes_ano,
                DATE_TRUNC('month', data_ref) as mes_trunc,
                SUM(valor_real) as receita,
                SUM(qtde) as qtde
            FROM itens_m
            WHERE 1=1
              ${monthlyMarcaClause}
            GROUP BY TO_CHAR(data_ref, 'MM/YYYY'), DATE_TRUNC('month', data_ref)
            ORDER BY mes_trunc ASC
        `;

        // ── Queries de Devoluções por Marca (período atual) e por Mês (evolução mensal) ──
        const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
        let devIdx = 4 + dfDev.params.length;
        const vfDev = buildVendedorFilter(req.query.vendedor_id, devIdx, 'v2', req.user?.allowedSellers);
        devIdx += vfDev.params.length;
        const cfDev = buildCidadeFilter(cidade, devIdx, 'c2');
        const devBrandParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end), ...dfDev.params, ...vfDev.params, ...cfDev.params];
        const devCidadeJoin = cfDev.clause ? 'LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = d.tenant_id' : '';

        const devByBrandQuery = `
            SELECT
                UPPER(TRIM(COALESCE(NULLIF(TRIM(p2.marca), ''), 'S/ MARCA'))) AS marca_upper,
                COALESCE(SUM(d.valor), 0) AS total_dev
            FROM dash_devolucoes d
            LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
            ${devCidadeJoin}
            LEFT JOIN dash_produtos p2 ON p2.id_firebird = d.produto_id_firebird AND p2.tenant_id = d.tenant_id
            WHERE d.tenant_id = $1
              AND d.data_devolucao >= $2
              AND d.data_devolucao <= $3
              ${dfDev.clause}
              ${vfDev.clause}
              ${cfDev.clause}
              ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
            GROUP BY 1
        `;

        const devMonthlyParams = [tenantId, toSafeSqlString(monthlyStart), toSafeSqlString(end), ...dfDev.params, ...vfDev.params, ...cfDev.params];
        let devMonthlyMarcaClause = '';
        if (marca) {
            devMonthlyMarcaClause = ` AND UPPER(TRIM(COALESCE(NULLIF(TRIM(p2.marca), ''), 'S/ MARCA'))) = UPPER(TRIM($${devMonthlyParams.length + 1}))`;
            devMonthlyParams.push(marca);
        }
        const devMonthlyQuery = `
            SELECT
                TO_CHAR(d.data_devolucao, 'MM/YYYY') AS mes_ano,
                COALESCE(SUM(d.valor), 0) AS total_dev
            FROM dash_devolucoes d
            LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
            ${devCidadeJoin}
            ${marca ? 'LEFT JOIN dash_produtos p2 ON p2.id_firebird = d.produto_id_firebird AND p2.tenant_id = d.tenant_id' : ''}
            WHERE d.tenant_id = $1
              AND d.data_devolucao >= $2
              AND d.data_devolucao <= $3
              ${dfDev.clause}
              ${vfDev.clause}
              ${cfDev.clause}
              ${devMonthlyMarcaClause}
              ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
            GROUP BY 1
        `;

        // ── Query 4: Estoque do Fornecedor/Marca ────────────
        const onlyNfActive = cfopUtil.isOnlyNfSalesActive();
        let inventoryQuery = `
            SELECT 
                p.id_firebird,
                COALESCE(NULLIF(p.referencia, ''), NULLIF(p.codigo_fabrica, ''), p.id_firebird::text, NULLIF(p.codigo, '')) as cod,
                p.nome as desc,
                'UN' as un,
                COALESCE(NULLIF(TRIM(p.marca), ''), 'S/ MARCA') as marca,
                COALESCE(NULLIF(TRIM(p.categoria), ''), 'S/ CATEGORIA') as categoria,
                p.estoque,
                p.custo,
                p.preco,
                (p.estoque * p.custo) as valor_total,
                p.estoque_minimo
            FROM dash_produtos p
            WHERE p.tenant_id = $1
              AND p.ativo = true
        `;
        let invParams = [tenantId];
        if (marca) {
            inventoryQuery += ` AND UPPER(TRIM(p.marca)) = UPPER(TRIM($2))`;
            invParams.push(marca);
        } else {
            inventoryQuery += ` AND p.marca IS NOT NULL AND p.marca <> ''`;
        }
        inventoryQuery += ` ORDER BY p.estoque DESC`;

        const [
            { rows: consolidatedRows },
            { rows: rawBrandsRanked },
            { rows: rawMonthly },
            { rows: devByBrandRows },
            { rows: devMonthlyRows },
            { rows: allBrands },
            { rows: allCities },
            { rows: allCategories },
            fiscalStockInfo,
            { rows: rawInventory }
        ] = await Promise.all([
            db.query(consolidatedSalesQuery, paramsWithMarca),
            db.query(brandQuery, baseParams),
            db.query(monthlyQuery, monthlyParams),
            db.query(devByBrandQuery, devBrandParams),
            db.query(devMonthlyQuery, devMonthlyParams),
            db.query(`
                SELECT DISTINCT TRIM(p.marca) as marca 
                FROM dash_produtos p
                WHERE p.tenant_id = $1 AND p.marca IS NOT NULL AND TRIM(p.marca) <> ''
                ORDER BY 1 ASC
            `, [tenantId]),
            db.query(`
                SELECT DISTINCT c.cidade 
                FROM dash_clientes c 
                WHERE c.tenant_id = $1 AND c.cidade IS NOT NULL AND c.cidade <> ''
                ORDER BY c.cidade ASC
            `, [tenantId]),
            db.query(`
                SELECT DISTINCT TRIM(p.categoria) as categoria
                FROM dash_produtos p
                WHERE p.tenant_id = $1 AND p.ativo = true AND p.categoria IS NOT NULL AND TRIM(p.categoria) <> ''
                ORDER BY 1 ASC
            `, [tenantId]),
            onlyNfActive ? getFiscalStockMap(tenantId, deptoId) : Promise.resolve({ hasFiscalStock: false, stockMap: new Map() }),
            db.query(inventoryQuery, invParams)
        ]);

        const devBrandMap = new Map();
        let totalDevAllBrands = 0;
        for (const r of devByBrandRows) {
            const val = parseFloat(r.total_dev || 0);
            devBrandMap.set(String(r.marca_upper || 'S/ MARCA'), val);
            totalDevAllBrands += val;
        }
        const devMonthlyMap = new Map();
        for (const r of devMonthlyRows) {
            devMonthlyMap.set(String(r.mes_ano), parseFloat(r.total_dev || 0));
        }

        // Deduz devoluções por marca e aplica RLS de Promotora se ativo
        const all_brands_ranked = rawBrandsRanked
            .filter(b => !allowedBrandNormSet || allowedBrandNormSet.has(normalizeBrandKey(b.nome)))
            .map(b => {
                const key = String(b.nome || 'S/ MARCA').trim().toUpperCase();
                const netReceita = parseFloat(b.receita || 0) - (devBrandMap.get(key) || 0);
                return { nome: b.nome, qtde: parseFloat(b.qtde || 0), receita: netReceita };
            })
            .sort((a, b) => b.receita - a.receita)
            .map((b, idx) => ({ ...b, rank: idx + 1 }));

        const monthly = rawMonthly.map(m => ({
            mes_ano: m.mes_ano,
            receita: parseFloat(m.receita || 0) - (devMonthlyMap.get(String(m.mes_ano)) || 0),
            qtde: parseFloat(m.qtde || 0)
        }));

        const cons = consolidatedRows[0] || {};
        const kpiRow = cons.kpis_row || {};
        const devSelected = marca
            ? (devBrandMap.get(String(marca).trim().toUpperCase()) || 0)
            : totalDevAllBrands;
        const receitaLiquidaOverview = parseFloat(kpiRow.receita || 0) - devSelected;
        const topClient = cons.top_client || 'N/A';
        const topCity = cons.top_city || 'N/A';
        const topSeller = cons.top_seller || 'N/A';
        const skusCount = parseInt(kpiRow.skus_count || 0, 10);
        const top_products = cons.top_products_rows || [];

        const total_company_revenue = all_brands_ranked.reduce((sum, b) => sum + parseFloat(b.receita || 0), 0);

        let top_brands = all_brands_ranked.slice(0, 10).map(b => ({
            rank: parseInt(b.rank),
            name: b.nome,
            volume: parseFloat(b.qtde || 0),
            receita: parseFloat(b.receita || 0)
        }));

        if (marca) {
            const selectedBrandData = all_brands_ranked.find(b => (b.nome || '').trim().toUpperCase() === marca.trim().toUpperCase());
            if (selectedBrandData && parseInt(selectedBrandData.rank) > 10) {
                top_brands.push({
                    rank: parseInt(selectedBrandData.rank),
                    name: selectedBrandData.nome,
                    volume: parseFloat(selectedBrandData.qtde || 0),
                    receita: parseFloat(selectedBrandData.receita || 0)
                });
            }
        }

        const useFiscalStock = Boolean(onlyNfActive && fiscalStockInfo.hasFiscalStock);

        let stockCustoTotal = 0;
        let stockVendaTotal = 0;
        let stockVolumeTotal = 0;

        const mappedInventoryAll = rawInventory.map(item => {
            const rawEst = useFiscalStock
                ? Number(fiscalStockInfo.stockMap.get(String(item.id_firebird)) ?? 0)
                : parseFloat(item.estoque || 0);
            const est = Number.isFinite(rawEst) ? rawEst : 0;
            const custo = parseFloat(item.custo || 0);
            const preco = parseFloat(item.preco || 0);
            const posEst = est > 0 ? est : 0;
            if (est > 0) {
                stockCustoTotal += posEst * custo;
                stockVendaTotal += posEst * preco;
                stockVolumeTotal += posEst;
            }
            const min = parseFloat(item.estoque_minimo || 0);
            let status = 'Ideal';
            if (est <= 0) status = 'Ruptura';
            else if (est < min) status = 'Critico';
            return {
                cod: item.cod || '—',
                desc: item.desc || 'Sem descrição',
                un: item.un || 'UN',
                marca: item.marca || 'S/ MARCA',
                categoria: item.categoria || 'S/ CATEGORIA',
                estoque: est,
                custo,
                preco,
                valor_total: Math.round(posEst * custo * 100) / 100,
                status
            };
        });

        const inventory = (useFiscalStock ? mappedInventoryAll.filter(i => i.estoque > 0) : mappedInventoryAll)
            .sort((a, b) => b.estoque - a.estoque)
            .slice(0, 5000);

        const stock_kpis = {
            custo_total: Math.round(stockCustoTotal * 100) / 100,
            venda_total: Math.round(stockVendaTotal * 100) / 100,
            volume_total: Math.round(stockVolumeTotal * 100) / 100
        };

        // Une marcas de dash_produtos com marcas de vendas do período para garantir 100% de cobertura no dropdown (respeitando RLS de Promotora)
        const brandSet = new Set(
            allBrands
                .map(b => b.marca)
                .filter(b => b && (!allowedBrandNormSet || allowedBrandNormSet.has(normalizeBrandKey(b))))
        );
        all_brands_ranked.forEach(b => {
            if (b.nome && b.nome !== 'S/ MARCA') brandSet.add(String(b.nome).trim());
        });

        const payload = {
            overview: {
                receita: Math.round(receitaLiquidaOverview * 100) / 100,
                custo:   parseFloat(kpiRow.custo   || 0),
                pedidos: parseInt(kpiRow.pedidos   || 0),
                clientes: parseInt(kpiRow.clientes || 0)
            },
            top_client: topClient,
            top_city: topCity,
            top_seller: topSeller,
            skus_count: skusCount,
            total_company_revenue,
            top_products: top_products.map((p, i) => ({
                rank: i + 1,
                name: p.nome,
                emb: p.emb,
                apres: p.apres,
                volume: parseFloat(p.qtde || 0),
                receita: parseFloat(p.receita || 0)
            })),
            top_brands,
            monthly_performance: monthly.map(m => ({
                mes: m.mes_ano,
                valor: parseFloat(m.receita || 0),
                qtde: parseFloat(m.qtde || 0),
                margem: 30
            })),
            available_brands: Array.from(brandSet).sort((a, b) => a.localeCompare(b)),
            available_categories: allCategories.map(c => c.categoria),
            available_cities: allCities.map(c => c.cidade),
            stock_kpis,
            inventory
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/bi/supplier/product-detail
router.get('/supplier/product-detail', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const { codigo } = req.query; // product code/barcode
        if (!codigo) {
            return res.status(400).json({ error: 'Código do produto é obrigatório' });
        }

        // 1. Buscar informações cadastrais e de estoque do produto
        const prodQuery = `
            SELECT 
                p.id_firebird,
                p.codigo as cod,
                p.nome as desc,
                p.categoria,
                p.marca,
                p.estoque,
                p.custo,
                p.preco,
                p.estoque_minimo
            FROM dash_produtos p
            WHERE p.tenant_id = $1 AND (p.codigo = $2 OR p.referencia = $2 OR p.codigo_fabrica = $2 OR p.id_firebird::text = $2)
            LIMIT 1
        `;
        const { rows: prodRows } = await db.query(prodQuery, [tenantId, codigo]);
        if (prodRows.length === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }
        const product = prodRows[0];

        // 2. Calcular KPIs de Vendas nos últimos 6 meses
        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const salesQuery = `
            SELECT 
                SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) as receita,
                SUM(vi.quantidade * (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END)) as qtde
            FROM dash_vendas_itens vi
            JOIN dash_vendas v ON v.id_firebird = vi.venda_id_firebird AND v.tenant_id = vi.tenant_id
            WHERE vi.tenant_id = $1
              AND vi.produto_id_firebird = $2
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= NOW() - INTERVAL '6 months'
              ${salesFilter}
        `;
        const { rows: salesKpis } = await db.query(salesQuery, [tenantId, product.id_firebird]);
        const faturamento = parseFloat(salesKpis[0]?.receita || 0);
        const qtd_vendida = parseFloat(salesKpis[0]?.qtde || 0);
        const preco_unit = qtd_vendida > 0 ? faturamento / qtd_vendida : parseFloat(product.preco || 0);

        // 3. Porcentagem do faturamento do produto em relação ao faturamento total da sua marca nos últimos 6 meses
        let pct_marca = 0;
        if (product.marca) {
            const brandSalesQuery = `
                SELECT SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) as receita
                FROM dash_vendas_itens vi
                JOIN dash_vendas v ON v.id_firebird = vi.venda_id_firebird AND v.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                  AND UPPER(TRIM(COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), '')))) = UPPER(TRIM($2))
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= NOW() - INTERVAL '6 months'
                  ${salesFilter}
            `;
            const { rows: brandSales } = await db.query(brandSalesQuery, [tenantId, product.marca]);
            const brandRevenue = parseFloat(brandSales[0]?.receita || 0);
            if (brandRevenue > 0) {
                pct_marca = (faturamento / brandRevenue) * 100;
            }
        }

        // 4. Evolução mensal do faturamento nos últimos 6 meses (para o gráfico)
        const monthlyQuery = `
            SELECT 
                TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'MM/YYYY') as mes_ano,
                DATE_TRUNC('month', COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) as mes_trunc,
                SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) as receita,
                SUM(vi.quantidade * (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END)) as qtde
            FROM dash_vendas_itens vi
            JOIN dash_vendas v ON v.id_firebird = vi.venda_id_firebird AND v.tenant_id = vi.tenant_id
            WHERE vi.tenant_id = $1
              AND vi.produto_id_firebird = $2
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= NOW() - INTERVAL '6 months'
              ${salesFilter}
            GROUP BY mes_trunc, mes_ano
            ORDER BY mes_trunc ASC
        `;
        const { rows: monthlyRows } = await db.query(monthlyQuery, [tenantId, product.id_firebird]);

        // 5. Preencher meses vazios nos últimos 6 meses
        const monthly_performance = [];
        for (let i = 5; i >= 0; i--) {
            const d = new Date();
            d.setMonth(d.getMonth() - i);
            const label = `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
            const match = monthlyRows.find(r => r.mes_ano === label);
            monthly_performance.push({
                mes: label,
                valor: match ? parseFloat(match.receita || 0) : 0,
                qtde: match ? parseInt(match.qtde || 0) : 0
            });
        }

        res.json({
            product: {
                id_firebird: product.id_firebird,
                cod: product.cod || '—',
                desc: product.desc,
                categoria: product.categoria || 'Geral',
                marca: product.marca || 'Sem Marca',
                estoque: parseFloat(product.estoque || 0),
                custo: parseFloat(product.custo || 0),
                preco: parseFloat(product.preco || 0),
                estoque_minimo: parseFloat(product.estoque_minimo || 0)
            },
            kpis: {
                faturamento,
                qtd_vendida,
                pct_marca,
                preco_unit
            },
            monthly_performance
        });
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: AI INSIGHTS
// ==========================================

router.get('/ai-insights', async (req, res, next) => {
    try {
        // AI Rules engine simulated via Node.js logic
        res.json({
            precision_score: 95.5,
            patterns_found: 8,
            last_analysis: new Date(),
            insights: [
                { type: "opportunity", title: "Aumento de Ticket Médio Possível", description: "Vendas casadas de produto X e Y aumentaram 15% na região Sul. Ofereça combos." },
                { type: "risk", title: "Possível quebra de estoque", description: "O item Z tem giro alto e estoque baixo." }
            ]
        });
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: SELLER HUB
// ==========================================

router.get('/seller/summary', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        let mes = parseInt(req.query.mes);
        let ano = parseInt(req.query.ano);
        let vendedorId = req.query.vendedor_id;
        const deptoId = req.query.depto_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;

        const isAllSellers = !vendedorId || vendedorId === 'todas' || vendedorId === 'all' || vendedorId === 'TODOS' || vendedorId === 'undefined' || vendedorId === 'null';
        const resolvedSellerParam = isAllSellers ? null : (parseInt(vendedorId, 10) || null);

        // Fail-closed RLS de Vendedor
        const allowedSellers = req.user?.allowedSellers;
        if (Array.isArray(allowedSellers)) {
            const allowedIds = allowedSellers.map(Number).filter(Number.isFinite);
            if (resolvedSellerParam !== null && !allowedIds.includes(Number(resolvedSellerParam))) {
                return res.status(403).json({
                    error: 'Acesso negado: vendedor fora do seu escopo autorizado (RLS).',
                    code: 'FORBIDDEN_RLS_SELLER',
                });
            }
        }

        const cacheKey = buildBiCacheKey('seller-summary', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const hasModernPeriod = Boolean(req.query.period || req.query.startDate || req.query.start_date);

        // Se não vier mes/ano nem period moderno, busca a data máxima das vendas do tenant
        if (!hasModernPeriod && (!mes || !ano)) {
            const maxRes = await db.query(
                'SELECT MAX(COALESCE(data_vencimento, data_venda)) AS max_date FROM dash_vendas WHERE tenant_id = $1',
                [tenantId]
            );
            const anchor = maxRes.rows[0].max_date ? new Date(maxRes.rows[0].max_date) : new Date();
            mes = anchor.getMonth() + 1;
            ano = anchor.getFullYear();
        }

        // Obter start e end baseado no date range padrão (com suporte a mes/ano legado)
        let start, end;
        if (mes && ano && !hasModernPeriod) {
            start = new Date(Date.UTC(ano, mes - 1, 1, 0, 0, 0, 0));
            end = new Date(Date.UTC(ano, mes, 0, 23, 59, 59, 999));
        } else {
            const range = await getBiDateRange(req, tenantId);
            start = range.start;
            end = range.end;
        }

        // Para faturamento anterior (mês anterior relativo ao período atual)
        let prevStart, prevEnd;
        if (mes && ano && !hasModernPeriod) {
            prevStart = new Date(Date.UTC(ano, mes - 2, 1, 0, 0, 0, 0));
            prevEnd = new Date(Date.UTC(ano, mes - 1, 0, 23, 59, 59, 999));
        } else {
            const prevRange = getPreviousPeriodRange(toSafeSqlString(start), toSafeSqlString(end));
            prevStart = prevRange.prevStartObj;
            prevEnd = prevRange.prevEndObj;
        }

        const salesFilter = cfopUtil.getSalesFilterClause('v');

        // Dynamic filters builder (incluindo RLS allowedSellers em todas as consultas)
        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextIdx = 4 + df.params.length;

        const vf = buildVendedorFilter(resolvedSellerParam !== null ? String(resolvedSellerParam) : null, nextIdx, 'v', allowedSellers);
        nextIdx += vf.params.length;

        const cf = buildCidadeFilter(cidade, nextIdx, 'c');
        nextIdx += cf.params.length;

        const mf = buildMarcaFilter(marca, nextIdx, 'vi', 'p');
        nextIdx += mf.params.length;

        const hasItemFilter = Boolean(marca && marca !== 'todas' && marca !== 'all' && marca !== 'TODOS');
        const needsCidadeJoin = Boolean(cidade && cidade !== 'todas' && cidade !== 'all' && cidade !== 'TODOS');
        const needsItemJoin = hasItemFilter;

        const baseNoItemParams = [tenantId, null, null, ...df.params, ...vf.params, ...cf.params];
        const baseParams = hasItemFilter ? [...baseNoItemParams, ...mf.params] : [...baseNoItemParams];

        const getQueryParams = (startVal, endVal, withItem = true) => {
            const arr = withItem ? [...baseParams] : [...baseNoItemParams];
            arr[1] = toSafeSqlString(startVal);
            arr[2] = toSafeSqlString(endVal);
            return arr;
        };

        let salesJoins = '';
        if (needsCidadeJoin) {
            salesJoins += ' LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id';
        }
        if (needsItemJoin) {
            salesJoins += ' INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id';
            salesJoins += ' LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id';
        }

        const salesClauses = `${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${mf.clause}`;

        // Devoluções: NUNCA faz JOIN com dash_vendas_itens (evita multiplicação cartesiana de d.valor!)
        const dfDev = buildDeptoFilter(deptoId, 4, 'v');
        let devIdx = 4 + dfDev.params.length;
        const vfDev = buildVendedorFilter(resolvedSellerParam !== null ? String(resolvedSellerParam) : null, devIdx, 'v', allowedSellers);
        devIdx += vfDev.params.length;
        const cfDev = buildCidadeFilter(cidade, devIdx, 'c');
        devIdx += cfDev.params.length;
        const mfDev = buildMarcaFilter(marca, devIdx, 'p', 'p');

        const buildDevParams = (startVal, endVal) => [
            tenantId,
            toSafeSqlString(startVal),
            toSafeSqlString(endVal),
            ...dfDev.params,
            ...vfDev.params,
            ...cfDev.params,
            ...mfDev.params
        ];

        let devJoins = ' LEFT JOIN dash_vendas v ON v.id_firebird = d.venda_id_firebird AND v.tenant_id = d.tenant_id';
        if (needsCidadeJoin) {
            devJoins += ' LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id';
        }
        if (needsItemJoin) {
            devJoins += ' LEFT JOIN dash_produtos p ON p.id_firebird = d.produto_id_firebird AND p.tenant_id = d.tenant_id';
        }

        const isPositiveSaleCond = "(COALESCE(v.processo, 1) != 2 AND COALESCE(v.valor_total, 0) >= 0)";
        const billingDateExpr = "COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)";
        const emissionDateExpr = "COALESCE(v.data_emissao, v.data_venda, v.data_hora_proc, v.data_vencimento)";
        const openBudgetClause = `
            AND UPPER(TRIM(v.status)) IN ('ABERTO', 'ORÇAMENTO', 'ORCAMENTO', 'PENDENTE')
            AND COALESCE(v.processo, 1) NOT IN (2, 9)
            AND COALESCE(v.valor_total, 0) > 0
            ${cfopUtil.getNonCommercialNaturezaFilterClause('v')}
            AND (v.cfop IS NULL OR v.cfop NOT IN (${cfopUtil.NON_COMMERCIAL_GERENCIAL_CFOPS.join(', ')}))
        `;

        const sellerValueExpr = needsItemJoin
            ? '(CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))'
            : cfopUtil.getFaturamentoExpr('v');

        // Helper reutilizável para ratear desconto do cabeçalho proporcionalmente aos itens quando filtrado por marca
        const buildFunnelAggSql = ({ dateExpr, statusAndWhere, headerFilters, itemFilter, positiveCountOnly, groupBySeller, qtdAlias, valAlias, mode = 'open' }) => {
            const countExpr = positiveCountOnly
                ? (needsItemJoin
                    ? 'COUNT(DISTINCT CASE WHEN COALESCE(ip.processo, 1) != 2 AND COALESCE(ip.valor_total, 0) >= 0 THEN ip.id_firebird END)'
                    : `COUNT(DISTINCT CASE WHEN ${isPositiveSaleCond} THEN v.id_firebird END)`)
                : (needsItemJoin ? 'COUNT(DISTINCT ip.id_firebird)' : 'COUNT(DISTINCT v.id_firebird)');

            const extraSelectsNoJoin = mode === 'emitted_billed'
                ? `,
                        COUNT(DISTINCT CASE WHEN NOT (${billingDateExpr} >= $2 AND ${billingDateExpr} <= $3) THEN v.id_firebird END) AS fat_emitidos_pos_per_qtd,
                        COALESCE(SUM(CASE WHEN NOT (${billingDateExpr} >= $2 AND ${billingDateExpr} <= $3) THEN (${cfopUtil.getFaturamentoExpr('v')}) ELSE 0 END), 0) AS fat_emitidos_pos_per_valor`
                : mode === 'billed'
                ? `,
                        COUNT(DISTINCT CASE WHEN ${isPositiveSaleCond} AND NOT (${emissionDateExpr} >= $2 AND ${emissionDateExpr} <= $3) THEN v.id_firebird END) AS fat_periodos_ant_qtd,
                        COALESCE(SUM(CASE WHEN ${isPositiveSaleCond} AND NOT (${emissionDateExpr} >= $2 AND ${emissionDateExpr} <= $3) THEN (${cfopUtil.getFaturamentoExpr('v')}) ELSE 0 END), 0) AS fat_periodos_ant_valor,
                        COUNT(DISTINCT CASE WHEN NOT (${isPositiveSaleCond}) THEN v.id_firebird END) AS devolucoes_qtd,
                        COALESCE(SUM(CASE WHEN NOT (${isPositiveSaleCond}) THEN (${cfopUtil.getFaturamentoExpr('v')}) ELSE 0 END), 0) AS devolucoes_valor`
                : '';

            if (!needsItemJoin) {
                return `
                    SELECT
                        ${groupBySeller ? 'v.vendedor_id_firebird,' : ''}
                        ${countExpr} AS ${qtdAlias},
                        COALESCE(SUM(${cfopUtil.getFaturamentoExpr('v')}), 0) AS ${valAlias}${extraSelectsNoJoin}
                    FROM dash_vendas v
                    ${needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : ''}
                    WHERE v.tenant_id = $1
                      AND ${dateExpr} >= $2
                      AND ${dateExpr} <= $3
                      ${statusAndWhere}
                      ${headerFilters}
                    ${groupBySeller ? 'GROUP BY v.vendedor_id_firebird' : ''}
                `;
            }

            const ipPositiveCond = 'COALESCE(ip.processo, 1) != 2 AND COALESCE(ip.valor_total, 0) >= 0';
            const extraSelectsJoin = mode === 'emitted_billed'
                ? `,
                    COUNT(DISTINCT CASE WHEN NOT (ip.billing_dt >= $2 AND ip.billing_dt <= $3) THEN ip.id_firebird END) AS fat_emitidos_pos_per_qtd,
                    COALESCE(SUM(CASE WHEN NOT (ip.billing_dt >= $2 AND ip.billing_dt <= $3) THEN ip.valor_rateado ELSE 0 END), 0) AS fat_emitidos_pos_per_valor`
                : mode === 'billed'
                ? `,
                    COUNT(DISTINCT CASE WHEN ${ipPositiveCond} AND NOT (ip.emission_dt >= $2 AND ip.emission_dt <= $3) THEN ip.id_firebird END) AS fat_periodos_ant_qtd,
                    COALESCE(SUM(CASE WHEN ${ipPositiveCond} AND NOT (ip.emission_dt >= $2 AND ip.emission_dt <= $3) THEN ip.valor_rateado ELSE 0 END), 0) AS fat_periodos_ant_valor,
                    COUNT(DISTINCT CASE WHEN NOT (${ipPositiveCond}) THEN ip.id_firebird END) AS devolucoes_qtd,
                    COALESCE(SUM(CASE WHEN NOT (${ipPositiveCond}) THEN ip.valor_rateado ELSE 0 END), 0) AS devolucoes_valor`
                : '';

            const mfIp = itemFilter.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca');
            return `
                SELECT
                    ${groupBySeller ? 'ip.vendedor_id_firebird,' : ''}
                    ${countExpr} AS ${qtdAlias},
                    COALESCE(SUM(ip.valor_rateado), 0) AS ${valAlias}${extraSelectsJoin}
                FROM (
                    SELECT
                        v.id_firebird,
                        v.vendedor_id_firebird,
                        v.valor_total,
                        v.processo,
                        ${billingDateExpr} AS billing_dt,
                        ${emissionDateExpr} AS emission_dt,
                        vi.marca,
                        p.marca AS p_marca,
                        CASE
                            WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY v.id_firebird) > 0 THEN
                                (${cfopUtil.getFaturamentoExpr('v')}) * (
                                    (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                    SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY v.id_firebird)
                                )
                            ELSE
                                (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                        END AS valor_rateado
                    FROM dash_vendas v
                    ${needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : ''}
                    JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE v.tenant_id = $1
                      AND ${dateExpr} >= $2
                      AND ${dateExpr} <= $3
                      ${statusAndWhere}
                      ${headerFilters}
                ) ip
                WHERE 1=1 ${mfIp}
                ${groupBySeller ? 'GROUP BY ip.vendedor_id_firebird' : ''}
            `;
        };

        // Query de faturamento principal com rateio proporcional de desconto do cabeçalho quando filtrado por marca
        const buildMainSalesSql = () => needsItemJoin ? `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.cliente_id_firebird, v.valor_total, v.processo, ${emissionDateExpr} AS emission_dt, (${cfopUtil.getFaturamentoExpr('v')}) AS valor_liq
                FROM dash_vendas v
                ${needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : ''}
                WHERE v.tenant_id = $1 AND ${billingDateExpr} >= $2 AND ${billingDateExpr} <= $3
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            ),
            ip AS (
                SELECT
                    vf.id_firebird,
                    vf.cliente_id_firebird,
                    vf.valor_total,
                    vf.processo,
                    vf.emission_dt,
                    vi.marca,
                    p.marca AS p_marca,
                    CASE
                        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                            vf.valor_liq * (
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                            )
                        ELSE
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                    END AS valor_rateado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT
                COALESCE(SUM(ip.valor_rateado), 0) AS total_bruto,
                COUNT(DISTINCT CASE WHEN COALESCE(ip.processo, 1) != 2 AND COALESCE(ip.valor_total, 0) >= 0 THEN ip.id_firebird END) AS total_pedidos,
                COUNT(DISTINCT CASE WHEN COALESCE(ip.processo, 1) != 2 AND COALESCE(ip.valor_total, 0) >= 0 THEN ip.cliente_id_firebird END) AS clientes_ativos,
                COUNT(DISTINCT CASE WHEN COALESCE(ip.processo, 1) != 2 AND COALESCE(ip.valor_total, 0) >= 0 AND NOT (ip.emission_dt >= $2 AND ip.emission_dt <= $3) THEN ip.id_firebird END) AS fat_periodos_ant_qtd,
                COALESCE(SUM(CASE WHEN COALESCE(ip.processo, 1) != 2 AND COALESCE(ip.valor_total, 0) >= 0 AND NOT (ip.emission_dt >= $2 AND ip.emission_dt <= $3) THEN ip.valor_rateado ELSE 0 END), 0) AS fat_periodos_ant_valor,
                COUNT(DISTINCT CASE WHEN COALESCE(ip.processo, 1) = 2 OR COALESCE(ip.valor_total, 0) < 0 THEN ip.id_firebird END) AS devolucoes_qtd,
                COALESCE(SUM(CASE WHEN COALESCE(ip.processo, 1) = 2 OR COALESCE(ip.valor_total, 0) < 0 THEN ip.valor_rateado ELSE 0 END), 0) AS devolucoes_valor
            FROM ip
            WHERE 1=1 ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
        ` : `
            SELECT 
                COALESCE(SUM(${cfopUtil.getFaturamentoExpr('v')}), 0) AS total_bruto,
                COUNT(DISTINCT CASE WHEN ${isPositiveSaleCond} THEN v.id_firebird END) AS total_pedidos,
                COUNT(DISTINCT CASE WHEN ${isPositiveSaleCond} THEN v.cliente_id_firebird END) AS clientes_ativos,
                COUNT(DISTINCT CASE WHEN ${isPositiveSaleCond} AND NOT (${emissionDateExpr} >= $2 AND ${emissionDateExpr} <= $3) THEN v.id_firebird END) AS fat_periodos_ant_qtd,
                COALESCE(SUM(CASE WHEN ${isPositiveSaleCond} AND NOT (${emissionDateExpr} >= $2 AND ${emissionDateExpr} <= $3) THEN (${cfopUtil.getFaturamentoExpr('v')}) ELSE 0 END), 0) AS fat_periodos_ant_valor,
                COUNT(DISTINCT CASE WHEN NOT (${isPositiveSaleCond}) THEN v.id_firebird END) AS devolucoes_qtd,
                COALESCE(SUM(CASE WHEN NOT (${isPositiveSaleCond}) THEN (${cfopUtil.getFaturamentoExpr('v')}) ELSE 0 END), 0) AS devolucoes_valor
            FROM dash_vendas v
            ${needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : ''}
            WHERE v.tenant_id = $1 AND ${billingDateExpr} >= $2 AND ${billingDateExpr} <= $3
              ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
        `;

        const start12m = new Date(end);
        start12m.setUTCFullYear(start12m.getUTCFullYear() - 1);

        const dfPortfolio = buildDeptoFilter(deptoId, 2, 'v');
        const vfPortfolio = buildVendedorFilter(resolvedSellerParam !== null ? String(resolvedSellerParam) : null, 2 + dfPortfolio.params.length, 'v', allowedSellers);
        const portfolioParams = [tenantId, ...dfPortfolio.params, ...vfPortfolio.params];

        const df12m = buildDeptoFilter(deptoId, 4, 'v');
        const vf12m = buildVendedorFilter(resolvedSellerParam !== null ? String(resolvedSellerParam) : null, 4 + df12m.params.length, 'v', allowedSellers);
        const params12m = [tenantId, toSafeSqlString(start12m), toSafeSqlString(end), ...df12m.params, ...vf12m.params];

        const df12mDev = buildDeptoFilter(deptoId, 4, 'v2');
        const vf12mDev = buildVendedorFilter(resolvedSellerParam !== null ? String(resolvedSellerParam) : null, 4 + df12mDev.params.length, 'v2', allowedSellers);
        const params12mDev = [tenantId, toSafeSqlString(start12m), toSafeSqlString(end), ...df12mDev.params, ...vf12mDev.params];

        const dfOrcRank = buildDeptoFilter(deptoId, 4, 'v');
        let orcRankIdx = 4 + dfOrcRank.params.length;
        const vfOrcRank = buildVendedorFilter(null, orcRankIdx, 'v', allowedSellers);
        orcRankIdx += vfOrcRank.params.length;
        const cfOrcRank = buildCidadeFilter(cidade, orcRankIdx, 'c');
        orcRankIdx += cfOrcRank.params.length;
        const mfOrcRank = buildMarcaFilter(marca, orcRankIdx, 'vi', 'p');
        const orcRankParams = [
            tenantId,
            toSafeSqlString(start),
            toSafeSqlString(end),
            ...dfOrcRank.params,
            ...vfOrcRank.params,
            ...cfOrcRank.params,
            ...(hasItemFilter ? mfOrcRank.params : [])
        ];
        const orcRankHeaderFilters = `${dfOrcRank.clause} ${vfOrcRank.clause} ${cfOrcRank.clause}`;
        const orcRankItemFilter = hasItemFilter ? mfOrcRank.clause : '';

        const periodMonths = [];
        {
            const cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
            const endMonth = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
            while (cur <= endMonth && periodMonths.length < 24) {
                periodMonths.push(`${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, '0')}`);
                cur.setUTCMonth(cur.getUTCMonth() + 1);
            }
        }
        const vfBrandMeta = buildVendedorFilter(resolvedSellerParam !== null ? String(resolvedSellerParam) : null, 3, 'm_ref', allowedSellers);
        const brandMetaParams = [tenantId, periodMonths, ...vfBrandMeta.params];
        const brandMetaSellerClause = vfBrandMeta.clause.replace(/m_ref\.vendedor_id_firebird/g, 'm.referencia_id');

        const currParams = getQueryParams(start, end, true);
        const currNoItemParams = getQueryParams(start, end, false);
        const prevParams = getQueryParams(prevStart, prevEnd, true);
        const currDevParams = buildDevParams(start, end);
        const prevDevParams = buildDevParams(prevStart, prevEnd);

        const [
            salesRes,
            devRes,
            salesPrevRes,
            devPrevRes,
            newClientsRes,
            portfolioClientsRes,
            topCityRes,
            topItemsConsolidatedRes,
            topClientsRes,
            trajectoryRes,
            dowRes,
            heatmapRes,
            invoicesRes,
            evol12mSales,
            evol12mDev,
            sellerNameRes,
            orcamentosRes,
            emitidosFaturadosRes,
            orcamentosListaRes,
            orcamentosRankingRes,
            brandMetasRes
        ] = await Promise.all([
            // 1. Faturamento Mês Atual (com rateio proporcional quando filtrado por marca) + Pedidos + Clientes Ativos
            db.query(buildMainSalesSql(), currParams),

            // 1b. Devoluções Mês Atual (sem JOIN cartesiano com dash_vendas_itens)
            db.query(`
                SELECT COALESCE(SUM(d.valor), 0) AS total
                FROM dash_devolucoes d
                ${devJoins}
                WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                  ${dfDev.clause} ${vfDev.clause} ${cfDev.clause} ${mfDev.clause} ${cfopUtil.getDevolucaoNfFilterClause('v', 'd')}
            `, currDevParams),

            // 2. Faturamento Anterior (Mês Anterior)
            db.query(buildMainSalesSql(), prevParams),

            // 2b. Devoluções Mês Anterior
            db.query(`
                SELECT COALESCE(SUM(d.valor), 0) AS total
                FROM dash_devolucoes d
                ${devJoins}
                WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                  ${dfDev.clause} ${vfDev.clause} ${cfDev.clause} ${mfDev.clause} ${cfopUtil.getDevolucaoNfFilterClause('v', 'd')}
            `, prevDevParams),

            // 3. Clientes Novos
            db.query(`
                SELECT COUNT(DISTINCT c.id_firebird) AS total
                FROM dash_clientes c
                JOIN dash_vendas v ON v.cliente_id_firebird = c.id_firebird AND v.tenant_id = c.tenant_id
                ${needsItemJoin ? 'INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id' : ''}
                WHERE c.tenant_id = $1 
                  AND c.data_cadastro >= $2 AND c.data_cadastro <= $3
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${mf.clause}
            `, currParams),

            // 3b. Clientes na Carteira (respeitando filial, vendedor e RLS)
            db.query(`
                SELECT COUNT(DISTINCT v.cliente_id_firebird) AS total
                FROM dash_vendas v
                WHERE v.tenant_id = $1 
                  ${salesFilter} ${dfPortfolio.clause} ${vfPortfolio.clause}
            `, portfolioParams),

            // 4. Cidade Top
            db.query(`
                SELECT COALESCE(c.cidade, 'Não Informada') AS cidade, SUM(${sellerValueExpr}) AS total
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                ${needsItemJoin ? 'INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id' : ''}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesClauses}
                GROUP BY 1 ORDER BY total DESC LIMIT 1
            `, currParams),

            // 5. Top Marcas + Top Grupos + Top Produtos consolidados em 1 único scan de dash_vendas_itens
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) as valor_liq
                    FROM dash_vendas v
                    ${needsCidadeJoin ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : ''}
                    WHERE v.tenant_id = $1 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                ),
                ib_all AS MATERIALIZED (
                    SELECT
                        COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') AS marca_nome,
                        COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), ''), 'S/ GRUPO') AS grupo_nome,
                        COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'Produto ' || COALESCE(vi.produto_id_firebird::text, '?')) AS produto_nome,
                        vi.marca AS vi_marca,
                        p.marca AS p_marca,
                        CASE
                            WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
                                vf.valor_liq * (
                                    (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                                    SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
                                )
                            ELSE
                                (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                        END AS val
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                ),
                ib AS (
                    SELECT * FROM ib_all
                    WHERE 1=1 ${mf.clause.replace(/\bvi\.marca\b/g, 'ib_all.vi_marca').replace(/\bp\.marca\b/g, 'ib_all.p_marca')}
                )
                SELECT
                    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
                        SELECT marca_nome AS nome, SUM(val) AS total FROM ib GROUP BY 1 ORDER BY total DESC LIMIT 15
                    ) t) AS top_marcas_rows,
                    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
                        SELECT grupo_nome AS nome, SUM(val) AS total FROM ib GROUP BY 1 ORDER BY total DESC LIMIT 10
                    ) t) AS top_grupos_rows,
                    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
                        SELECT produto_nome AS nome, SUM(val) AS total FROM ib GROUP BY 1 ORDER BY total DESC LIMIT 10
                    ) t) AS top_produtos_rows
            `, currParams),

            // 5b. Top Clientes
            db.query(`
                SELECT COALESCE(c.nome, 'Cliente ' || COALESCE(v.cliente_id_firebird::text, '?')) AS nome, SUM(${sellerValueExpr}) AS total
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                ${needsItemJoin ? 'INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id' : ''}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesClauses}
                GROUP BY 1 ORDER BY total DESC LIMIT 10
            `, currParams),

            // 6. Histórico de Vendas (Evolução Diária)
            db.query(`
                SELECT 
                    TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'DD/MM') AS dia,
                    SUM(${sellerValueExpr}) AS total
                FROM dash_vendas v
                ${salesJoins}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesClauses}
                GROUP BY DATE_TRUNC('day', COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)), TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'DD/MM')
                ORDER BY DATE_TRUNC('day', COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) ASC
            `, currParams),

            // 7. Vendas por Dia da Semana
            db.query(`
                SELECT 
                    EXTRACT(ISODOW FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) AS dow_num,
                    SUM(${sellerValueExpr}) AS total
                FROM dash_vendas v
                ${salesJoins}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesClauses}
                GROUP BY 1 ORDER BY 1 ASC
            `, currParams),

            // 8. Mapa de Calor (Dia vs Semana do Mês)
            db.query(`
                SELECT 
                    EXTRACT(ISODOW FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) AS dow,
                    CEIL(EXTRACT(DAY FROM COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) / 7.0) AS week,
                    SUM(${sellerValueExpr}) AS total
                FROM dash_vendas v
                ${salesJoins}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesClauses}
                GROUP BY 1, 2
            `, currParams),

            // 9. Notas Fiscais do Vendedor
            db.query(`
                SELECT 
                    v.id_firebird as id,
                    v.numero_pedido as numero_nota,
                    c.nome as cliente,
                    TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'DD/MM/YYYY') as data,
                    SUM(${sellerValueExpr}) as valor,
                    v.status
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                ${needsItemJoin ? 'INNER JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id' : ''}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesClauses}
                GROUP BY v.id_firebird, v.numero_pedido, c.nome, COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), v.status
                ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC, v.id_firebird DESC
                LIMIT 30
            `, currParams),

            // 11a. Evolução nos últimos 12 meses (Vendas — respeitando filial e RLS)
            db.query(`
                SELECT 
                    TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'MM/YYYY') AS mes_ano,
                    DATE_TRUNC('month', COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda)) AS mes_trunc,
                    COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS total
                FROM dash_vendas v
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter} ${df12m.clause} ${vf12m.clause}
                GROUP BY 1, 2
                ORDER BY mes_trunc ASC
            `, params12m),

            // 11b. Evolução nos últimos 12 meses (Devoluções — respeitando filial e RLS)
            db.query(`
                SELECT 
                    TO_CHAR(d.data_devolucao, 'MM/YYYY') AS mes_ano,
                    COALESCE(SUM(d.valor), 0) AS total
                FROM dash_devolucoes d
                LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
                WHERE d.tenant_id = $1 
                  AND d.data_devolucao >= $2 AND d.data_devolucao <= $3
                  ${df12mDev.clause} ${vf12mDev.clause}
                  ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
                GROUP BY 1
            `, params12mDev),

            // Nome do vendedor (quando filtrado)
            resolvedSellerParam
                ? db.query(`SELECT TRIM(nome) AS nome FROM dash_vendedores WHERE tenant_id = $1 AND id_firebird = $2`, [tenantId, resolvedSellerParam])
                : Promise.resolve({ rows: [] }),

            // 12a. Orçamentos em Aberto (Data de Emissão)
            db.query(buildFunnelAggSql({
                dateExpr: emissionDateExpr,
                statusAndWhere: openBudgetClause,
                headerFilters: `${df.clause} ${vf.clause} ${cf.clause}`,
                itemFilter: hasItemFilter ? mf.clause : '',
                positiveCountOnly: false,
                groupBySeller: false,
                qtdAlias: 'orcamentos_qtd',
                valAlias: 'orcamentos_valor'
            }), currParams),

            // 12a-2. Pedidos Faturados Emitidos no Período (Data de Emissão) — compõe Total Emitido (Em Aberto + Faturado por Emissão)
            db.query(buildFunnelAggSql({
                dateExpr: emissionDateExpr,
                statusAndWhere: `${salesFilter} AND ${isPositiveSaleCond}`,
                headerFilters: `${df.clause} ${vf.clause} ${cf.clause}`,
                itemFilter: hasItemFilter ? mf.clause : '',
                positiveCountOnly: false,
                groupBySeller: false,
                qtdAlias: 'fat_emitidos_qtd',
                valAlias: 'fat_emitidos_valor',
                mode: 'emitted_billed'
            }), currParams),

            // 12b. Orçamentos Lista (Em Aberto por Data de Emissão)
            db.query(`
                SELECT 
                    v.id_firebird AS id,
                    v.numero_pedido,
                    COALESCE(NULLIF(TRIM(c.nome), ''), 'Consumidor') AS cliente,
                    TO_CHAR(${emissionDateExpr}, 'DD/MM/YYYY') AS data,
                    (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor,
                    TRIM(v.status) AS status
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1
                  AND ${emissionDateExpr} >= $2
                  AND ${emissionDateExpr} <= $3
                  ${openBudgetClause}
                  ${df.clause} ${vf.clause} ${cf.clause}
                ORDER BY ${emissionDateExpr} DESC, v.id_firebird DESC
                LIMIT 50
            `, currNoItemParams),

            // 12c. Ranking Comercial por Vendedor (Em Aberto Emissão | Total Emitido Emissão | Faturado Data Faturamento | Conversão R$ & Qtd)
            db.query(`
                WITH fat_v AS (
                    ${buildFunnelAggSql({
                        dateExpr: billingDateExpr,
                        statusAndWhere: salesFilter,
                        headerFilters: orcRankHeaderFilters,
                        itemFilter: orcRankItemFilter,
                        positiveCountOnly: true,
                        groupBySeller: true,
                        qtdAlias: 'pedidos_efetivados',
                        valAlias: 'valor_efetivado',
                        mode: 'billed'
                    })}
                ),
                orc_v AS (
                    ${buildFunnelAggSql({
                        dateExpr: emissionDateExpr,
                        statusAndWhere: openBudgetClause,
                        headerFilters: orcRankHeaderFilters,
                        itemFilter: orcRankItemFilter,
                        positiveCountOnly: false,
                        groupBySeller: true,
                        qtdAlias: 'orcamentos_qtd',
                        valAlias: 'orcamentos_valor',
                        mode: 'open'
                    })}
                ),
                emit_fat_v AS (
                    ${buildFunnelAggSql({
                        dateExpr: emissionDateExpr,
                        statusAndWhere: `${salesFilter} AND ${isPositiveSaleCond}`,
                        headerFilters: orcRankHeaderFilters,
                        itemFilter: orcRankItemFilter,
                        positiveCountOnly: false,
                        groupBySeller: true,
                        qtdAlias: 'fat_emitidos_qtd',
                        valAlias: 'fat_emitidos_valor',
                        mode: 'emitted_billed'
                    })}
                )
                SELECT 
                    COALESCE(f.vendedor_id_firebird, o.vendedor_id_firebird, ef.vendedor_id_firebird) AS vendedor_id,
                    COALESCE(NULLIF(TRIM(vend.nome), ''), 'Vendedor #' || COALESCE(f.vendedor_id_firebird::text, o.vendedor_id_firebird::text, ef.vendedor_id_firebird::text, '?')) AS vendedor_nome,
                    COALESCE(f.pedidos_efetivados, 0) AS pedidos_efetivados,
                    COALESCE(f.valor_efetivado, 0) AS valor_efetivado,
                    COALESCE(f.fat_periodos_ant_qtd, 0) AS fat_periodos_ant_qtd,
                    COALESCE(f.fat_periodos_ant_valor, 0) AS fat_periodos_ant_valor,
                    COALESCE(f.devolucoes_qtd, 0) AS devolucoes_qtd,
                    COALESCE(f.devolucoes_valor, 0) AS devolucoes_valor,
                    COALESCE(o.orcamentos_qtd, 0) AS orcamentos_qtd,
                    COALESCE(o.orcamentos_valor, 0) AS orcamentos_valor,
                    COALESCE(ef.fat_emitidos_qtd, 0) AS fat_emitidos_qtd,
                    COALESCE(ef.fat_emitidos_valor, 0) AS fat_emitidos_valor,
                    COALESCE(ef.fat_emitidos_pos_per_qtd, 0) AS fat_emitidos_pos_per_qtd,
                    COALESCE(ef.fat_emitidos_pos_per_valor, 0) AS fat_emitidos_pos_per_valor
                FROM fat_v f
                FULL OUTER JOIN orc_v o ON o.vendedor_id_firebird = f.vendedor_id_firebird
                FULL OUTER JOIN emit_fat_v ef ON ef.vendedor_id_firebird = COALESCE(f.vendedor_id_firebird, o.vendedor_id_firebird)
                LEFT JOIN dash_vendedores vend ON vend.id_firebird = COALESCE(f.vendedor_id_firebird, o.vendedor_id_firebird, ef.vendedor_id_firebird) AND vend.tenant_id = $1
                WHERE COALESCE(f.vendedor_id_firebird, o.vendedor_id_firebird, ef.vendedor_id_firebird) IS NOT NULL
                  ${getActiveSellerClause('vend')}
                ORDER BY valor_efetivado DESC, (COALESCE(o.orcamentos_valor, 0) + COALESCE(ef.fat_emitidos_valor, 0)) DESC
            `, orcRankParams),

            // 13. Metas por marca no período (para suportar filtro "Somente marcas com metas")
            periodMonths.length > 0
                ? db.query(`
                    SELECT
                        UPPER(TRIM(COALESCE(dm.nome, ''))) AS marca_nome,
                        COALESCE(SUM(mvm.valor_meta), 0)::numeric(15,2) AS meta_valor
                    FROM dash_metas_vendedor_marca mvm
                    JOIN dash_metas_dashboard m
                      ON m.tenant_id = mvm.tenant_id AND m.id = mvm.meta_vendedor_id
                    LEFT JOIN dash_marcas dm
                      ON dm.tenant_id = mvm.tenant_id AND dm.id_firebird = mvm.marca_id
                    WHERE mvm.tenant_id = $1
                      AND m.tipo IN ('vendedor_fat', 'vendedor')
                      AND (LPAD(mvm.ano::text, 4, '0') || '-' || LPAD(mvm.mes::text, 2, '0')) = ANY($2::text[])
                      AND mvm.valor_meta > 0
                      ${brandMetaSellerClause}
                    GROUP BY 1
                `, brandMetaParams).catch(() => ({ rows: [] }))
                : Promise.resolve({ rows: [] })
        ]);

        const faturamento = parseFloat(salesRes.rows[0].total_bruto || 0) - parseFloat(devRes.rows[0].total || 0);
        const total_pedidos = parseInt(salesRes.rows[0].total_pedidos || 0, 10);
        const ticket_medio = total_pedidos > 0 ? faturamento / total_pedidos : 0;

        const faturamento_anterior = parseFloat(salesPrevRes.rows[0].total_bruto || 0) - parseFloat(devPrevRes.rows[0].total || 0);
        const crescimento_pct = faturamento_anterior > 0 ? ((faturamento - faturamento_anterior) / faturamento_anterior) * 100 : 0;

        const clientes_novos = parseInt(newClientsRes.rows[0]?.total || 0, 10);
        const clientes_ativos = parseInt(salesRes.rows[0]?.clientes_ativos || 0, 10);
        const clientes_na_carteira = parseInt(portfolioClientsRes.rows[0]?.total || 0, 10);
        const cobertura_carteira = clientes_na_carteira > 0 
            ? Math.round((clientes_ativos / clientes_na_carteira) * 1000) / 10 
            : 0;
        const novos_pct = clientes_ativos > 0 ? (clientes_novos / clientes_ativos) * 100 : 0;
        const antigos_pct = 100 - novos_pct;

        const cidade_top = topCityRes.rowCount > 0 ? topCityRes.rows[0].cidade : 'N/A';
        const cidade_top_valor = topCityRes.rowCount > 0 ? parseFloat(topCityRes.rows[0].total || 0) : 0;

        const topItemsRow = topItemsConsolidatedRes.rows[0] || {};
        const topBrandsRows = topItemsRow.top_marcas_rows || [];
        const topGroupsRows = topItemsRow.top_grupos_rows || [];
        const topProductsRows = topItemsRow.top_produtos_rows || [];

        const brandMetaMap = new Map();
        for (const bm of (brandMetasRes?.rows || [])) {
            const key = String(bm.marca_nome || '').trim().toUpperCase();
            if (key) brandMetaMap.set(key, parseFloat(bm.meta_valor || 0));
        }

        const totalBrandsSum = topBrandsRows.reduce((acc, r) => acc + Math.max(0, parseFloat(r.total || 0)), 0);
        const top_marcas = topBrandsRows.map((r, i) => {
            const val = parseFloat(r.total || 0);
            const metaVal = brandMetaMap.get(String(r.nome || '').trim().toUpperCase()) || 0;
            return {
                rank: i + 1,
                name: r.nome,
                value: val,
                share: totalBrandsSum > 0 ? Math.round((val / totalBrandsSum) * 1000) / 10 : 0,
                meta_valor: metaVal,
                tem_meta: metaVal > 0
            };
        });

        const totalClientsSum = topClientsRes.rows.reduce((acc, r) => acc + Math.max(0, parseFloat(r.total || 0)), 0);
        const top_clientes = topClientsRes.rows.map((r, i) => {
            const val = parseFloat(r.total || 0);
            return {
                rank: i + 1,
                name: r.nome,
                value: val,
                share: totalClientsSum > 0 ? Math.round((val / totalClientsSum) * 1000) / 10 : 0
            };
        });

        const totalGroupsSum = topGroupsRows.reduce((acc, r) => acc + Math.max(0, parseFloat(r.total || 0)), 0);
        const top_grupos = topGroupsRows.map((r, i) => {
            const val = parseFloat(r.total || 0);
            return {
                rank: i + 1,
                name: r.nome,
                value: val,
                share: totalGroupsSum > 0 ? Math.round((val / totalGroupsSum) * 1000) / 10 : 0
            };
        });

        const totalProductsSum = topProductsRows.reduce((acc, r) => acc + Math.max(0, parseFloat(r.total || 0)), 0);
        const top_produtos = topProductsRows.map((r, i) => {
            const val = parseFloat(r.total || 0);
            return {
                rank: i + 1,
                name: r.nome,
                value: val,
                share: totalProductsSum > 0 ? Math.round((val / totalProductsSum) * 1000) / 10 : 0
            };
        });

        const historico_vendas = trajectoryRes.rows.map(t => ({ dia: t.dia, valor: parseFloat(t.total || 0) }));

        const dowNames = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];
        const vendas_por_dia_semana = Array.from({ length: 7 }, (_, i) => {
            const row = dowRes.rows.find(r => parseInt(r.dow_num) === i + 1);
            return {
                dia: dowNames[i],
                valor: row ? parseFloat(row.total || 0) : 0
            };
        });

        const heatmap_dados = [];
        for (let dow = 1; dow <= 7; dow++) {
            const diaNome = dowNames[dow - 1];
            for (let week = 1; week <= 5; week++) {
                const match = heatmapRes.rows.find(r => parseInt(r.dow) === dow && parseInt(r.week) === week);
                heatmap_dados.push({
                    dia: diaNome,
                    semana: `S${week}`,
                    valor: match ? parseFloat(match.total || 0) : 0
                });
            }
        }

        const notas_fiscais = invoicesRes.rows.map(r => ({
            cod: String(r.id),
            numero_nota: r.numero_nota || '-',
            cliente: r.cliente || 'Consumidor',
            data: r.data,
            valor: parseFloat(r.valor || 0),
            status: r.status
        }));

        // 10. Melhor Mês dos últimos 12 meses (calculado a partir de evol12mSales)
        let melhor_mes_12m = { mes: 'N/A', valor: 0 };
        for (const row of evol12mSales.rows) {
            const val = parseFloat(row.total || 0);
            if (melhor_mes_12m.mes === 'N/A' || val > melhor_mes_12m.valor) {
                melhor_mes_12m = { mes: row.mes_ano, valor: val };
            }
        }

        const evolucao_12m = evol12mSales.rows.map(s => {
            const dev = evol12mDev.rows.find(d => d.mes_ano === s.mes_ano);
            const devVal = dev ? parseFloat(dev.total || 0) : 0;
            return {
                mes: s.mes_ano,
                valor: parseFloat(s.total || 0) - devVal
            };
        });

        const padDate = (n) => String(n).padStart(2, '0');
        const formatDateStr = (d) => `${padDate(d.getDate())}/${padDate(d.getMonth() + 1)}/${d.getFullYear()}`;
        const start_date = formatDateStr(start);
        const end_date = formatDateStr(end);

        let vendedor_nome = 'Todos os Vendedores';
        if (resolvedSellerParam) {
            vendedor_nome = sellerNameRes.rows[0]?.nome || `Vendedor #${resolvedSellerParam}`;
        }

        const orcamentos_qtd = parseInt(orcamentosRes.rows[0]?.orcamentos_qtd || 0, 10);
        const orcamentos_valor = parseFloat(orcamentosRes.rows[0]?.orcamentos_valor || 0);
        const faturados_emitidos_qtd = parseInt(emitidosFaturadosRes.rows[0]?.fat_emitidos_qtd || 0, 10);
        const faturados_emitidos_valor = parseFloat(emitidosFaturadosRes.rows[0]?.fat_emitidos_valor || 0);
        const faturados_emitidos_pos_per_qtd = parseInt(emitidosFaturadosRes.rows[0]?.fat_emitidos_pos_per_qtd || 0, 10);
        const faturados_emitidos_pos_per_valor = Math.round(parseFloat(emitidosFaturadosRes.rows[0]?.fat_emitidos_pos_per_valor || 0) * 100) / 100;
        const faturados_emitidos_no_per_qtd = Math.max(0, faturados_emitidos_qtd - faturados_emitidos_pos_per_qtd);
        const faturados_emitidos_no_per_valor = Math.round((faturados_emitidos_valor - faturados_emitidos_pos_per_valor) * 100) / 100;

        const fat_periodos_ant_qtd = parseInt(salesRes.rows[0]?.fat_periodos_ant_qtd || 0, 10);
        const fat_periodos_ant_valor = Math.round(parseFloat(salesRes.rows[0]?.fat_periodos_ant_valor || 0) * 100) / 100;
        const fat_mesmo_periodo_qtd = Math.max(0, total_pedidos - fat_periodos_ant_qtd);
        const devolucoes_qtd = parseInt(salesRes.rows[0]?.devolucoes_qtd || 0, 10);
        const devolucoes_valor = Math.round((parseFloat(salesRes.rows[0]?.devolucoes_valor || 0) - parseFloat(devRes.rows[0]?.total || 0)) * 100) / 100;

        const total_emitido_qtd = orcamentos_qtd + faturados_emitidos_qtd;
        const total_emitido_valor = Math.round((orcamentos_valor + faturados_emitidos_valor) * 100) / 100;

        // Fórmula oficial escolhida: Taxa de Conversão em Valor (Total Faturado [Data Faturamento] / Total Emitido [Data Emissão])
        // + indicador secundário em Quantidade (Pedidos Faturados / Total Emitido em Qtd)
        const taxa_conversao_valor = total_emitido_valor > 0
            ? Math.round((Math.max(0, faturamento) / total_emitido_valor) * 1000) / 10
            : 0;
        const taxa_conversao_qtd = total_emitido_qtd > 0
            ? Math.round((total_pedidos / total_emitido_qtd) * 1000) / 10
            : 0;
        const taxa_conversao = taxa_conversao_valor;

        const orcamentos_lista = orcamentosListaRes.rows.map(r => ({
            cod: String(r.id),
            numero_pedido: r.numero_pedido || String(r.id),
            cliente: r.cliente,
            data: r.data,
            valor: parseFloat(r.valor || 0),
            status: r.status || 'ORÇAMENTO'
        }));

        const ranking_conversao_vendedores = orcamentosRankingRes.rows.map((r, idx) => {
            const pEfet = parseInt(r.pedidos_efetivados || 0, 10);
            const valEfet = parseFloat(r.valor_efetivado || 0);
            const fatAntQtd = parseInt(r.fat_periodos_ant_qtd || 0, 10);
            const fatAntVal = Math.round(parseFloat(r.fat_periodos_ant_valor || 0) * 100) / 100;
            const fatMesmoPerQtd = Math.max(0, pEfet - fatAntQtd);
            const devQtd = parseInt(r.devolucoes_qtd || 0, 10);
            const devVal = Math.round(parseFloat(r.devolucoes_valor || 0) * 100) / 100;

            const oQtd = parseInt(r.orcamentos_qtd || 0, 10);
            const oVal = parseFloat(r.orcamentos_valor || 0);
            const efQtd = parseInt(r.fat_emitidos_qtd || 0, 10);
            const efVal = parseFloat(r.fat_emitidos_valor || 0);
            const efPosPerQtd = parseInt(r.fat_emitidos_pos_per_qtd || 0, 10);
            const efPosPerVal = Math.round(parseFloat(r.fat_emitidos_pos_per_valor || 0) * 100) / 100;
            const efNoPerQtd = Math.max(0, efQtd - efPosPerQtd);
            const efNoPerVal = Math.round((efVal - efPosPerVal) * 100) / 100;

            const totEmitQtd = oQtd + efQtd;
            const totEmitVal = Math.round((oVal + efVal) * 100) / 100;
            const convVal = totEmitVal > 0 ? Math.round((Math.max(0, valEfet) / totEmitVal) * 1000) / 10 : 0;
            const convQtd = totEmitQtd > 0 ? Math.round((pEfet / totEmitQtd) * 1000) / 10 : 0;
            return {
                rank: idx + 1,
                vendedor_id: r.vendedor_id,
                vendedor_nome: r.vendedor_nome,
                orcamentos_qtd: oQtd,
                orcamentos_valor: oVal,
                total_emitido_qtd: totEmitQtd,
                total_emitido_valor: totEmitVal,
                faturados_emitidos_qtd: efQtd,
                faturados_emitidos_valor: efVal,
                faturados_emitidos_no_per_qtd: efNoPerQtd,
                faturados_emitidos_no_per_valor: efNoPerVal,
                faturados_emitidos_pos_per_qtd: efPosPerQtd,
                faturados_emitidos_pos_per_valor: efPosPerVal,
                pedidos_efetivados: pEfet,
                valor_efetivado: valEfet,
                fat_mesmo_periodo_qtd: fatMesmoPerQtd,
                fat_periodos_ant_qtd: fatAntQtd,
                fat_periodos_ant_valor: fatAntVal,
                devolucoes_qtd: devQtd,
                devolucoes_valor: devVal,
                taxa_conversao: convVal,
                taxa_conversao_valor: convVal,
                taxa_conversao_qtd: convQtd
            };
        });

        // Meta real do vendedor / equipe / marca cadastrada em dash_metas_dashboard / dash_metas_vendedor_marca
        const realMetaVendedor = await resolvePeriodMetaTotal(tenantId, {
            startDate: start,
            endDate: end,
            deptoId,
            vendedorId: resolvedSellerParam,
            marca,
            allowedSellers: req.user?.allowedSellers ?? null,
            allowedBrands: req.user?.allowedBrands ?? null,
            metric: 'faturamento',
        });

        const payload = {
            vendedor_id: resolvedSellerParam || 'todas',
            vendedor_nome,
            faturamento,
            ticket_medio,
            notas_emitidas: total_pedidos,
            pedidos_efetivados: total_pedidos,
            orcamentos_qtd,
            orcamentos_valor,
            faturados_emitidos_qtd,
            faturados_emitidos_valor,
            faturados_emitidos_no_per_qtd,
            faturados_emitidos_no_per_valor,
            faturados_emitidos_pos_per_qtd,
            faturados_emitidos_pos_per_valor,
            fat_mesmo_periodo_qtd,
            fat_periodos_ant_qtd,
            fat_periodos_ant_valor,
            devolucoes_qtd,
            devolucoes_valor,
            total_emitido_qtd,
            total_emitido_valor,
            taxa_conversao,
            taxa_conversao_valor,
            taxa_conversao_qtd,
            orcamentos_lista,
            ranking_conversao_vendedores,
            clientes_novos,
            clientes_ativos,
            novos_pct,
            antigos_pct,
            cidade_top,
            cidade_top_valor,
            crescimento_pct,
            meta_vendedor: Math.round((realMetaVendedor || 0) * 100) / 100,
            clientes_na_carteira,
            cobertura_carteira,
            faturamento_anterior,
            top_marcas,
            top_clientes,
            top_grupos,
            top_produtos,
            historico_vendas,
            vendas_por_dia_semana,
            heatmap_dados,
            notas_fiscais,
            melhor_mes_12m,
            evolucao_12m,
            start_date,
            end_date
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// ==========================================
// MÓDULO: GESTÃO DE COMPRAS POR FORNECEDOR
// ==========================================

// 1. GET /api/bi/compras/resumo
router.get('/compras/resumo', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('compras-resumo', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getBiDateRange(req, tenantId);
        const { fornecedor_id, categoria, status_estoque } = req.query;

        let comprasClause = '';
        let comprasParams = [tenantId, toSafeSqlString(start), toSafeSqlString(end)];
        if (fornecedor_id) {
            comprasClause += ` AND c.id_firebird = $4`;
            comprasParams.push(parseInt(fornecedor_id, 10));
        }

        const apenasComCompra = req.query.apenas_com_compra !== 'false';
        let alertFilter = '';
        if (status_estoque === 'comprar') {
            alertFilter = 'AND (COALESCE(p.estoque, 0) <= 0)';
        } else if (status_estoque === 'atencao') {
            alertFilter = 'AND (p.estoque > 0 AND p.estoque <= p.estoque_minimo AND p.estoque_minimo > 0)';
        } else if (status_estoque === 'sem_cadastro') {
            alertFilter = 'AND (COALESCE(p.estoque_minimo, 0) <= 0)';
        }

        let comprasJoinFilter = '';
        if (apenasComCompra) {
            comprasJoinFilter = 'AND ult.cliente_id_firebird IS NOT NULL';
        }

        const [
            fCountRes,
            comprasRes,
            estoqueKpiRes,
            ultimasComprasRes,
            topFornecRes,
            alertasRes
        ] = await Promise.all([
            // 1. Total Fornecedores
            db.query(
                `SELECT count(*) as total FROM dash_clientes WHERE tenant_id = $1 AND tipo = '2'`,
                [tenantId]
            ),

            // 2. Compras no período
            db.query(`
                SELECT 
                    COALESCE(SUM(v.valor_total), 0) as total_comprado,
                    COUNT(DISTINCT v.id_firebird) as total_pedidos,
                    COUNT(DISTINCT vi.produto_id_firebird) as produtos_comprados
                FROM dash_vendas v
                JOIN dash_clientes c ON c.tenant_id = v.tenant_id AND c.id_firebird = v.cliente_id_firebird
                LEFT JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
                WHERE v.tenant_id = $1 AND c.tipo = '2'
                  AND COALESCE(v.processo, 1) != 9
                  AND v.data_venda >= $2 AND v.data_venda <= $3
                  ${comprasClause}
            `, comprasParams),

            // 3. Indicadores de estoque
            db.query(`
                SELECT 
                    COUNT(*) FILTER (WHERE estoque <= estoque_minimo AND estoque_minimo > 0) as produtos_estoque_baixo,
                    COUNT(*) FILTER (WHERE COALESCE(estoque, 0) <= 0) as produtos_zerados,
                    COUNT(*) FILTER (WHERE COALESCE(estoque_minimo, 0) <= 0) as produtos_sem_minimo
                FROM dash_produtos
                WHERE tenant_id = $1 AND ativo = true
            `, [tenantId]),

            // 4. Últimas Compras realizadas (10 mais recentes)
            db.query(`
                SELECT 
                    v.id_firebird as id,
                    v.numero_pedido,
                    v.numero_nota,
                    v.data_venda as data_compra,
                    v.valor_total,
                    c.id_firebird as fornecedor_id,
                    c.nome as fornecedor_nome,
                    c.cidade,
                    c.estado,
                    COUNT(vi.id) as total_itens,
                    COALESCE(v.status, 'Recebida') as status
                FROM dash_vendas v
                JOIN dash_clientes c ON c.tenant_id = v.tenant_id AND c.id_firebird = v.cliente_id_firebird
                LEFT JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
                WHERE v.tenant_id = $1 AND c.tipo = '2'
                  AND COALESCE(v.processo, 1) != 9
                GROUP BY v.id_firebird, v.numero_pedido, v.numero_nota, v.data_venda, v.valor_total, c.id_firebird, c.nome, c.cidade, c.estado, v.status
                ORDER BY v.data_venda DESC
                LIMIT 10
            `, [tenantId]),

            // 5. Fornecedores com maior valor comprado
            db.query(`
                SELECT 
                    c.id_firebird,
                    c.nome,
                    c.documento,
                    c.cidade,
                    c.estado,
                    SUM(v.valor_total) as total_comprado,
                    COUNT(DISTINCT v.id_firebird) as qtd_pedidos,
                    MAX(v.data_venda) as ultima_compra
                FROM dash_vendas v
                JOIN dash_clientes c ON c.tenant_id = v.tenant_id AND c.id_firebird = v.cliente_id_firebird
                WHERE v.tenant_id = $1 AND c.tipo = '2' AND c.nome NOT ILIKE '%CONSUMIDOR%'
                  AND COALESCE(v.processo, 1) != 9
                  AND v.data_venda >= $2 AND v.data_venda <= $3
                GROUP BY c.id_firebird, c.nome, c.documento, c.cidade, c.estado
                ORDER BY total_comprado DESC
                LIMIT 6
            `, [tenantId, toSafeSqlString(start), toSafeSqlString(end)]),

            // 6. Alertas de Estoque (com CTE pré-agregada de última compra por fornecedor em vez de LATERAL N+1)
            db.query(`
                WITH ult_fornec AS MATERIALIZED (
                    SELECT DISTINCT ON (vi.produto_id_firebird)
                        vi.produto_id_firebird,
                        v.cliente_id_firebird,
                        c2.nome AS fornecedor_nome
                    FROM dash_clientes c2
                    JOIN dash_vendas v ON v.tenant_id = c2.tenant_id AND v.cliente_id_firebird = c2.id_firebird
                    JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
                    WHERE c2.tenant_id = $1 AND c2.tipo = '2'
                      AND COALESCE(v.processo, 1) != 9
                    ORDER BY vi.produto_id_firebird, v.data_venda DESC
                )
                SELECT 
                    p.id_firebird as produto_id,
                    p.nome as produto,
                    p.codigo as sku,
                    p.categoria,
                    p.marca,
                    COALESCE(p.estoque, 0) as estoque_atual,
                    COALESCE(p.estoque_minimo, 0) as estoque_minimo,
                    p.custo,
                    ult.fornecedor_nome,
                    ult.cliente_id_firebird as fornecedor_id,
                    GREATEST(0, COALESCE(p.estoque_minimo, 0) - COALESCE(p.estoque, 0)) as sugestao_compra,
                    CASE
                        WHEN COALESCE(p.estoque, 0) <= 0 THEN 'comprar'
                        WHEN COALESCE(p.estoque, 0) <= COALESCE(p.estoque_minimo, 0) AND COALESCE(p.estoque_minimo, 0) > 0 THEN 'atencao'
                        WHEN COALESCE(p.estoque_minimo, 0) <= 0 THEN 'sem_cadastro'
                        ELSE 'normal'
                    END as status
                FROM dash_produtos p
                LEFT JOIN ult_fornec ult ON ult.produto_id_firebird = p.id_firebird
                WHERE p.tenant_id = $1 AND p.ativo = true
                  AND (p.estoque <= p.estoque_minimo OR p.estoque <= 0 OR p.estoque_minimo <= 0)
                  ${comprasJoinFilter}
                  ${alertFilter}
                ORDER BY 
                    CASE 
                        WHEN COALESCE(p.estoque, 0) <= 0 THEN 1
                        WHEN p.estoque <= p.estoque_minimo AND p.estoque_minimo > 0 THEN 2
                        ELSE 3
                    END,
                    p.estoque ASC
                LIMIT 50
            `, [tenantId])
        ]);

        const total_fornecedores = parseInt(fCountRes.rows[0]?.total || 0, 10);
        const total_comprado = parseFloat(comprasRes.rows[0]?.total_comprado || 0);
        const total_pedidos = parseInt(comprasRes.rows[0]?.total_pedidos || 0, 10);
        const produtos_comprados = parseInt(comprasRes.rows[0]?.produtos_comprados || 0, 10);
        const produtos_estoque_baixo = parseInt(estoqueKpiRes.rows[0]?.produtos_estoque_baixo || 0, 10);
        const produtos_zerados = parseInt(estoqueKpiRes.rows[0]?.produtos_zerados || 0, 10);
        const produtos_sem_minimo = parseInt(estoqueKpiRes.rows[0]?.produtos_sem_minimo || 0, 10);

        const payload = {
            kpis: {
                total_fornecedores,
                total_comprado,
                total_pedidos,
                produtos_comprados,
                produtos_estoque_baixo,
                produtos_zerados,
                produtos_sem_minimo
            },
            ultimas_compras: ultimasComprasRes.rows,
            top_fornecedores: topFornecRes.rows,
            alertas_estoque: alertasRes.rows
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// 2. GET /api/bi/compras/fornecedores
router.get('/compras/fornecedores', async (req, res, next) => {
    try {
        const cacheKey = buildBiCacheKey('compras-fornecedores', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const page = parseInt(req.query.page || 1, 10);
        const limit = Math.min(parseInt(req.query.limit || 50, 10), 100);
        const offset = (page - 1) * limit;
        const search = req.query.search ? req.query.search.trim() : null;
        const cidade = req.query.cidade ? req.query.cidade.trim() : null;
        const status = req.query.status ? req.query.status.trim() : null;
        const saldo = req.query.saldo || 'com_saldo'; // 'com_saldo' (default), 'todos', 'sem_saldo'

        let whereClause = `WHERE c.tenant_id = $1 AND c.tipo = '2'`;
        const params = [tenantId];
        let idx = 2;

        if (search) {
            whereClause += ` AND (c.nome ILIKE $${idx} OR c.documento ILIKE $${idx} OR c.id_firebird::text ILIKE $${idx} OR c.email ILIKE $${idx})`;
            params.push(`%${search}%`);
            idx++;
        }

        if (cidade && cidade !== 'todas') {
            whereClause += ` AND c.cidade = $${idx}`;
            params.push(cidade);
            idx++;
        }

        if (status === 'ativo') {
            whereClause += ` AND c.ativo = true`;
        } else if (status === 'inativo') {
            whereClause += ` AND c.ativo = false`;
        }

        let saldoFilter = '';
        if (saldo === 'com_saldo') {
            saldoFilter = 'AND COALESCE(compras.total_comprado, 0) > 0';
        } else if (saldo === 'sem_saldo') {
            saldoFilter = 'AND COALESCE(compras.total_comprado, 0) = 0';
        }

        const queryParams = [...params, limit, offset];

        const [countRes, rowsRes, citiesRes] = await Promise.all([
            db.query(`
                WITH compras AS (
                    SELECT v.cliente_id_firebird, SUM(v.valor_total) as total_comprado
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 AND COALESCE(v.processo, 1) != 9
                    GROUP BY v.cliente_id_firebird
                )
                SELECT count(*) as total
                FROM dash_clientes c
                LEFT JOIN compras ON compras.cliente_id_firebird = c.id_firebird
                ${whereClause}
                ${saldoFilter}
            `, params),

            db.query(`
                WITH compras AS (
                    SELECT 
                        v.cliente_id_firebird,
                        SUM(v.valor_total) as total_comprado,
                        COUNT(DISTINCT v.id_firebird) as qtd_compras,
                        MAX(v.data_venda) as ultima_compra,
                        COUNT(DISTINCT vi.produto_id_firebird) as produtos_fornecidos
                    FROM dash_vendas v
                    JOIN dash_clientes cf ON cf.tenant_id = v.tenant_id AND cf.id_firebird = v.cliente_id_firebird AND cf.tipo = '2'
                    LEFT JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
                    WHERE v.tenant_id = $1 AND COALESCE(v.processo, 1) != 9
                    GROUP BY v.cliente_id_firebird
                )
                SELECT 
                    c.id,
                    c.id_firebird,
                    c.nome,
                    c.documento,
                    c.email,
                    c.telefone,
                    c.cidade,
                    c.estado,
                    c.classificacao,
                    c.ativo,
                    c.data_cadastro,
                    COALESCE(compras.total_comprado, 0) as total_comprado,
                    COALESCE(compras.qtd_compras, 0) as qtd_compras,
                    compras.ultima_compra,
                    COALESCE(compras.produtos_fornecidos, 0) as produtos_fornecidos
                FROM dash_clientes c
                LEFT JOIN compras ON compras.cliente_id_firebird = c.id_firebird
                ${whereClause}
                ${saldoFilter}
                ORDER BY c.nome ASC
                LIMIT $${idx} OFFSET $${idx + 1}
            `, queryParams),

            db.query(`
                SELECT DISTINCT cidade 
                FROM dash_clientes 
                WHERE tenant_id = $1 AND tipo = '2' AND cidade IS NOT NULL AND TRIM(cidade) != ''
                ORDER BY cidade ASC
                LIMIT 50
            `, [tenantId])
        ]);

        const total = parseInt(countRes.rows[0]?.total || 0, 10);

        const payload = {
            data: rowsRes.rows,
            total,
            page,
            total_pages: Math.ceil(total / limit),
            cidades: citiesRes.rows.map(r => r.cidade)
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// 3. GET /api/bi/compras/fornecedor/:id (Ficha do Fornecedor 360)
router.get('/compras/fornecedor/:id', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const fornecedorId = parseInt(req.params.id, 10);

        // 1. Dados cadastrais do fornecedor
        const fRes = await db.query(`
            SELECT 
                c.id, c.id_firebird, c.nome, c.documento, c.email, c.telefone,
                c.cidade, c.estado, c.classificacao, c.ativo, c.data_cadastro,
                c.nome AS nome_fantasia, c.nome AS razao_social
            FROM dash_clientes c
            WHERE c.tenant_id = $1 AND c.id_firebird = $2
        `, [tenantId, fornecedorId]);

        if (fRes.rows.length === 0) {
            return res.status(404).json({ error: 'Fornecedor não encontrado' });
        }
        const fornecedor = fRes.rows[0];

        // 2. Resumo de compras
        const resumoRes = await db.query(`
            SELECT 
                COALESCE(SUM(v.valor_total), 0) as total_comprado,
                COUNT(DISTINCT v.id_firebird) as qtd_pedidos,
                COUNT(DISTINCT vi.produto_id_firebird) as qtd_produtos,
                MAX(v.data_venda) as ultima_compra,
                MAX(v.valor_total) as maior_compra,
                COALESCE(AVG(v.valor_total), 0) as media_compra
            FROM dash_vendas v
            LEFT JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
            WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2
              AND COALESCE(v.processo, 1) != 9
        `, [tenantId, fornecedorId]);
        const resumo = resumoRes.rows[0];

        // 3. Histórico de compras
        const pedidosRes = await db.query(`
            SELECT 
                v.id_firebird as compra_id,
                v.numero_pedido,
                v.numero_nota,
                v.data_venda as data_compra,
                v.valor_total,
                v.especie,
                COALESCE(v.status, 'Recebida') as status,
                COUNT(vi.id) as total_itens
            FROM dash_vendas v
            LEFT JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
            WHERE v.tenant_id = $1 AND v.cliente_id_firebird = $2
              AND COALESCE(v.processo, 1) != 9
            GROUP BY v.id_firebird, v.numero_pedido, v.numero_nota, v.data_venda, v.valor_total, v.especie, v.status
            ORDER BY v.data_venda DESC
            LIMIT 50
        `, [tenantId, fornecedorId]);

        // 4. Produtos comprados desse fornecedor
        const produtosRes = await db.query(`
            SELECT 
                p.id_firebird as produto_id,
                p.nome as produto,
                p.codigo as sku,
                p.categoria,
                p.marca,
                MAX(v.data_venda) as data_ultima_compra,
                (
                    SELECT vi2.quantidade 
                    FROM dash_vendas_itens vi2 
                    JOIN dash_vendas v2 ON v2.tenant_id = vi2.tenant_id AND v2.id_firebird = vi2.venda_id_firebird 
                    WHERE vi2.tenant_id = $1 AND v2.cliente_id_firebird = $2 AND vi2.produto_id_firebird = p.id_firebird 
                      AND COALESCE(v2.processo, 1) != 9
                    ORDER BY v2.data_venda DESC 
                    LIMIT 1
                ) as qtd_ultima_compra,
                (
                    SELECT vi2.custo_unitario 
                    FROM dash_vendas_itens vi2 
                    JOIN dash_vendas v2 ON v2.tenant_id = vi2.tenant_id AND v2.id_firebird = vi2.venda_id_firebird 
                    WHERE vi2.tenant_id = $1 AND v2.cliente_id_firebird = $2 AND vi2.produto_id_firebird = p.id_firebird 
                      AND COALESCE(v2.processo, 1) != 9
                    ORDER BY v2.data_venda DESC 
                    LIMIT 1
                ) as custo_atual,
                SUM(vi.quantidade) as total_quantidade_comprada,
                SUM(vi.valor_total) as total_valor_comprado,
                COALESCE(p.estoque, 0) as estoque_atual,
                COALESCE(p.estoque_minimo, 0) as estoque_minimo,
                GREATEST(0, COALESCE(p.estoque_minimo, 0) - COALESCE(p.estoque, 0)) as necessidade,
                CASE
                    WHEN COALESCE(p.estoque_minimo, 0) <= 0 THEN 'sem_cadastro'
                    WHEN COALESCE(p.estoque, 0) <= 0 THEN 'comprar'
                    WHEN COALESCE(p.estoque, 0) <= COALESCE(p.estoque_minimo, 0) THEN 'atencao'
                    ELSE 'normal'
                END as status
            FROM dash_vendas_itens vi
            JOIN dash_vendas v ON v.tenant_id = vi.tenant_id AND v.id_firebird = vi.venda_id_firebird
            JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
            WHERE vi.tenant_id = $1 AND v.cliente_id_firebird = $2
              AND COALESCE(v.processo, 1) != 9
            GROUP BY p.id_firebird, p.nome, p.codigo, p.categoria, p.marca, p.estoque, p.estoque_minimo
            ORDER BY necessidade DESC, total_valor_comprado DESC
            LIMIT 100
        `, [tenantId, fornecedorId]);

        res.json({
            dados_fornecedor: {
                ...fornecedor,
                condicao_pagamento: fornecedor.classificacao?.trim() || 'A Combinar',
                prazo_medio_entrega: '3 a 7 dias úteis',
                observacoes: fornecedor.observacao || 'Fornecedor cadastrado na base comercial.'
            },
            resumo_compras: resumo,
            historico_compras: pedidosRes.rows,
            produtos_comprados: produtosRes.rows
        });
    } catch (err) { next(err); }
});

// 4. GET /api/bi/compras/pedidos
router.get('/compras/pedidos', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const page = parseInt(req.query.page || 1, 10);
        const limit = Math.min(parseInt(req.query.limit || 50, 10), 100);
        const offset = (page - 1) * limit;
        const search = req.query.search ? req.query.search.trim() : null;
        const status = req.query.status ? req.query.status.trim() : null;
        const fornecedor_id = req.query.fornecedor_id ? parseInt(req.query.fornecedor_id, 10) : null;
        const data_inicio = req.query.data_inicio ? req.query.data_inicio.trim() : null;
        const data_fim = req.query.data_fim ? req.query.data_fim.trim() : null;

        let whereClause = `WHERE v.tenant_id = $1 AND c.tipo = '2' AND COALESCE(v.processo, 1) != 9`;
        const params = [tenantId];
        let idx = 2;

        if (search) {
            whereClause += ` AND (v.numero_pedido ILIKE $${idx} OR v.numero_nota::text ILIKE $${idx} OR c.nome ILIKE $${idx} OR c.documento ILIKE $${idx} OR c.cidade ILIKE $${idx})`;
            params.push(`%${search}%`);
            idx++;
        }

        if (fornecedor_id) {
            whereClause += ` AND c.id_firebird = $${idx}`;
            params.push(fornecedor_id);
            idx++;
        }

        if (status && status !== 'todos') {
            whereClause += ` AND v.status ILIKE $${idx}`;
            params.push(`%${status}%`);
            idx++;
        }

        if (data_inicio) {
            whereClause += ` AND v.data_venda >= $${idx}`;
            params.push(data_inicio);
            idx++;
        }

        if (data_fim) {
            whereClause += ` AND v.data_venda <= $${idx}`;
            params.push(data_fim.includes(' ') ? data_fim : `${data_fim} 23:59:59`);
            idx++;
        }

        const countRes = await db.query(`
            SELECT count(DISTINCT v.id_firebird) as total
            FROM dash_vendas v
            JOIN dash_clientes c ON c.tenant_id = v.tenant_id AND c.id_firebird = v.cliente_id_firebird
            ${whereClause}
        `, params);
        const total = parseInt(countRes.rows[0]?.total || 0, 10);

        const rowsRes = await db.query(`
            SELECT 
                v.id_firebird as compra_id,
                v.numero_pedido,
                v.numero_nota,
                v.data_venda as data_compra,
                v.data_vencimento as data_prevista,
                v.valor_total,
                v.especie,
                COALESCE(v.status, 'Recebida') as status,
                c.id_firebird as fornecedor_id,
                c.nome as fornecedor_nome,
                c.documento as fornecedor_documento,
                c.cidade as fornecedor_cidade,
                c.estado as fornecedor_estado,
                COUNT(vi.id) as total_itens,
                COALESCE(SUM(vi.quantidade), 0) as total_quantidade
            FROM dash_vendas v
            JOIN dash_clientes c ON c.tenant_id = v.tenant_id AND c.id_firebird = v.cliente_id_firebird
            LEFT JOIN dash_vendas_itens vi ON vi.tenant_id = v.tenant_id AND vi.venda_id_firebird = v.id_firebird
            ${whereClause}
            GROUP BY v.id_firebird, v.numero_pedido, v.numero_nota, v.data_venda, v.data_vencimento, v.valor_total, v.especie, v.status, c.id_firebird, c.nome, c.documento, c.cidade, c.estado
            ORDER BY v.data_venda DESC
            LIMIT $${idx} OFFSET $${idx + 1}
        `, [...params, limit, offset]);

        res.json({
            data: rowsRes.rows,
            total,
            page,
            total_pages: Math.ceil(total / limit)
        });
    } catch (err) { next(err); }
});

// 5. GET /api/bi/compras/confronto
router.get('/compras/confronto', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const fornecedorId = parseInt(req.query.fornecedor_id, 10);

        if (!fornecedorId) {
            return res.status(400).json({ error: 'Parâmetro fornecedor_id é obrigatório.' });
        }

        // Dados do fornecedor
        const fRes = await db.query(`
            SELECT id_firebird, nome, documento, cidade, estado 
            FROM dash_clientes 
            WHERE tenant_id = $1 AND id_firebird = $2
        `, [tenantId, fornecedorId]);

        if (fRes.rows.length === 0) {
            return res.status(404).json({ error: 'Fornecedor não encontrado.' });
        }
        const fornecedor = fRes.rows[0];

        // Produtos comprados desse fornecedor confrontados com o estoque
        const prodRes = await db.query(`
            SELECT 
                p.id_firebird as produto_id,
                p.nome as produto,
                p.codigo as sku,
                p.categoria,
                p.marca,
                MAX(v.data_venda) as data_ultima_compra,
                (
                    SELECT vi2.quantidade 
                    FROM dash_vendas_itens vi2 
                    JOIN dash_vendas v2 ON v2.tenant_id = vi2.tenant_id AND v2.id_firebird = vi2.venda_id_firebird 
                    WHERE vi2.tenant_id = $1 AND v2.cliente_id_firebird = $2 AND vi2.produto_id_firebird = p.id_firebird 
                      AND COALESCE(v2.processo, 1) != 9
                    ORDER BY v2.data_venda DESC 
                    LIMIT 1
                ) as qtd_ultima_compra,
                (
                    SELECT vi2.custo_unitario 
                    FROM dash_vendas_itens vi2 
                    JOIN dash_vendas v2 ON v2.tenant_id = vi2.tenant_id AND v2.id_firebird = vi2.venda_id_firebird 
                    WHERE vi2.tenant_id = $1 AND v2.cliente_id_firebird = $2 AND vi2.produto_id_firebird = p.id_firebird 
                      AND COALESCE(v2.processo, 1) != 9
                    ORDER BY v2.data_venda DESC 
                    LIMIT 1
                ) as custo_ultima_compra,
                SUM(vi.quantidade) as qtd_total_comprada,
                SUM(vi.valor_total) as valor_total_comprado,
                COALESCE(p.estoque, 0) as estoque_atual,
                COALESCE(p.estoque_minimo, 0) as estoque_minimo,
                0 as compras_pendentes,
                GREATEST(0, COALESCE(p.estoque_minimo, 0) - COALESCE(p.estoque, 0)) as necessidade_estimada,
                GREATEST(0, COALESCE(p.estoque_minimo, 0) - COALESCE(p.estoque, 0)) as sugestao_compra,
                CASE
                    WHEN COALESCE(p.estoque_minimo, 0) <= 0 THEN 'sem_cadastro'
                    WHEN COALESCE(p.estoque, 0) <= 0 THEN 'comprar_agora'
                    WHEN COALESCE(p.estoque, 0) <= COALESCE(p.estoque_minimo, 0) THEN 'atencao'
                    ELSE 'normal'
                END as status
            FROM dash_vendas_itens vi
            JOIN dash_vendas v ON v.tenant_id = vi.tenant_id AND v.id_firebird = vi.venda_id_firebird
            JOIN dash_produtos p ON p.tenant_id = vi.tenant_id AND p.id_firebird = vi.produto_id_firebird
            WHERE vi.tenant_id = $1 AND v.cliente_id_firebird = $2
              AND COALESCE(v.processo, 1) != 9
            GROUP BY p.id_firebird, p.nome, p.codigo, p.categoria, p.marca, p.estoque, p.estoque_minimo
            ORDER BY 
                CASE
                    WHEN COALESCE(p.estoque, 0) <= 0 THEN 1
                    WHEN p.estoque <= p.estoque_minimo AND p.estoque_minimo > 0 THEN 2
                    ELSE 3
                END,
                necessidade_estimada DESC,
                valor_total_comprado DESC
        `, [tenantId, fornecedorId]);

        const produtos = prodRes.rows;
        const total_produtos = produtos.length;
        const produtos_comprar = produtos.filter(p => p.status === 'comprar_agora').length;
        const produtos_atencao = produtos.filter(p => p.status === 'atencao').length;
        const produtos_normais = produtos.filter(p => p.status === 'normal').length;
        const valor_sugerido_total = produtos.reduce((acc, p) => acc + (parseFloat(p.sugestao_compra || 0) * parseFloat(p.custo_ultima_compra || 0)), 0);

        res.json({
            fornecedor,
            produtos,
            resumo: {
                total_produtos,
                produtos_comprar,
                produtos_atencao,
                produtos_normais,
                valor_sugerido_total
            }
        });
    } catch (err) { next(err); }
});

// 6. GET /api/bi/compras/fornecedores-select
router.get('/compras/fornecedores-select', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const listRes = await db.query(`
            SELECT DISTINCT c.id_firebird, c.nome, c.documento, c.cidade, c.estado
            FROM dash_clientes c
            JOIN dash_vendas v ON v.tenant_id = c.tenant_id AND v.cliente_id_firebird = c.id_firebird
            WHERE c.tenant_id = $1 AND c.tipo = '2' AND c.nome NOT ILIKE '%CONSUMIDOR%'
              AND COALESCE(v.processo, 1) != 9
            ORDER BY c.nome ASC
            LIMIT 500
        `, [tenantId]);
        res.json(listRes.rows);
    } catch (err) { next(err); }
});

// 7. POST /api/bi/compras/pedidos (Gravação de novo pedido sugerido)
router.post('/compras/pedidos', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const { fornecedor_id, produtos, status, observacao } = req.body;

        if (!fornecedor_id || !Array.isArray(produtos) || produtos.length === 0) {
            return res.status(400).json({ error: 'Dados incompletos para criação de compra.' });
        }

        const total = produtos.reduce((acc, item) => acc + (Number(item.quantidade) * Number(item.custo_unitario || 0)), 0);
        const numeroPedido = `PC-${Date.now().toString().slice(-6)}`;
        const localFirebirdId = -Math.floor(Date.now() / 1000);

        // Auto migration garantindo colunas adicionais
        await db.query(`
            ALTER TABLE dash_compras ADD COLUMN IF NOT EXISTS itens JSONB DEFAULT '[]'::jsonb;
            ALTER TABLE dash_compras ADD COLUMN IF NOT EXISTS observacao TEXT;
        `);

        const insertRes = await db.query(`
            INSERT INTO dash_compras (
                tenant_id, id_firebird, numero_pedido, fornecedor_id_firebird,
                data_pedido, valor_total, status, itens, observacao
            ) VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8)
            RETURNING *
        `, [
            tenantId,
            localFirebirdId,
            numeroPedido,
            fornecedor_id,
            total,
            status || 'Pedido realizado',
            JSON.stringify(produtos),
            observacao || 'Pedido gerado via Confronto de Compras BI'
        ]);

        res.json({
            success: true,
            message: 'Pedido de compra registrado com sucesso.',
            pedido: insertRes.rows[0]
        });
    } catch (err) { next(err); }
});

// Helper auto-migration para garantir a tabela de movimentações
async function ensureMovimentacoesTable() {
    await db.query(`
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
    `);
}

// 8. GET /api/bi/compras/clientes-select (Clientes e Fornecedores para baixa/entrada)
router.get('/compras/clientes-select', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const search = req.query.search ? req.query.search.trim() : null;
        let query = `
            SELECT id_firebird, nome, documento, tipo, cidade, estado
            FROM dash_clientes
            WHERE tenant_id = $1
        `;
        const params = [tenantId];

        if (search) {
            query += ` AND (nome ILIKE $2 OR documento ILIKE $2)`;
            params.push(`%${search}%`);
        }

        query += ` ORDER BY nome ASC LIMIT 500`;

        const r = await db.query(query, params);
        res.json(r.rows);
    } catch (err) { next(err); }
});

// 9. GET /api/bi/compras/produtos-select (Produtos com estoque atual para seleção rápida)
router.get('/compras/produtos-select', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const search = req.query.search ? req.query.search.trim() : null;
        let query = `
            SELECT id_firebird, codigo, nome, COALESCE(estoque, 0) as estoque, categoria
            FROM dash_produtos
            WHERE tenant_id = $1
        `;
        const params = [tenantId];

        if (search) {
            query += ` AND (nome ILIKE $2 OR codigo ILIKE $2)`;
            params.push(`%${search}%`);
        }

        query += ` ORDER BY nome ASC LIMIT 500`;

        const r = await db.query(query, params);
        res.json(r.rows);
    } catch (err) { next(err); }
});

// 10. POST /api/bi/compras/movimentacao (Dar baixa ou entrada imediata no estoque - suporta 1 ou múltiplos itens)
router.post('/compras/movimentacao', async (req, res, next) => {
    try {
        await ensureMovimentacoesTable();
        const tenantId = req.tenant.id;
        const { tipo, cliente_id, cliente_nome, produto_id, quantidade, descricao, itens } = req.body;

        const movTipo = (tipo || 'SAIDA').toUpperCase().trim();
        if (!['SAIDA', 'ENTRADA'].includes(movTipo)) {
            return res.status(400).json({ error: 'Tipo de movimentação inválido. Use SAIDA ou ENTRADA.' });
        }

        // Normalizar lista de itens: aceita array `itens` ou único `produto_id` + `quantidade`
        let listaItens = [];
        if (Array.isArray(itens) && itens.length > 0) {
            listaItens = itens.map(it => ({
                produto_id: it.produto_id || it.id_firebird,
                quantidade: parseFloat(it.quantidade)
            }));
        } else if (produto_id) {
            listaItens = [{
                produto_id,
                quantidade: parseFloat(quantidade)
            }];
        }

        if (listaItens.length === 0) {
            return res.status(400).json({ error: 'Selecione ao menos um produto para realizar a movimentação.' });
        }

        for (const it of listaItens) {
            if (!it.produto_id) {
                return res.status(400).json({ error: 'Identificador do produto ausente na lista de movimentação.' });
            }
            if (isNaN(it.quantidade) || it.quantidade <= 0) {
                return res.status(400).json({ error: `Informe uma quantidade válida maior que zero para todos os produtos.` });
            }
        }

        // Buscar nome do cliente caso não tenha vindo explícito
        let finalClienteNome = cliente_nome || null;
        if (cliente_id && !finalClienteNome) {
            const cRes = await db.query(`
                SELECT nome FROM dash_clientes WHERE tenant_id = $1 AND id_firebird = $2
            `, [tenantId, cliente_id]);
            if (cRes.rows.length > 0) {
                finalClienteNome = cRes.rows[0].nome;
            }
        }

        const usuarioNome = req.user?.nome || req.user?.email || 'Usuário BI';
        const estoqueUpdateOperator = movTipo === 'ENTRADA' ? '+' : '-';
        const movimentacoesRegistradas = [];

        // Processar cada item
        for (const it of listaItens) {
            const prodRes = await db.query(`
                SELECT id_firebird, nome, codigo, COALESCE(estoque, 0) as estoque
                FROM dash_produtos
                WHERE tenant_id = $1 AND id_firebird = $2
            `, [tenantId, it.produto_id]);

            if (prodRes.rows.length === 0) {
                return res.status(404).json({ error: `Produto ID ${it.produto_id} não encontrado no cadastro.` });
            }

            const produto = prodRes.rows[0];

            // Atualizar estoque do produto em tempo real
            const updateRes = await db.query(`
                UPDATE dash_produtos
                SET estoque = estoque ${estoqueUpdateOperator} $1
                WHERE tenant_id = $2 AND id_firebird = $3
                RETURNING estoque
            `, [it.quantidade, tenantId, it.produto_id]);

            const novoEstoque = updateRes.rows[0]?.estoque;

            // Inserir registro na tabela de movimentações
            const insertRes = await db.query(`
                INSERT INTO dash_movimentacoes_estoque (
                    tenant_id, tipo, cliente_id_firebird, cliente_nome,
                    produto_id_firebird, produto_nome, produto_codigo,
                    quantidade, descricao, usuario_nome, data_movimentacao
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
                RETURNING *
            `, [
                tenantId,
                movTipo,
                cliente_id || null,
                finalClienteNome,
                produto.id_firebird,
                produto.nome,
                produto.codigo,
                it.quantidade,
                descricao ? descricao.trim() : null,
                usuarioNome
            ]);

            movimentacoesRegistradas.push({
                ...insertRes.rows[0],
                novo_estoque: novoEstoque
            });
        }

        const totalQtd = movimentacoesRegistradas.reduce((acc, cur) => acc + parseFloat(cur.quantidade || 0), 0);

        res.json({
            success: true,
            message: movTipo === 'SAIDA'
                ? `Baixa de estoque efetuada com sucesso para ${movimentacoesRegistradas.length} produto(s) (${totalQtd} un)!`
                : `Entrada de estoque efetuada com sucesso para ${movimentacoesRegistradas.length} produto(s) (${totalQtd} un)!`,
            total_itens: movimentacoesRegistradas.length,
            movimentacoes: movimentacoesRegistradas,
            novo_estoque: movimentacoesRegistradas[0]?.novo_estoque
        });
    } catch (err) { next(err); }
});

// 11. GET /api/bi/compras/movimentacoes (Histórico de baixas e saídas)
router.get('/compras/movimentacoes', async (req, res, next) => {
    try {
        await ensureMovimentacoesTable();
        const tenantId = req.tenant.id;
        const page = parseInt(req.query.page || 1, 10);
        const limit = Math.min(parseInt(req.query.limit || 50, 10), 100);
        const offset = (page - 1) * limit;
        const search = req.query.search ? req.query.search.trim() : null;
        const tipo = req.query.tipo ? req.query.tipo.toUpperCase().trim() : null;

        let whereClause = `WHERE tenant_id = $1`;
        const params = [tenantId];
        let idx = 2;

        if (tipo && ['SAIDA', 'ENTRADA'].includes(tipo)) {
            whereClause += ` AND tipo = $${idx}`;
            params.push(tipo);
            idx++;
        }

        if (search) {
            whereClause += ` AND (produto_nome ILIKE $${idx} OR cliente_nome ILIKE $${idx} OR produto_codigo ILIKE $${idx} OR descricao ILIKE $${idx})`;
            params.push(`%${search}%`);
            idx++;
        }

        const countRes = await db.query(`
            SELECT count(*) as total FROM dash_movimentacoes_estoque ${whereClause}
        `, params);
        const total = parseInt(countRes.rows[0]?.total || 0, 10);

        const rowsRes = await db.query(`
            SELECT *
            FROM dash_movimentacoes_estoque
            ${whereClause}
            ORDER BY data_movimentacao DESC
            LIMIT $${idx} OFFSET $${idx + 1}
        `, [...params, limit, offset]);

        // Resumo estatístico
        const resumoRes = await db.query(`
            SELECT 
                COALESCE(SUM(CASE WHEN tipo = 'SAIDA' THEN quantidade ELSE 0 END), 0) as total_saidas,
                COALESCE(SUM(CASE WHEN tipo = 'ENTRADA' THEN quantidade ELSE 0 END), 0) as total_entradas,
                COUNT(*) as total_registros
            FROM dash_movimentacoes_estoque
            WHERE tenant_id = $1
        `, [tenantId]);

        res.json({
            data: rowsRes.rows,
            total,
            page,
            total_pages: Math.ceil(total / limit),
            resumo: resumoRes.rows[0] || { total_saidas: 0, total_entradas: 0, total_registros: 0 }
        });
    } catch (err) { next(err); }
});

module.exports = router;

