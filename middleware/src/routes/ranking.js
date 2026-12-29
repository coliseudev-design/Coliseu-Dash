'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const { getPeriodRange } = require('../utils/period');
const { getCache, setCache } = require('../config/cache');
const { 
    buildDeptoFilter, 
    buildVendedorFilter,
    buildCidadeFilter,
    buildGrupoFilter,
    buildMarcaFilter,
    getActiveSellerClause
} = require('./filiais');
const cfopUtil = require('../utils/cfop');

function buildRankingCacheKey(endpoint, req) {
    const tenantId = req.tenant?.id || 'anon';
    const nfFlag = cfopUtil.isOnlyNfSalesActive() ? `nf1:${cfopUtil.getActiveCfopsKey()}` : 'nf0';
    const sellersKey = Array.isArray(req.user?.allowedSellers) ? req.user.allowedSellers.join(',') : 'all';
    const q = req.query || {};
    return `ranking:${endpoint}:${tenantId}:${q.period || 'last12m'}:${q.start_date || ''}:${q.end_date || ''}:${q.depto_id || 'todas'}:${q.vendedor_id || 'todas'}:${q.cidade || 'todas'}:${q.marca || 'todas'}:${q.grupo || q.categoria || 'todas'}:${q.limit || 10}:${nfFlag}:${sellersKey}`;
}

/**
 * Calcula range de datas relativo à data âncora no fuso do tenant.
 */
async function getAnchoredRange(tenantId, period, start_date, end_date) {
    const store = db.dbContext.getStore();
    const tzOffset = store ? store.tzOffset : -180;
    const anchor = new Date(Date.now() + (tzOffset * 60 * 1000));

    return getPeriodRange(period, start_date, end_date, anchor);
}

/**
 * Expressão SQL de rateio proporcional do valor líquido da nota sobre os itens,
 * garantindo que SUM(itens) == (v.valor_total - COALESCE(v.valor_desconto, 0)).
 */
const ITEM_NET_PRORATED_EXPR = `
    CASE
        WHEN SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird) > 0 THEN
            vf.valor_liq * (
                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) /
                SUM(vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)) OVER (PARTITION BY vf.id_firebird)
            )
        ELSE
            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
    END
`;

/**
 * Monta joins, cláusulas e parâmetros para abater `dash_devolucoes` de forma 100% consistente
 * com Visão Estratégica (/estatisticas/overview) e Análise de Metas (/bi/goals/summary).
 */
function buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers, forceJoinCli = false, forceJoinProd = false, forceJoinVend = false }) {
    const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
    let idx = 4 + dfDev.params.length;
    const vfDev = buildVendedorFilter(vendedorId, idx, 'v2', allowedSellers);
    idx += vfDev.params.length;
    const cfDev = buildCidadeFilter(cidade, idx, 'c2');
    idx += cfDev.params.length;
    const gfDev = buildGrupoFilter(grupo, idx, 'p2', 'p2');
    idx += gfDev.params.length;
    const mfDev = buildMarcaFilter(marca, idx, 'p2', 'p2');

    let joins = ' LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id';
    if (forceJoinVend) {
        joins += ' LEFT JOIN dash_vendedores vd2 ON vd2.id_firebird = v2.vendedor_id_firebird AND vd2.tenant_id = d.tenant_id';
    }
    if (forceJoinCli || cfDev.clause) {
        joins += ' LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = d.tenant_id';
    }
    if (forceJoinProd || gfDev.clause || mfDev.clause) {
        joins += ' LEFT JOIN dash_produtos p2 ON p2.id_firebird = d.produto_id_firebird AND p2.tenant_id = d.tenant_id';
    }

    const whereClause = `
        WHERE d.tenant_id = $1
          AND d.data_devolucao >= $2
          AND d.data_devolucao <= $3
          ${dfDev.clause} ${vfDev.clause} ${cfDev.clause} ${gfDev.clause} ${mfDev.clause}
          ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
    `;
    const params = [tenantId, start, end, ...dfDev.params, ...vfDev.params, ...cfDev.params, ...gfDev.params, ...mfDev.params];
    return { joins, whereClause, params };
}

// GET /api/ranking/kpis (para a tela de comissoes)
router.get('/kpis', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('kpis', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const deptoId = req.query.depto_id;
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(null, 4 + df.params.length, 'v', req.user?.allowedSellers);
        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const devParts = buildDevParts({ tenantId, start, end, deptoId, allowedSellers: req.user?.allowedSellers });

        const [{ rows }, { rows: grouped }, { rows: devGrouped }] = await Promise.all([
            db.query(`
                SELECT 
                    SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total_produzido,
                    COUNT(DISTINCT v.id_firebird) AS qtd_vendas
                FROM dash_vendas v
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause}
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(`
                SELECT 
                    v.vendedor_id_firebird, SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total
                FROM dash_vendas v
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause}
                GROUP BY v.vendedor_id_firebird
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(`
                SELECT v2.vendedor_id_firebird, COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                GROUP BY v2.vendedor_id_firebird
            `, devParts.params)
        ]);

        const devMap = new Map();
        let totalDev = 0;
        for (const d of devGrouped) {
            const val = parseFloat(d.total_dev || 0);
            totalDev += val;
            if (d.vendedor_id_firebird != null) {
                devMap.set(Number(d.vendedor_id_firebird), val);
            }
        }

        let maior = 0;
        let menor = 0;
        if (grouped.length > 0) {
            const netPerSeller = grouped.map(r => parseFloat(r.total || 0) - (devMap.get(Number(r.vendedor_id_firebird)) || 0));
            maior = Math.max(...netPerSeller) * 0.05;
            menor = Math.min(...netPerSeller) * 0.05;
        }

        const totalLiquido = parseFloat(rows[0]?.total_produzido || 0) - totalDev;

        const payload = {
            kpis: {
                total: totalLiquido * 0.05,
                menor,
                maior,
                qtd: parseInt(rows[0]?.qtd_vendas || 0)
            }
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/vendedores
router.get('/vendedores', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('vendedores', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const grupo = req.query.grupo || req.query.categoria;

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
        const needsItemFilter = Boolean(gf.clause || mf.clause);
        const cidadeJoin = cf.clause ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';
        const params = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params];
        if (needsItemFilter) params.push(...gf.params, ...mf.params);

        const sql = needsItemFilter ? `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.vendedor_id_firebird, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            ),
            ip AS (
                SELECT
                    vf.id_firebird,
                    vf.vendedor_id_firebird,
                    vi.categoria,
                    vi.marca,
                    p.categoria AS p_categoria,
                    p.marca AS p_marca,
                    ${ITEM_NET_PRORATED_EXPR} AS valor_rateado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT 
                ip.vendedor_id_firebird AS id,
                COALESCE(NULLIF(TRIM(vd.nome), ''), 'Vendedor ' || COALESCE(ip.vendedor_id_firebird::text, '?')) AS nome,
                SUM(ip.valor_rateado) AS total,
                COUNT(DISTINCT ip.id_firebird) AS qtd_pedidos
            FROM ip
            LEFT JOIN dash_vendedores vd ON vd.id_firebird = ip.vendedor_id_firebird AND vd.tenant_id = $1
            WHERE 1=1
              ${getActiveSellerClause('vd')}
              ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
              ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
            GROUP BY ip.vendedor_id_firebird, vd.nome
        ` : `
            SELECT 
                v.vendedor_id_firebird AS id,
                COALESCE(NULLIF(TRIM(vd.nome), ''), 'Vendedor ' || COALESCE(v.vendedor_id_firebird::text, '?')) AS nome,
                SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total,
                COUNT(DISTINCT v.id_firebird) AS qtd_pedidos
            FROM dash_vendas v
            LEFT JOIN dash_vendedores vd ON vd.id_firebird = v.vendedor_id_firebird AND vd.tenant_id = v.tenant_id
            ${cidadeJoin}
            WHERE v.tenant_id = $1 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${getActiveSellerClause('vd')}
            GROUP BY v.vendedor_id_firebird, vd.nome
        `;

        const devParts = buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers: req.user?.allowedSellers });

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(sql, params),
            db.query(`
                SELECT v2.vendedor_id_firebird AS id, COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                GROUP BY v2.vendedor_id_firebird
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.id != null) devMap.set(Number(d.id), parseFloat(d.total_dev || 0));
        }

        const merged = rows.map(r => {
            const devVal = r.id != null ? (devMap.get(Number(r.id)) || 0) : 0;
            const totalLiq = parseFloat(r.total || 0) - devVal;
            const qtdPedidos = parseInt(r.qtd_pedidos || 0, 10);
            return {
                id: r.id,
                nome: r.nome,
                total: Math.round(totalLiq * 100) / 100,
                qtd_pedidos: qtdPedidos,
                ticket_medio: qtdPedidos > 0 ? totalLiq / qtdPedidos : 0
            };
        }).sort((a, b) => b.total - a.total).slice(0, limit);

        const payload = { data: merged };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/produtos
router.get('/produtos', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('produtos', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const grupo = req.query.grupo || req.query.categoria;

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
        const cidadeJoin = cf.clause ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';
        const fetchLimit = Math.min(Math.max(limit + 30, 50), 500);
        const params = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params, ...gf.params, ...mf.params, fetchLimit];

        const devParts = buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers: req.user?.allowedSellers, forceJoinProd: true });

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                    FROM dash_vendas v
                    ${cidadeJoin}
                    WHERE v.tenant_id = $1 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                ),
                ip AS (
                    SELECT
                        COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'Produto ' || COALESCE(vi.produto_id_firebird::text, '?')) AS nome,
                        vi.categoria,
                        vi.marca,
                        p.categoria AS p_categoria,
                        p.marca AS p_marca,
                        vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) AS qtd,
                        vi.preco_unitario,
                        ${ITEM_NET_PRORATED_EXPR} AS valor_rateado
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                )
                SELECT 
                    ip.nome,
                    SUM(ip.valor_rateado) AS total,
                    SUM(ip.qtd) AS qtd_vendida,
                    AVG(ip.preco_unitario) AS preco_medio
                FROM ip
                WHERE 1=1
                  ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
                  ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
                GROUP BY 1
                ORDER BY total DESC LIMIT $${nextParamIndex}
            `, params),
            db.query(`
                SELECT
                    UPPER(TRIM(COALESCE(NULLIF(TRIM(p2.nome), ''), 'Produto ' || COALESCE(d.produto_id_firebird::text, '?')))) AS nome_upper,
                    COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                GROUP BY 1
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.nome_upper) devMap.set(d.nome_upper, parseFloat(d.total_dev || 0));
        }

        const merged = rows.map(r => {
            const devVal = devMap.get(String(r.nome || '').trim().toUpperCase()) || 0;
            const totalLiq = parseFloat(r.total || 0) - devVal;
            return {
                nome: r.nome,
                name: r.nome,
                produto: r.nome,
                total: Math.round(totalLiq * 100) / 100,
                qtd_vendida: parseFloat(r.qtd_vendida || 0),
                preco_medio: parseFloat(r.preco_medio || 0)
            };
        }).sort((a, b) => b.total - a.total).slice(0, limit);

        const payload = { data: merged };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/clientes
router.get('/clientes', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('clientes', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const grupo = req.query.grupo || req.query.categoria;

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
        const needsItemFilter = Boolean(gf.clause || mf.clause);
        const fetchLimit = Math.min(Math.max(limit + 30, 50), 500);
        const params = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params];
        if (needsItemFilter) params.push(...gf.params, ...mf.params);
        params.push(fetchLimit);

        const sql = needsItemFilter ? `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.cliente_id_firebird, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            ),
            ip AS (
                SELECT
                    vf.id_firebird,
                    vf.cliente_id_firebird,
                    vi.categoria,
                    vi.marca,
                    p.categoria AS p_categoria,
                    p.marca AS p_marca,
                    ${ITEM_NET_PRORATED_EXPR} AS valor_rateado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT 
                MAX(ip.cliente_id_firebird) AS id,
                COALESCE(NULLIF(TRIM(c.nome), ''), 'Cliente ' || COALESCE(ip.cliente_id_firebird::text, '?')) AS nome,
                SUM(ip.valor_rateado) AS total,
                COUNT(DISTINCT ip.id_firebird) AS qtd_pedidos
            FROM ip
            LEFT JOIN dash_clientes c ON c.id_firebird = ip.cliente_id_firebird AND c.tenant_id = $1
            WHERE 1=1
              ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
              ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
            GROUP BY COALESCE(NULLIF(TRIM(c.nome), ''), 'Cliente ' || COALESCE(ip.cliente_id_firebird::text, '?'))
            ORDER BY total DESC LIMIT $${nextParamIndex}
        ` : `
            SELECT 
                MAX(v.cliente_id_firebird) AS id,
                COALESCE(NULLIF(TRIM(c.nome), ''), 'Cliente ' || COALESCE(v.cliente_id_firebird::text, '?')) AS nome,
                SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total,
                COUNT(DISTINCT v.id_firebird) AS qtd_pedidos
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            GROUP BY COALESCE(NULLIF(TRIM(c.nome), ''), 'Cliente ' || COALESCE(v.cliente_id_firebird::text, '?'))
            ORDER BY total DESC LIMIT $${nextParamIndex}
        `;

        const devParts = buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers: req.user?.allowedSellers, forceJoinCli: true });

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(sql, params),
            db.query(`
                SELECT
                    UPPER(TRIM(COALESCE(NULLIF(TRIM(c2.nome), ''), 'Cliente ' || COALESCE(v2.cliente_id_firebird::text, '?')))) AS nome_upper,
                    COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                GROUP BY 1
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.nome_upper) devMap.set(d.nome_upper, parseFloat(d.total_dev || 0));
        }

        const merged = rows.map(r => {
            const devVal = devMap.get(String(r.nome || '').trim().toUpperCase()) || 0;
            const totalLiq = parseFloat(r.total || 0) - devVal;
            return {
                id: r.id,
                nome: r.nome,
                total: Math.round(totalLiq * 100) / 100,
                qtd_pedidos: parseInt(r.qtd_pedidos || 0, 10)
            };
        }).sort((a, b) => b.total - a.total).slice(0, limit);

        const payload = { data: merged };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/marcas
router.get('/marcas', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('marcas', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const grupo = req.query.grupo || req.query.categoria;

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
        const cidadeJoin = cf.clause ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';
        const fetchLimit = Math.min(Math.max(limit + 30, 50), 500);
        const params = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params, ...gf.params, ...mf.params, fetchLimit];

        const devParts = buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers: req.user?.allowedSellers, forceJoinProd: true });

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                    FROM dash_vendas v
                    ${cidadeJoin}
                    WHERE v.tenant_id = $1 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                ),
                ip AS (
                    SELECT
                        COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'SEM MARCA') AS marca_nome,
                        vi.categoria,
                        vi.marca,
                        p.categoria AS p_categoria,
                        p.marca AS p_marca,
                        (CASE WHEN vf.valor_total < 0 THEN -ABS(vi.quantidade) ELSE ABS(vi.quantidade) END) AS qtd,
                        ${ITEM_NET_PRORATED_EXPR} AS valor_rateado
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                )
                SELECT 
                    ip.marca_nome AS marca,
                    SUM(ip.valor_rateado) AS total,
                    SUM(ip.qtd) AS qtd_itens
                FROM ip
                WHERE 1=1
                  ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
                  ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
                GROUP BY 1
                ORDER BY total DESC LIMIT $${nextParamIndex}
            `, params),
            db.query(`
                SELECT UPPER(TRIM(p2.marca)) AS marca_upper, COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                  AND p2.marca IS NOT NULL AND TRIM(p2.marca) <> ''
                GROUP BY 1
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.marca_upper) devMap.set(d.marca_upper, parseFloat(d.total_dev || 0));
        }

        const merged = rows.map(r => {
            const devVal = devMap.get(String(r.marca || '').trim().toUpperCase()) || 0;
            const totalLiq = parseFloat(r.total || 0) - devVal;
            return {
                nome: r.marca,
                total: Math.round(totalLiq * 100) / 100,
                qtd_itens: Math.round(parseFloat(r.qtd_itens || 0) * 10000) / 10000
            };
        }).sort((a, b) => b.total - a.total).slice(0, limit);

        const payload = { data: merged };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/especies
router.get('/especies', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('especies', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(vendedorId, 4 + df.params.length, 'v', req.user?.allowedSellers);
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const { rows } = await db.query(`
            SELECT 
                COALESCE(NULLIF(TRIM(UPPER(split_part(s.item, ':', 1))), ''), 'Não Informada') AS nome,
                SUM(
                    CASE 
                        WHEN s.item LIKE '%:%' THEN 
                            CAST(split_part(s.item, ':', 2) AS NUMERIC) * (CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END)
                        ELSE 
                            (v.valor_total - COALESCE(v.valor_desconto, 0))
                    END
                ) AS total,
                COUNT(DISTINCT v.id_firebird) AS qtd
            FROM dash_vendas v
            CROSS JOIN LATERAL regexp_split_to_table(COALESCE(v.especie, 'Não Informada'), '\\|') AS s(item)
            WHERE v.tenant_id = $1
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter} ${df.clause} ${vf.clause}
            GROUP BY 1 
            ORDER BY total DESC 
            LIMIT $${4 + df.params.length + vf.params.length}
        `, [tenantId, start, end, ...df.params, ...vf.params, limit]);

        const payload = { data: rows.map(r => ({
            nome: r.nome, 
            total: parseFloat(r.total || 0), 
            qtd: parseInt(r.qtd || 0)
        })) };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/ranking (usado por /comissoes/ranking e pela Vendas.tsx)
router.get('/ranking', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('ranking', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(null, 4 + df.params.length, 'v', req.user?.allowedSellers);
        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const devParts = buildDevParts({ tenantId, start, end, deptoId, allowedSellers: req.user?.allowedSellers });

        // Query principal: ranking de vendedores + devoluções por vendedor
        const [{ rows: rawRows }, { rows: devRows }] = await Promise.all([
            db.query(`
                SELECT 
                    v.vendedor_id_firebird AS id,
                    COALESCE(NULLIF(TRIM(vd.nome), ''), 'Vendedor ' || COALESCE(v.vendedor_id_firebird::text, '?')) AS nome,
                    SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS faturamento,
                    COUNT(DISTINCT v.id_firebird) AS qtd_pedidos,
                    SUM(COALESCE(v.valor_desconto, 0)) AS total_desconto,
                    SUM(CASE WHEN COALESCE(v.valor_desconto, 0) > 0 THEN 1 ELSE 0 END) AS qtd_descontos
                FROM dash_vendas v
                LEFT JOIN dash_vendedores vd ON vd.id_firebird = v.vendedor_id_firebird AND vd.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${getActiveSellerClause('vd')}
                GROUP BY v.vendedor_id_firebird, vd.nome
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(`
                SELECT v2.vendedor_id_firebird AS id, COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                GROUP BY v2.vendedor_id_firebird
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.id != null) devMap.set(Number(d.id), parseFloat(d.total_dev || 0));
        }

        const rows = rawRows.map(r => {
            const devVal = r.id != null ? (devMap.get(Number(r.id)) || 0) : 0;
            const fatLiq = parseFloat(r.faturamento || 0) - devVal;
            const qtdPedidos = parseInt(r.qtd_pedidos || 0, 10);
            return {
                ...r,
                faturamento: Math.round(fatLiq * 100) / 100,
                ticket_medio: qtdPedidos > 0 ? fatLiq / qtdPedidos : 0
            };
        }).sort((a, b) => b.faturamento - a.faturamento).slice(0, limit);

        if (rows.length === 0) {
            return res.json({ data: [] });
        }

        const sellerIds = rows.map(r => r.id).filter(Boolean);

        const [{ rows: maxSales }, { rows: bestProducts }] = await Promise.all([
            // Maior venda por vendedor
            db.query(`
                WITH max_por_vendedor AS (
                    SELECT DISTINCT ON (v.vendedor_id_firebird)
                        v.id_firebird,
                        v.vendedor_id_firebird,
                        v.cliente_id_firebird,
                        (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_total
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      AND v.vendedor_id_firebird = ANY($4) ${salesFilter}
                    ORDER BY v.vendedor_id_firebird, (v.valor_total - COALESCE(v.valor_desconto, 0)) DESC
                )
                SELECT 
                    m.vendedor_id_firebird,
                    m.valor_total,
                    COALESCE(NULLIF(TRIM(c.nome), ''), 'Consumidor Final') AS cliente_nome
                FROM max_por_vendedor m
                LEFT JOIN dash_clientes c ON c.id_firebird = m.cliente_id_firebird AND c.tenant_id = $1
            `, [tenantId, start, end, sellerIds]),
            // Melhor produto por vendedor
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.vendedor_id_firebird, v.valor_total
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      AND v.vendedor_id_firebird = ANY($4)
                      ${salesFilter}
                ),
                ranked AS (
                    SELECT 
                        vf.vendedor_id_firebird,
                        COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'Sem nome') AS produto_nome,
                        SUM(
                            (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * 
                            (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                        ) AS total,
                        ROW_NUMBER() OVER (
                            PARTITION BY vf.vendedor_id_firebird 
                            ORDER BY SUM(
                                (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * 
                                (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))
                            ) DESC
                        ) AS rn
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                      AND COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), '')) IS NOT NULL
                    GROUP BY vf.vendedor_id_firebird, COALESCE(NULLIF(TRIM(vi.produto), ''), NULLIF(TRIM(p.nome), ''), 'Sem nome')
                )
                SELECT vendedor_id_firebird, produto_nome FROM ranked WHERE rn = 1
            `, [tenantId, start, end, sellerIds])
        ]);

        const maxSaleMap = {};
        maxSales.forEach(s => { maxSaleMap[s.vendedor_id_firebird] = s; });

        const bestProductMap = {};
        bestProducts.forEach(p => { bestProductMap[p.vendedor_id_firebird] = p.produto_nome; });

        const result = rows.map(seller => ({
            id: seller.id,
            vendedor: seller.nome,
            total_vendas: seller.faturamento,
            qtd_vendas: parseInt(seller.qtd_pedidos || 0, 10),
            ticket_medio: seller.ticket_medio,
            total_desconto: parseFloat(seller.total_desconto || 0),
            qtd_descontos: parseInt(seller.qtd_descontos || 0, 10),
            maior_venda: maxSaleMap[seller.id] ? parseFloat(maxSaleMap[seller.id].valor_total || 0) : 0,
            cliente_maior_venda: maxSaleMap[seller.id]?.cliente_nome || '-',
            melhor_produto: bestProductMap[seller.id] || '-'
        }));

        const payload = { data: result };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/categorias
router.get('/categorias', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('categorias', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const grupo = req.query.grupo || req.query.categoria;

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
        const cidadeJoin = cf.clause ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id' : '';
        const fetchLimit = Math.min(Math.max(limit + 30, 50), 500);
        const params = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params, ...gf.params, ...mf.params, fetchLimit];

        const devParts = buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers: req.user?.allowedSellers, forceJoinProd: true });

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                    FROM dash_vendas v
                    ${cidadeJoin}
                    WHERE v.tenant_id = $1 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                ),
                ip AS (
                    SELECT
                        COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), ''), 'SEM CATEGORIA') AS cat_nome,
                        vi.categoria,
                        vi.marca,
                        p.categoria AS p_categoria,
                        p.marca AS p_marca,
                        ${ITEM_NET_PRORATED_EXPR} AS valor_rateado
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                )
                SELECT 
                    ip.cat_nome AS categoria,
                    SUM(ip.valor_rateado) AS total
                FROM ip
                WHERE 1=1
                  ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
                  ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
                GROUP BY 1
                ORDER BY total DESC LIMIT $${nextParamIndex}
            `, params),
            db.query(`
                SELECT UPPER(TRIM(p2.categoria)) AS cat_upper, COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                  AND p2.categoria IS NOT NULL AND TRIM(p2.categoria) <> ''
                GROUP BY 1
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.cat_upper) devMap.set(d.cat_upper, parseFloat(d.total_dev || 0));
        }

        const merged = rows.map(r => {
            const devVal = devMap.get(String(r.categoria || '').trim().toUpperCase()) || 0;
            const totalLiq = parseFloat(r.total || 0) - devVal;
            return {
                nome: r.categoria,
                total: Math.round(totalLiq * 100) / 100
            };
        }).sort((a, b) => b.total - a.total).slice(0, limit);

        const payload = { data: merged };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/ranking/cidades
router.get('/cidades', async (req, res, next) => {
    try {
        const cacheKey = buildRankingCacheKey('cidades', req);
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const tenantId = req.tenant.id;
        const { start, end } = await getAnchoredRange(tenantId, req.query.period || 'last12m', req.query.start_date, req.query.end_date);
        const limit = parseInt(req.query.limit) || 10;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const grupo = req.query.grupo || req.query.categoria;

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
        const needsItemFilter = Boolean(gf.clause || mf.clause);
        const fetchLimit = Math.min(Math.max(limit + 30, 50), 500);
        const params = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params];
        if (needsItemFilter) params.push(...gf.params, ...mf.params);
        params.push(fetchLimit);

        const sql = needsItemFilter ? `
            WITH vf AS MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.cliente_id_firebird, v.valor_total, (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            ),
            ip AS (
                SELECT
                    vf.id_firebird,
                    vf.cliente_id_firebird,
                    vi.categoria,
                    vi.marca,
                    p.categoria AS p_categoria,
                    p.marca AS p_marca,
                    ${ITEM_NET_PRORATED_EXPR} AS valor_rateado
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
            )
            SELECT 
                COALESCE(NULLIF(TRIM(c.cidade), ''), 'NÃO INFORMADA') AS nome,
                SUM(ip.valor_rateado) AS total,
                COUNT(DISTINCT ip.id_firebird) AS qtd_pedidos
            FROM ip
            LEFT JOIN dash_clientes c ON c.id_firebird = ip.cliente_id_firebird AND c.tenant_id = $1
            WHERE 1=1
              ${gf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.categoria\b/g, 'ip.p_categoria')}
              ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
            GROUP BY 1
            ORDER BY total DESC LIMIT $${nextParamIndex}
        ` : `
            SELECT 
                COALESCE(NULLIF(TRIM(c.cidade), ''), 'NÃO INFORMADA') AS nome,
                SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total,
                COUNT(DISTINCT v.id_firebird) AS qtd_pedidos
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
              ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            GROUP BY 1
            ORDER BY total DESC LIMIT $${nextParamIndex}
        `;

        const devParts = buildDevParts({ tenantId, start, end, deptoId, vendedorId, cidade, grupo, marca, allowedSellers: req.user?.allowedSellers, forceJoinCli: true });

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(sql, params),
            db.query(`
                SELECT
                    UPPER(TRIM(COALESCE(NULLIF(TRIM(c2.cidade), ''), 'NÃO INFORMADA'))) AS cid_upper,
                    COALESCE(SUM(d.valor), 0) AS total_dev
                FROM dash_devolucoes d
                ${devParts.joins}
                ${devParts.whereClause}
                GROUP BY 1
            `, devParts.params)
        ]);

        const devMap = new Map();
        for (const d of devRows) {
            if (d.cid_upper) devMap.set(d.cid_upper, parseFloat(d.total_dev || 0));
        }

        const merged = rows.map(r => {
            const devVal = devMap.get(String(r.nome || '').trim().toUpperCase()) || 0;
            const totalLiq = parseFloat(r.total || 0) - devVal;
            return {
                nome: r.nome,
                total: Math.round(totalLiq * 100) / 100,
                qtd_pedidos: parseInt(r.qtd_pedidos || 0, 10)
            };
        }).sort((a, b) => b.total - a.total).slice(0, limit);

        const payload = { data: merged };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

module.exports = router;
