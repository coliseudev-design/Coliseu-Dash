'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const { getPeriodRange } = require('../utils/period');
const { getCache, setCache } = require('../config/cache');
const { buildDeptoFilter, buildVendedorFilter, buildCidadeFilter, buildMarcaFilter, getActiveSellerClause } = require('./filiais');
const cfopUtil = require('../utils/cfop');
const { getFiscalStockMap } = require('../utils/fiscalStock');
const { resolvePeriodMetaTotal } = require('../utils/goalsHelper');

// GET /api/estatisticas/overview
router.get('/overview', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const period = req.query.period || 'last30';
        const { start_date, end_date } = req.query;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;

        const nfFlag = cfopUtil.isOnlyNfSalesActive() ? `nf1:${cfopUtil.getActiveCfopsKey()}` : 'nf0';
        const sellersKey = Array.isArray(req.user?.allowedSellers) ? req.user.allowedSellers.join(',') : 'all';
        const cacheKey = `overview:${tenantId}:${period}:${start_date || 'null'}:${end_date || 'null'}:${deptoId || 'todas'}:${vendedorId || 'todas'}:${nfFlag}:${sellersKey}`;
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const store = db.dbContext.getStore();
        const tzOffset = store ? store.tzOffset : -180;
        const anchorDate = new Date(Date.now() + (tzOffset * 60 * 1000));
        const anchorDateFin = new Date(anchorDate);

        const { start, end } = getPeriodRange(period, start_date, end_date, anchorDate);
        const finRange = getPeriodRange(period, start_date, end_date, anchorDateFin);

        // "Hoje" = dia da âncora (último dia com venda registrada)
        const startHoje = new Date(anchorDate);
        startHoje.setUTCHours(0, 0, 0, 0);
        const startHojeStr = require('../utils/period').toSafeSqlString(startHoje);
        const endHoje = new Date(anchorDate);
        endHoje.setUTCHours(23, 59, 59, 999);
        const endHojeStr = require('../utils/period').toSafeSqlString(endHoje);

        // Filtro de departamento — injetado condicionalmente
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const dfFin = buildDeptoFilter(deptoId, 4, 'f');

        // Filtro de vendedor
        const vf = buildVendedorFilter(vendedorId, 4 + df.params.length, 'v', req.user?.allowedSellers);


        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const cfopFilter = cfopUtil.getCfopFilterClause('v');

        const procStatusFilter = cfopUtil.getStatusFilterClause('v');

        // Queries de devoluções parametrizadas por período
        const getDevQuery = (startStr, endStr) => {
            const needsJoin = (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && vendedorId !== 'TODOS') || (req.user?.allowedSellers !== null && req.user?.allowedSellers !== undefined);
            // Sistema Coliseu unificado: sem branches VET
            let sql = `SELECT COALESCE(SUM(d.valor),0) AS total FROM dash_devolucoes d LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3 ${df.clause.replace(/v\./g, 'v2.')}${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}`;
            let params = [tenantId, startStr, endStr, ...df.params];
            let nextIdx = 4 + df.params.length;
            if (needsJoin) {
                const vfDev = buildVendedorFilter(vendedorId, nextIdx, 'v2', req.user?.allowedSellers);
                sql += vfDev.clause;
                params.push(...vfDev.params);
            }
            return { sql, params };
        };

        const devHoje = getDevQuery(startHojeStr, endHojeStr);
        const devMes = getDevQuery(start, end);

        // Calcular período anterior (respeitando mês-calendário completo quando aplicável)
        const { prevStart, prevEnd } = require('../utils/period').getPreviousPeriodRange(start, end);
        const devAnterior = getDevQuery(prevStart, prevEnd);

        // ORDEM BIVETSEED: exatamente 12 resultados
        // 1.vHoje 2.vMes 3.vAnterior 4.pAbertos 5.pProc 6.pCanc
        // 7.fReceber 8.fRecebido 9.fPagar 10.fPago 11.topMarcasVendas 12.topCatsVendas
        const buildPeriodSummarySql = () => `
            WITH vf AS NOT MATERIALIZED (
                SELECT v.id_firebird, v.tenant_id, v.valor_total, v.valor_desconto
                FROM dash_vendas v
                WHERE v.tenant_id = $1
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter} ${df.clause} ${vf.clause}
            )
            SELECT
                COALESCE((SELECT SUM(vf.valor_total - COALESCE(vf.valor_desconto, 0)) FROM vf), 0) AS total,
                COALESCE((SELECT SUM(CASE WHEN vf.valor_total >= 0 THEN (vf.valor_total - COALESCE(vf.valor_desconto, 0)) ELSE 0 END) FROM vf), 0) AS total_saidas_bruto,
                COALESCE((SELECT SUM(CASE WHEN vf.valor_total < 0 THEN ABS(vf.valor_total - COALESCE(vf.valor_desconto, 0)) ELSE 0 END) FROM vf), 0) AS total_devolucoes,
                (SELECT COUNT(*) FROM vf) AS qtd,
                (SELECT COUNT(*) FILTER (WHERE vf.valor_total < 0) FROM vf) AS qtd_devolucoes,
                COALESCE((
                    SELECT SUM(vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END))
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                ), 0) AS qtd_itens
        `;

        const [
            vHoje, dHoje,
            vMes, dMes,
            vAnterior, dAnterior,
            pAbertos, pProc, pCanc,
            fReceber, fRecebido, fPagar, fPago,
            topMarcasVendas, topCatsVendas
        ] = await Promise.all([
            // 1. Vendas do dia âncora
            db.query(buildPeriodSummarySql(), [tenantId, startHojeStr, endHojeStr, ...df.params, ...vf.params]),
            db.query(devHoje.sql, devHoje.params),
            // 2. Vendas do período selecionado
            db.query(buildPeriodSummarySql(), [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(devMes.sql, devMes.params),
            // 3. Período anterior de mesmo tamanho
            db.query(buildPeriodSummarySql(), [tenantId, prevStart, prevEnd, ...df.params, ...vf.params]),
            db.query(devAnterior.sql, devAnterior.params),
            // 4. Status PENDENTE/ABERTO
            db.query(`SELECT COUNT(*) AS qtd FROM dash_vendas v WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 AND UPPER(TRIM(v.status)) IN ('PENDENTE','ABERTO') ${cfopFilter} ${df.clause} ${vf.clause}`, [tenantId, start, end, ...df.params, ...vf.params]),
            // 5. Status faturado válido (usa SALES_FILTER completo)
            db.query(`SELECT COUNT(*) AS qtd FROM dash_vendas v WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 ${cfopFilter} ${procStatusFilter} ${df.clause} ${vf.clause}`, [tenantId, start, end, ...df.params, ...vf.params]),
            // 6. Status CANCELADO
            db.query(`SELECT COUNT(*) AS qtd FROM dash_vendas v WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 AND UPPER(TRIM(v.status)) = 'CANCELADO' ${cfopFilter} ${df.clause} ${vf.clause}`, [tenantId, start, end, ...df.params, ...vf.params]),
            // 7-10. Financeiro
            db.query(`SELECT COALESCE(SUM(f.valor - f.valor_pago),0) AS v FROM dash_financeiro f WHERE f.tenant_id = $1 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) >= $2 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) <= $3 AND TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO'${dfFin.clause}`, [tenantId, finRange.start, finRange.end, ...dfFin.params]),
            db.query(`SELECT COALESCE(SUM((CASE WHEN f.valor_pago = 0 THEN f.valor ELSE f.valor_pago END)),0) AS v FROM dash_financeiro f WHERE f.tenant_id = $1 AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) >= $2 AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) <= $3 AND TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'PAGO'${dfFin.clause}`, [tenantId, finRange.start, finRange.end, ...dfFin.params]),
            db.query(`SELECT COALESCE(SUM(f.valor - f.valor_pago),0) AS v FROM dash_financeiro f WHERE f.tenant_id = $1 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) >= $2 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) <= $3 AND TRIM(f.tipo) = 'PAGAR' AND TRIM(f.status_pagamento) = 'ABERTO'${dfFin.clause}`, [tenantId, finRange.start, finRange.end, ...dfFin.params]),
            db.query(`SELECT COALESCE(SUM((CASE WHEN f.valor_pago = 0 THEN f.valor ELSE f.valor_pago END)),0) AS v FROM dash_financeiro f WHERE f.tenant_id = $1 AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) >= $2 AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) <= $3 AND TRIM(f.tipo) = 'PAGAR' AND TRIM(f.status_pagamento) = 'PAGO'${dfFin.clause}`, [tenantId, finRange.start, finRange.end, ...dfFin.params]),
            // 11. Top marcas - CTE pré-filtra vendas antes do JOIN com itens (1.2M linhas)
            db.query(`
                WITH vf AS NOT MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total, v.valor_desconto
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause}
                )
                SELECT COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'S/ MARCA') AS marca, 
                       SUM(COALESCE((CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)), 0)) AS total
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                  AND COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), '')) IS NOT NULL
                GROUP BY 1 ORDER BY total DESC LIMIT 15
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            // 12. Top categorias - CTE pré-filtra vendas antes do JOIN com itens
            db.query(`
                WITH vf AS NOT MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total, v.valor_desconto
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause}
                )
                SELECT COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), ''), 'S/ GRUPO') AS categoria, 
                       SUM(COALESCE((CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)), 0)) AS total
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                  AND COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), '')) IS NOT NULL
                GROUP BY 1 ORDER BY total DESC LIMIT 15
            `, [tenantId, start, end, ...df.params, ...vf.params])
        ]);

        const totalHoje = parseFloat(vHoje.rows[0].total) - parseFloat(dHoje.rows[0].total);
        const totalMes = parseFloat(vMes.rows[0].total) - parseFloat(dMes.rows[0].total);
        const totalAnt = parseFloat(vAnterior.rows[0].total) - parseFloat(dAnterior.rows[0].total);

        // Ticket médio calculado sobre o líquido por pedido
        const qtdMes = parseInt(vMes.rows[0].qtd);
        const ticketMedio = qtdMes > 0 ? totalMes / qtdMes : 0;

        // Meta real do período (substitui mock totalMes * 1.15)
        let realMetaTotal = 0;
        try {
            const { parseDateString } = require('../utils/period');
            const parsedStart = parseDateString(start, 'T00:00:00Z');
            const parsedEnd = parseDateString(end, 'T23:59:59Z');
            const parsedSellerId = (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && /^\d+$/.test(String(vendedorId).trim()))
                ? parseInt(vendedorId, 10)
                : null;
            realMetaTotal = await resolvePeriodMetaTotal(tenantId, {
                startDate: parsedStart,
                endDate: parsedEnd,
                deptoId,
                vendedorId: parsedSellerId,
                allowedSellers: req.user?.allowedSellers ?? null,
                allowedBrands: req.user?.allowedBrands ?? null,
                metric: 'faturamento',
            });
        } catch {
            realMetaTotal = 0;
        }

        const result = {
            hoje: { 
                total: totalHoje, 
                total_saidas_bruto: parseFloat(vHoje.rows[0].total_saidas_bruto || 0),
                total_devolucoes: parseFloat(vHoje.rows[0].total_devolucoes || 0) + parseFloat(dHoje.rows[0].total || 0),
                qtd_devolucoes: parseInt(vHoje.rows[0].qtd_devolucoes || 0, 10),
                qtd: parseInt(vHoje.rows[0].qtd),
                qtd_itens: parseFloat(vHoje.rows[0].qtd_itens || 0)
            },
            mes: { 
                total: totalMes, 
                total_saidas_bruto: parseFloat(vMes.rows[0].total_saidas_bruto || 0),
                total_devolucoes: parseFloat(vMes.rows[0].total_devolucoes || 0) + parseFloat(dMes.rows[0].total || 0),
                qtd_devolucoes: parseInt(vMes.rows[0].qtd_devolucoes || 0, 10),
                qtd: qtdMes, 
                qtd_itens: parseFloat(vMes.rows[0].qtd_itens || 0),
                ticket_medio: ticketMedio 
            },
            anterior: { 
                total: totalAnt, 
                total_saidas_bruto: parseFloat(vAnterior.rows[0].total_saidas_bruto || 0),
                total_devolucoes: parseFloat(vAnterior.rows[0].total_devolucoes || 0) + parseFloat(dAnterior.rows[0].total || 0),
                qtd_devolucoes: parseInt(vAnterior.rows[0].qtd_devolucoes || 0, 10),
                qtd: parseInt(vAnterior.rows[0].qtd),
                qtd_itens: parseFloat(vAnterior.rows[0].qtd_itens || 0)
            },
            meta_total: Math.round((realMetaTotal || 0) * 100) / 100,
            pedidos_abertos: parseInt(pAbertos.rows[0].qtd),
            pedidos_processados: parseInt(pProc.rows[0].qtd),
            pedidos_cancelados: parseInt(pCanc.rows[0].qtd),
            total_receber: parseFloat(fReceber.rows[0].v),
            total_recebido: parseFloat(fRecebido.rows[0].v),
            total_pagar: parseFloat(fPagar.rows[0].v),
            total_pago: parseFloat(fPago.rows[0].v),
            top_marcas: topMarcasVendas.rows.map(r => ({ marca: r.marca, total: parseFloat(r.total) })),
            top_categorias: topCatsVendas.rows.map(r => ({ categoria: r.categoria, total: parseFloat(r.total) }))
        };

        setCache(cacheKey, result, 120);
        res.json(result);
    } catch (err) {
        next(err);
    }
});

// GET /api/estatisticas/visao-estrategica
router.get('/visao-estrategica', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const period = req.query.period || 'thisMonth';
        const { start_date, end_date } = req.query;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;
        const marca = req.query.marca;
        const cidade = req.query.cidade;
        const compareMode = req.query.compare_mode || 'ano_acumulado'; // 'mes_anterior' | 'mesmo_mes_ano_ant' | 'ano_acumulado'

        const nfFlag = cfopUtil.isOnlyNfSalesActive() ? `nf1:${cfopUtil.getActiveCfopsKey()}` : 'nf0';
        const sellersKey = Array.isArray(req.user?.allowedSellers) ? req.user.allowedSellers.join(',') : 'all';
        const cacheKey = `visao-estrategica:${tenantId}:${period}:${start_date || ''}:${end_date || ''}:${deptoId || 'todas'}:${vendedorId || 'todas'}:${marca || 'todas'}:${cidade || 'todas'}:${compareMode}:${nfFlag}:${sellersKey}`;
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const store = db.dbContext.getStore();
        const tzOffset = store ? store.tzOffset : -180;
        const anchorDate = new Date(Date.now() + (tzOffset * 60 * 1000));

        const { start, end } = getPeriodRange(period, start_date, end_date, anchorDate);
        const endDateObj = new Date(end);
        const startDateObj = new Date(start);

        const currentYear = endDateObj.getUTCFullYear();
        const prevYear = currentYear - 1;

        // Filtro de departamento, vendedor e cidade
        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextIdx = 4 + df.params.length;
        const vf = buildVendedorFilter(vendedorId, nextIdx, 'v', req.user?.allowedSellers);
        nextIdx += vf.params.length;
        const cf = buildCidadeFilter(cidade, nextIdx, 'c');
        nextIdx += cf.params.length;

        const cidadeJoin = cf.clause
            ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id'
            : '';

        // Filtro de marca opcional
        let marcaItemClause = '';
        let marcaParams = [];
        const hasMarcaFilter = Boolean(marca && marca !== 'todas' && marca !== 'all' && marca !== 'TODAS');
        if (hasMarcaFilter) {
            marcaItemClause = ` AND UPPER(TRIM(COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), ''))) = UPPER(TRIM($${nextIdx}))`;
            marcaParams.push(marca);
        }

        const baseExtraParams = [...df.params, ...vf.params, ...cf.params];
        const allExtraParams = [...baseExtraParams, ...marcaParams];
        const salesFilter = cfopUtil.getSalesFilterClause('v');

        // Ranges para os comparativos
        // 1. Mês Anterior (mês-calendário anterior completo ou período equivalente anterior)
        const { prevStart: prevStartStr, prevEnd: prevEndStr } = require('../utils/period').getPreviousPeriodRange(start, end);

        // 2. Mesmo Período Ano Anterior (-1 ano)
        const samePeriodPrevYearStartObj = new Date(startDateObj);
        samePeriodPrevYearStartObj.setUTCFullYear(currentYear - 1);
        const samePeriodPrevYearEndObj = new Date(endDateObj);
        samePeriodPrevYearEndObj.setUTCFullYear(currentYear - 1);
        const samePeriodPrevYearStartStr = require('../utils/period').toSafeSqlString(samePeriodPrevYearStartObj);
        const samePeriodPrevYearEndStr = require('../utils/period').toSafeSqlString(samePeriodPrevYearEndObj);

        // 3. YTD Ano Atual (01/Jan até o corte, UTC explícito)
        const ytdCurrentStartStr = `${currentYear}-01-01 00:00:00+00:00`;
        const ytdCurrentEndStr = require('../utils/period').toSafeSqlString(endDateObj);

        // 4. YTD Ano Anterior (01/Jan até o mesmo corte no ano anterior, UTC explícito)
        const ytdPrevStartStr = `${prevYear}-01-01 00:00:00+00:00`;
        const ytdPrevEndObj = new Date(endDateObj);
        ytdPrevEndObj.setUTCFullYear(prevYear);
        const ytdPrevEndStr = require('../utils/period').toSafeSqlString(ytdPrevEndObj);

        // 5. Ano Anterior Fechado Completo (12 Meses, UTC explícito)
        const prevYearFullStartStr = `${prevYear}-01-01 00:00:00+00:00`;
        const prevYearFullEndStr = `${prevYear}-12-31 23:59:59+00:00`;

        // Helper para devoluções por período (paridade exata com /overview e /bi/goals/summary)
        const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
        let devIdx = 4 + dfDev.params.length;
        const vfDev = buildVendedorFilter(vendedorId, devIdx, 'v2', req.user?.allowedSellers);
        devIdx += vfDev.params.length;
        const cfDev = buildCidadeFilter(cidade, devIdx, 'c2');
        devIdx += cfDev.params.length;
        const mfDev = buildMarcaFilter(marca, devIdx, 'p2', 'p2');
        const devExtraParams = [...dfDev.params, ...vfDev.params, ...cfDev.params, ...mfDev.params];

        const queryDevolucoes = (startStr, endStr) => db.query(`
            SELECT COALESCE(SUM(d.valor), 0) AS total
            FROM dash_devolucoes d
            LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
            ${cfDev.clause ? 'LEFT JOIN dash_clientes c2 ON c2.id_firebird = v2.cliente_id_firebird AND c2.tenant_id = v2.tenant_id' : ''}
            ${mfDev.clause ? 'LEFT JOIN dash_produtos p2 ON p2.id_firebird = d.produto_id_firebird AND p2.tenant_id = d.tenant_id' : ''}
            WHERE d.tenant_id = $1
              AND d.data_devolucao >= $2
              AND d.data_devolucao <= $3
              ${dfDev.clause}
              ${vfDev.clause}
              ${cfDev.clause}
              ${mfDev.clause}
              ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
        `, [tenantId, startStr, endStr, ...devExtraParams]);

        const queryVendas = (startStr, endStr) => {
            if (hasMarcaFilter) {
                return db.query(`
                    WITH vf AS MATERIALIZED (
                        SELECT
                            v.id_firebird,
                            v.tenant_id,
                            v.cliente_id_firebird,
                            v.valor_total,
                            (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq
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
                            vf.cliente_id_firebird,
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
                            END AS valor_rateado
                        FROM dash_vendas_itens vi
                        JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                        LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                        WHERE vi.tenant_id = $1
                    )
                    SELECT 
                        COALESCE(SUM(ip.valor_rateado), 0) AS total,
                        COUNT(DISTINCT ip.id_firebird) AS qtd_pedidos,
                        COUNT(DISTINCT ip.cliente_id_firebird) AS clientes_unicos
                    FROM ip
                    WHERE UPPER(TRIM(COALESCE(NULLIF(TRIM(ip.vi_marca), ''), NULLIF(TRIM(ip.p_marca), ''), ''))) = UPPER(TRIM($${nextIdx}))
                `, [tenantId, startStr, endStr, ...allExtraParams]);
            }
            return db.query(`
                SELECT 
                    COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS total,
                    COUNT(DISTINCT v.id_firebird) AS qtd_pedidos,
                    COUNT(DISTINCT v.cliente_id_firebird) AS clientes_unicos
                FROM dash_vendas v
                ${cidadeJoin}
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
            `, [tenantId, startStr, endStr, ...baseExtraParams]);
        };

        const [
            vAtual, dAtual,
            vPrevPeriod, dPrevPeriod,
            vSameMonthPrevYear, dSameMonthPrevYear,
            vYtdCurrent, dYtdCurrent,
            vYtdPrev, dYtdPrev,
            vPrevYearFull, dPrevYearFull,
            topSellersRes,
            topClientsRes,
            topBrandsRes,
            topCitiesRes,
            totalClientsBaseRes
        ] = await Promise.all([
            queryVendas(start, end), queryDevolucoes(start, end),
            queryVendas(prevStartStr, prevEndStr), queryDevolucoes(prevStartStr, prevEndStr),
            queryVendas(samePeriodPrevYearStartStr, samePeriodPrevYearEndStr), queryDevolucoes(samePeriodPrevYearStartStr, samePeriodPrevYearEndStr),
            queryVendas(ytdCurrentStartStr, ytdCurrentEndStr), queryDevolucoes(ytdCurrentStartStr, ytdCurrentEndStr),
            queryVendas(ytdPrevStartStr, ytdPrevEndStr), queryDevolucoes(ytdPrevStartStr, ytdPrevEndStr),
            queryVendas(prevYearFullStartStr, prevYearFullEndStr), queryDevolucoes(prevYearFullStartStr, prevYearFullEndStr),

            // Top Vendedor
            hasMarcaFilter ? db.query(`
                SELECT COALESCE(NULLIF(TRIM(vd.nome), ''), 'Vendedor ' || COALESCE(v.vendedor_id_firebird::text, '?')) AS nome, 
                       SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) AS total
                FROM dash_vendas v
                ${cidadeJoin}
                JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                LEFT JOIN dash_vendedores vd ON vd.id_firebird = v.vendedor_id_firebird AND vd.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${marcaItemClause} ${getActiveSellerClause('vd')}
                GROUP BY 1
                ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...allExtraParams]) : db.query(`
                SELECT COALESCE(NULLIF(TRIM(vd.nome), ''), 'Vendedor ' || COALESCE(v.vendedor_id_firebird::text, '?')) AS nome, 
                       SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total
                FROM dash_vendas v
                ${cidadeJoin}
                LEFT JOIN dash_vendedores vd ON vd.id_firebird = v.vendedor_id_firebird AND vd.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${getActiveSellerClause('vd')}
                GROUP BY 1
                ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...baseExtraParams]),

            // Top Cliente (removido c.razao_social inexistente no schema dash_clientes)
            hasMarcaFilter ? db.query(`
                SELECT COALESCE(NULLIF(TRIM(c.nome), ''), 'Consumidor Final') AS nome, 
                       SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) AS total
                FROM dash_vendas v
                JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${marcaItemClause}
                GROUP BY 1
                ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...allExtraParams]) : db.query(`
                SELECT COALESCE(NULLIF(TRIM(c.nome), ''), 'Consumidor Final') AS nome, 
                       SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                GROUP BY 1
                ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...baseExtraParams]),

            // Top Marca (rateio proporcional sobre valor líquido do pedido, idêntico ao Ranking de Marcas e Rentabilidade)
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
                        COALESCE(NULLIF(TRIM(vi.marca), ''), NULLIF(TRIM(p.marca), ''), 'SEM MARCA') AS nome,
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
                SELECT ip.nome, SUM(ip.valor_rateado) AS total
                FROM ip
                WHERE ip.nome <> 'SEM MARCA'
                  ${marcaItemClause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.p_marca')}
                GROUP BY 1 ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...allExtraParams]),

            // Top Cidade
            hasMarcaFilter ? db.query(`
                SELECT COALESCE(NULLIF(TRIM(c.cidade), ''), 'NÃO INFORMADA') AS nome, 
                       SUM((CASE WHEN v.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0))) AS total
                FROM dash_vendas v
                JOIN dash_vendas_itens vi ON vi.venda_id_firebird = v.id_firebird AND vi.tenant_id = v.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause} ${marcaItemClause}
                GROUP BY 1 ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...allExtraParams]) : db.query(`
                SELECT COALESCE(NULLIF(TRIM(c.cidade), ''), 'NÃO INFORMADA') AS nome, 
                       SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 
                  ${salesFilter} ${df.clause} ${vf.clause} ${cf.clause}
                GROUP BY 1 ORDER BY total DESC LIMIT 1
            `, [tenantId, start, end, ...baseExtraParams]),

            // Total de clientes ativos na base
            db.query(`SELECT COUNT(*) AS total FROM dash_clientes WHERE tenant_id = $1 AND ativo = true`, [tenantId])
        ]);

        // Faturamento líquido em TODOS os 6 períodos (abatendo dash_devolucoes igualmente ao /overview e /bi/goals/summary)
        const faturamentoAtual = parseFloat(vAtual.rows[0]?.total || 0) - parseFloat(dAtual.rows[0]?.total || 0);
        const qtdPedidos = parseInt(vAtual.rows[0]?.qtd_pedidos || 0, 10);
        const clientesAtivos = parseInt(vAtual.rows[0]?.clientes_unicos || 0, 10);
        const totalClientesBase = parseInt(totalClientsBaseRes.rows[0]?.total || 0, 10);
        const ticketMedio = qtdPedidos > 0 ? faturamentoAtual / qtdPedidos : 0;

        const faturamentoMesAnterior = parseFloat(vPrevPeriod.rows[0]?.total || 0) - parseFloat(dPrevPeriod.rows[0]?.total || 0);
        const faturamentoMesmoMesAnoAnt = parseFloat(vSameMonthPrevYear.rows[0]?.total || 0) - parseFloat(dSameMonthPrevYear.rows[0]?.total || 0);
        const ytdAtual = parseFloat(vYtdCurrent.rows[0]?.total || 0) - parseFloat(dYtdCurrent.rows[0]?.total || 0);
        const ytdAnterior = parseFloat(vYtdPrev.rows[0]?.total || 0) - parseFloat(dYtdPrev.rows[0]?.total || 0);
        const totalAnoAnterior12m = parseFloat(vPrevYearFull.rows[0]?.total || 0) - parseFloat(dPrevYearFull.rows[0]?.total || 0);

        // Crescimentos
        const crescMesAnterior = faturamentoMesAnterior > 0 ? ((faturamentoAtual - faturamentoMesAnterior) / faturamentoMesAnterior) * 100 : 0;
        const crescMesmoMesAnoAnt = faturamentoMesmoMesAnoAnt > 0 ? ((faturamentoAtual - faturamentoMesmoMesAnoAnt) / faturamentoMesmoMesAnoAnt) * 100 : 0;
        const crescYtd = ytdAnterior > 0 ? ((ytdAtual - ytdAnterior) / ytdAnterior) * 100 : 0;

        // Superação ano fechado
        const superacaoValor = ytdAtual - totalAnoAnterior12m;
        const superacaoPct = totalAnoAnterior12m > 0 ? (ytdAtual / totalAnoAnterior12m) * 100 : 0;

        // Highlights com share percentual
        const melhorVendedor = topSellersRes.rows[0] ? {
            nome: topSellersRes.rows[0].nome,
            total: parseFloat(topSellersRes.rows[0].total),
            pct_share: faturamentoAtual > 0 ? (parseFloat(topSellersRes.rows[0].total) / faturamentoAtual) * 100 : 0
        } : { nome: 'N/A', total: 0, pct_share: 0 };

        const melhorCliente = topClientsRes.rows[0] ? {
            nome: topClientsRes.rows[0].nome,
            total: parseFloat(topClientsRes.rows[0].total),
            pct_share: faturamentoAtual > 0 ? (parseFloat(topClientsRes.rows[0].total) / faturamentoAtual) * 100 : 0
        } : { nome: 'N/A', total: 0, pct_share: 0 };

        const marcaMaisVendida = topBrandsRes.rows[0] ? {
            nome: topBrandsRes.rows[0].nome,
            total: parseFloat(topBrandsRes.rows[0].total),
            pct_share: faturamentoAtual > 0 ? (parseFloat(topBrandsRes.rows[0].total) / faturamentoAtual) * 100 : 0
        } : { nome: 'N/A', total: 0, pct_share: 0 };

        const cidadeDestaque = topCitiesRes.rows[0] ? {
            nome: topCitiesRes.rows[0].nome,
            total: parseFloat(topCitiesRes.rows[0].total),
            pct_share: faturamentoAtual > 0 ? (parseFloat(topCitiesRes.rows[0].total) / faturamentoAtual) * 100 : 0
        } : { nome: 'N/A', total: 0, pct_share: 0 };

        // Taxa de recompra estimada
        const taxaRecompra = totalClientesBase > 0 ? (clientesAtivos / totalClientesBase) * 100 : 0;

        const months = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
        const currentMonthName = months[endDateObj.getUTCMonth()];
        const prevMonthName = months[(endDateObj.getUTCMonth() + 11) % 12];

        const payload = {
            success: true,
            years: { current: currentYear, prev: prevYear },
            periodo_atual_label: `${currentMonthName} / ${currentYear}`,
            periodo_anterior_label: `${prevMonthName} / ${currentYear}`,
            periodo_mesmo_mes_ano_ant_label: `${currentMonthName} / ${prevYear}`,
            corte_label_atual: `01/Jan até ${currentMonthName} / ${currentYear}`,
            corte_label_anterior: `01/Jan a corte de ${prevYear}`,
            faturamento_atual: faturamentoAtual,
            faturamento_mes_anterior: faturamentoMesAnterior,
            cresc_mes_anterior: crescMesAnterior,
            faturamento_mesmo_mes_ano_ant: faturamentoMesmoMesAnoAnt,
            cresc_mesmo_mes_ano_ant: crescMesmoMesAnoAnt,
            ytd_atual: ytdAtual,
            ytd_anterior: ytdAnterior,
            cresc_ytd: crescYtd,
            total_ano_anterior_12m: totalAnoAnterior12m,
            superacao_valor: superacaoValor,
            superacao_pct: superacaoPct,
            qtd_pedidos: qtdPedidos,
            ticket_medio: ticketMedio,
            taxa_recompra: taxaRecompra,
            clientes_com_compra: clientesAtivos,
            total_clientes_base: totalClientesBase,
            highlights: {
                melhor_vendedor: melhorVendedor,
                melhor_cliente: melhorCliente,
                marca_mais_vendida: marcaMaisVendida,
                cidade_destaque: cidadeDestaque
            }
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) {
        next(err);
    }
});

// GET /api/estatisticas/kpis
router.get('/kpis', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const period = req.query.period || 'last12m';
        const { start_date, end_date } = req.query;
        const deptoId = req.query.depto_id;
        const vendedorId = req.query.vendedor_id;

        const nfFlag = cfopUtil.isOnlyNfSalesActive() ? `nf1:${cfopUtil.getActiveCfopsKey()}` : 'nf0';
        const sellersKey = Array.isArray(req.user?.allowedSellers) ? req.user.allowedSellers.join(',') : 'all';
        const cacheKey = `kpis:${tenantId}:${period}:${start_date || ''}:${end_date || ''}:${deptoId || 'todas'}:${vendedorId || 'todas'}:${nfFlag}:${sellersKey}`;
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        const store = db.dbContext.getStore();
        const tzOffset = store ? store.tzOffset : -180;
        const anchorKpi = new Date(Date.now() + (tzOffset * 60 * 1000));
        const { start, end } = getPeriodRange(period, start_date, end_date, anchorKpi);

        const df = buildDeptoFilter(deptoId, 4, 'v');
        const dfFin = buildDeptoFilter(deptoId, 4, 'f');
        const dfV = buildDeptoFilter(deptoId, 4, 'v');  // para uso em CTEs com alias 'v'

        const vf = buildVendedorFilter(vendedorId, 4 + df.params.length, 'v', req.user?.allowedSellers);
        const vfV = buildVendedorFilter(vendedorId, 4 + dfV.params.length, 'v', req.user?.allowedSellers);  // para CTEs com alias 'v'

        const salesFilter = cfopUtil.getSalesFilterClause('v');

        const getDevQuery = (startStr, endStr) => {
            const needsJoin = (vendedorId && vendedorId !== 'todas' && vendedorId !== 'all' && vendedorId !== 'TODOS') || (req.user?.allowedSellers !== null && req.user?.allowedSellers !== undefined);
            // Sistema Coliseu unificado: sem branches VET
            let sql = `SELECT COALESCE(SUM(d.valor),0) AS total FROM dash_devolucoes d LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id WHERE d.tenant_id = $1 AND d.data_devolucao >= $2 AND d.data_devolucao <= $3 ${df.clause.replace(/v\./g, 'v2.')}${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}`;
            let params = [tenantId, startStr, endStr, ...df.params];
            let nextIdx = 4 + df.params.length;
            if (needsJoin) {
                const vfDev = buildVendedorFilter(vendedorId, nextIdx, 'v2', req.user?.allowedSellers);
                sql += vfDev.clause;
                params.push(...vfDev.params);
            }
            return { sql, params };
        };

        const devQuery = getDevQuery(start, end);

        const [salesRes, devRes, fRes, topCatsRes, rTotCliRes, topClientesRes, rEstRes, topProdRes] = await Promise.all([
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.cliente_id_firebird, v.valor_total, v.valor_desconto, v.processo, v.chave_nfe
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                      AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${df.clause} ${vf.clause}
                ),
                itens_agg AS (
                    SELECT
                        COALESCE(SUM(vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END)), 0) AS qtd_itens,
                        COALESCE(SUM(
                            CASE WHEN COALESCE(vf.valor_desconto, 0) = 0 AND COALESCE(vf.processo, 1) != 9
                                 THEN (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (COALESCE(vi.desconto_item, 0) / 100.0))
                                 ELSE 0
                            END
                        ), 0) AS desc_itens
                    FROM dash_vendas_itens vi
                    JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                    WHERE vi.tenant_id = $1
                )
                SELECT 
                    COALESCE(SUM(vf.valor_total), 0) AS total_bruto,
                    COALESCE(SUM(CASE WHEN vf.valor_total >= 0 THEN (vf.valor_total - COALESCE(vf.valor_desconto, 0)) ELSE 0 END), 0) AS total_saidas_bruto,
                    COALESCE(SUM(CASE WHEN vf.valor_total < 0 THEN ABS(vf.valor_total - COALESCE(vf.valor_desconto, 0)) ELSE 0 END), 0) AS total_devolucoes_vendas,
                    COUNT(*) FILTER (WHERE vf.valor_total < 0) AS qtd_devolucoes,
                    COUNT(DISTINCT vf.id_firebird) AS qtd_pedidos,
                    COUNT(DISTINCT vf.cliente_id_firebird) AS ativos,
                    COALESCE(SUM(vf.valor_desconto), 0) AS total_descontos,
                    GREATEST(0, COALESCE(SUM(
                        CASE
                            WHEN COALESCE(vf.valor_desconto, 0) > 0 THEN vf.valor_desconto
                            WHEN vf.processo = 9 THEN
                                (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (
                                    COALESCE(
                                        (SELECT cg.valor_produtos FROM dash_cargas cg WHERE cg.tenant_id = vf.tenant_id AND cg.chave_acesso = vf.chave_nfe LIMIT 1),
                                        ABS(vf.valor_total)
                                    ) - ABS(vf.valor_total)
                                )
                            ELSE 0
                        END
                    ), 0) + COALESCE((SELECT desc_itens FROM itens_agg), 0)) AS total_descontos_efetivo,
                    COALESCE((SELECT qtd_itens FROM itens_agg), 0) AS qtd_itens
                FROM vf
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(devQuery.sql, devQuery.params),
            db.query(`
                SELECT 
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'ABERTO' AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) >= $2 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) <= $3 THEN f.valor - (CASE WHEN f.valor_pago = 0 THEN 0 ELSE f.valor_pago END) ELSE 0 END), 0) AS a_receber,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'RECEBER' AND TRIM(f.status_pagamento) = 'PAGO' AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) >= $2 AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) <= $3 THEN (CASE WHEN f.valor_pago = 0 THEN f.valor ELSE f.valor_pago END) ELSE 0 END), 0) AS recebido,
                    COALESCE(SUM(CASE WHEN TRIM(f.tipo) = 'PAGAR' AND TRIM(f.status_pagamento) = 'ABERTO' AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) >= $2 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) <= $3 THEN f.valor - (CASE WHEN f.valor_pago = 0 THEN 0 ELSE f.valor_pago END) ELSE 0 END), 0) AS a_pagar
                FROM dash_financeiro f
                WHERE f.tenant_id = $1 
                  AND (
                      (TRIM(f.status_pagamento) = 'ABERTO' AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) >= $2 AND COALESCE(f.data_vencimento, f.data_emissao, NOW()) <= $3)
                      OR
                      (TRIM(f.status_pagamento) = 'PAGO' AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) >= $2 AND COALESCE(f.data_pagamento, f.data_vencimento, NOW()) <= $3)
                  )${dfFin.clause}
            `, [tenantId, start, end, ...dfFin.params]),
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total, v.valor_desconto
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${dfV.clause} ${vfV.clause}
                )
                SELECT COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), ''), 'S/ GRUPO') as categoria, 
                       SUM(COALESCE((CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END) * (vi.valor_total * (1 - COALESCE(vi.desconto_item, 0) / 100.0)), 0)) AS total
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                  AND COALESCE(NULLIF(TRIM(vi.categoria), ''), NULLIF(TRIM(p.categoria), '')) IS NOT NULL
                GROUP BY 1 ORDER BY total DESC LIMIT 5
            `, [tenantId, start, end, ...dfV.params, ...vfV.params]),
            db.query(`SELECT COUNT(*) AS total FROM dash_clientes WHERE tenant_id = $1 AND ativo = true`, [tenantId]),
            db.query(`
                SELECT COALESCE(c.nome, 'Cliente ' || COALESCE(v.cliente_id_firebird::text, '?')) AS nome, SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total
                FROM dash_vendas v
                LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
                WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3 ${salesFilter} ${df.clause} ${vf.clause}
                GROUP BY COALESCE(c.nome, 'Cliente ' || COALESCE(v.cliente_id_firebird::text, '?'))
                ORDER BY total DESC LIMIT 5
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(`SELECT COALESCE(SUM(estoque), 0) AS qtd, COALESCE(SUM(estoque * preco), 0) AS valor FROM dash_produtos WHERE tenant_id = $1 AND ativo = true`, [tenantId]),
            db.query(`
                WITH vf AS MATERIALIZED (
                    SELECT v.id_firebird, v.tenant_id, v.valor_total
                    FROM dash_vendas v
                    WHERE v.tenant_id = $1 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                      ${salesFilter} ${dfV.clause} ${vfV.clause}
                )
                SELECT COALESCE(vi.produto, p.nome, 'Sem nome') AS nome, SUM(vi.quantidade * (CASE WHEN vf.valor_total < 0 THEN -1 ELSE 1 END)) AS qtd
                FROM dash_vendas_itens vi
                JOIN vf ON vf.id_firebird = vi.venda_id_firebird AND vf.tenant_id = vi.tenant_id
                LEFT JOIN dash_produtos p ON p.id_firebird = vi.produto_id_firebird AND p.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                GROUP BY 1
                ORDER BY qtd DESC LIMIT 1
            `, [tenantId, start, end, ...dfV.params, ...vfV.params])
        ]);

        const salesData = salesRes.rows[0];
        const devData = devRes.rows[0];
        const f = fRes.rows;
        const topCats = topCatsRes.rows;
        const rTotCli = rTotCliRes.rows;
        const topClientes = topClientesRes.rows;
        const rEst = rEstRes.rows;
        const topProd = topProdRes.rows;

        const totalBruto = parseFloat(salesData.total_bruto);
        const totalDev = parseFloat(devData.total);
        const totalDescontosHeader = parseFloat(salesData.total_descontos);
        const totalDescontos = totalDescontosHeader > 0
            ? totalDescontosHeader
            : parseFloat(salesData.total_descontos_efetivo || 0);
        const faturamentoLiquido = totalBruto - totalDev - totalDescontosHeader;
        const qtdPedidos = parseInt(salesData.qtd_pedidos, 10);
        const ticketMedio = qtdPedidos > 0 ? faturamentoLiquido / qtdPedidos : 0;

        const clientesAtivos = parseInt(salesData.ativos || 0, 10);
        const totalClientes = parseInt(rTotCli[0].total, 10);
        const taxa_conversao_pct = totalClientes > 0 ? (clientesAtivos / totalClientes) * 100 : 0;

        let estoqueQtd = parseFloat(rEst[0].qtd);
        let estoqueValor = parseFloat(rEst[0].valor);
        if (cfopUtil.isOnlyNfSalesActive()) {
            const fiscalStockInfo = await getFiscalStockMap(tenantId, deptoId);
            if (fiscalStockInfo && fiscalStockInfo.hasFiscalStock) {
                const { rows: prodPrices } = await db.query(
                    `SELECT id_firebird, preco FROM dash_produtos WHERE tenant_id = $1 AND ativo = true`,
                    [tenantId]
                );
                estoqueQtd = 0;
                estoqueValor = 0;
                for (const pr of prodPrices) {
                    const est = Number(fiscalStockInfo.stockMap.get(String(pr.id_firebird)) ?? 0);
                    if (est > 0) {
                        estoqueQtd += est;
                        estoqueValor += est * parseFloat(pr.preco || 0);
                    }
                }
            }
        }

        const payload = {
            period: { start, end, label: period },
            vendas: {
                faturamento: faturamentoLiquido,
                total_saidas_bruto: parseFloat(salesData.total_saidas_bruto || 0),
                total_devolucoes: parseFloat(salesData.total_devolucoes_vendas || 0) + totalDev,
                qtd_devolucoes: parseInt(salesData.qtd_devolucoes || 0, 10),
                qtd_pedidos: qtdPedidos,
                qtd_itens: parseFloat(salesData.qtd_itens || 0),
                ticket_medio: ticketMedio,
                total_descontos: totalDescontos
            },
            financeiro: {
                a_receber: parseFloat(f[0].a_receber),
                recebido: parseFloat(f[0].recebido),
                a_pagar: parseFloat(f[0].a_pagar)
            },
            kpis: {
                clientes_ativos: clientesAtivos,
                total_clientes: totalClientes,
                ticket_medio: ticketMedio,
                top_clientes: topClientes.map(c => ({ nome: c.nome, total: parseFloat(c.total) })),
                estoque: {
                    qtd: estoqueQtd,
                    valor: estoqueValor
                },
                taxa_conversao_pct,
                produto_mais_vendido: topProd.length > 0 ? topProd[0].nome : '—',
                top_categorias: topCats.map(r => ({ categoria: r.categoria, total: parseFloat(r.total) }))
            }
        };
        setCache(cacheKey, payload, 120);
        res.json(payload);
    } catch (err) { next(err); }
});

// GET /api/estatisticas/debug-db
router.get('/debug-db', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const v = await db.query('SELECT COUNT(*) as c FROM dash_vendas WHERE tenant_id = $1', [tenantId]);
        const f = await db.query('SELECT COUNT(*) as c FROM dash_financeiro WHERE tenant_id = $1', [tenantId]);
        const p = await db.query('SELECT COUNT(*) as c FROM dash_produtos WHERE tenant_id = $1', [tenantId]);
        const c = await db.query('SELECT COUNT(*) as c FROM dash_clientes WHERE tenant_id = $1', [tenantId]);
        res.json({
            vendas: v.rows[0].c,
            financeiro: f.rows[0].c,
            produtos: p.rows[0].c,
            clientes: c.rows[0].c,
            tenant_usado: tenantId
        });
    } catch (err) {
        next(err);
    }
});


// GET /api/estatisticas/debug-vendas-hoje
router.get('/debug-vendas-hoje', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const { rows } = await db.query(`SELECT numero_pedido, valor_total, data_venda FROM dash_vendas WHERE tenant_id = $1 ORDER BY id DESC LIMIT 10`, [tenantId]);
        res.json({ ultimas_vendas: rows });
    } catch (err) { next(err); }
});
module.exports = router;
