'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const { getPeriodRange } = require('../utils/period');
const cfopUtil = require('../utils/cfop');
const { buildVendedorFilter, buildDeptoFilter, buildCidadeFilter, buildMarcaFilter } = require('./filiais');

// GET /api/vendas/faturadas?period=today
router.get('/faturadas', async (req, res, next) => {
    try {
        const period = req.query.period || '7d';
        const tenantId = req.tenant.id;
        const vendedorId = req.query.vendedor_id;
        const deptoId = req.query.depto_id;
        const cidade = req.query.cidade;
        const marca = req.query.marca;
        const { start_date, end_date } = req.query;

        const store = db.dbContext.getStore();
        const tzOffset = store ? store.tzOffset : -180;
        const anchorDate = new Date(Date.now() + (tzOffset * 60 * 1000));
        const { start, end } = getPeriodRange(period, start_date, end_date, anchorDate);

        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const df = buildDeptoFilter(deptoId, 4, 'v');
        let nextIdx = 4 + df.params.length;
        const vf = buildVendedorFilter(vendedorId, nextIdx, 'v', req.user?.allowedSellers);
        nextIdx += vf.params.length;
        const cf = buildCidadeFilter(cidade, nextIdx, 'c');
        nextIdx += cf.params.length;
        const mf = buildMarcaFilter(marca, nextIdx, 'vi', 'p');
        nextIdx += mf.params.length;

        const hasMarcaFilter = Boolean(mf.clause);
        const cidadeJoin = cf.clause
            ? 'LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id'
            : '';

        const salesParams = [tenantId, start, end, ...df.params, ...vf.params, ...cf.params, ...mf.params];

        // Query de vendas líquidas (com rateio proporcional de desconto do cabeçalho quando filtrado por marca)
        const salesSql = hasMarcaFilter ? `
            WITH vf AS MATERIALIZED (
                SELECT
                    v.id_firebird,
                    v.tenant_id,
                    v.valor_total,
                    (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_liq,
                    TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'YYYY-MM-DD') AS data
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
            itens_prorated AS (
                SELECT
                    vf.id_firebird,
                    vf.data,
                    vi.marca,
                    p.marca AS prod_marca,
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
                ip.data,
                COALESCE(SUM(ip.valor_rateado), 0) AS total,
                COUNT(DISTINCT ip.id_firebird) AS quantidade
            FROM itens_prorated ip
            WHERE 1=1 ${mf.clause.replace(/\bvi\./g, 'ip.').replace(/\bp\.marca\b/g, 'ip.prod_marca')}
            GROUP BY ip.data
            ORDER BY ip.data
        ` : `
            SELECT 
                TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'YYYY-MM-DD') AS data,
                SUM(v.valor_total - COALESCE(v.valor_desconto, 0)) AS total,
                COUNT(*) AS quantidade
            FROM dash_vendas v
            ${cidadeJoin}
            WHERE v.tenant_id = $1 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2 
              AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
              ${salesFilter}
              ${df.clause}
              ${vf.clause}
              ${cf.clause}
            GROUP BY TO_CHAR(COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda), 'YYYY-MM-DD')
            ORDER BY data
        `;

        // Query de devoluções diárias para paridade 100% com Visão Estratégica (/estatisticas/overview)
        const dfDev = buildDeptoFilter(deptoId, 4, 'v2');
        let devIdx = 4 + dfDev.params.length;
        const vfDev = buildVendedorFilter(vendedorId, devIdx, 'v2', req.user?.allowedSellers);
        devIdx += vfDev.params.length;
        const cfDev = buildCidadeFilter(cidade, devIdx, 'c2');
        devIdx += cfDev.params.length;
        const mfDev = buildMarcaFilter(marca, devIdx, 'p2', 'p2');
        const devParams = [tenantId, start, end, ...dfDev.params, ...vfDev.params, ...cfDev.params, ...mfDev.params];

        const devSql = `
            SELECT
                TO_CHAR(d.data_devolucao, 'YYYY-MM-DD') AS data,
                COALESCE(SUM(d.valor), 0) AS total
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
            GROUP BY TO_CHAR(d.data_devolucao, 'YYYY-MM-DD')
        `;

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(salesSql, salesParams),
            db.query(devSql, devParams)
        ]);

        const dayMap = new Map();
        for (const r of rows) {
            dayMap.set(r.data, {
                data: r.data,
                total: parseFloat(r.total || 0),
                quantidade: parseInt(r.quantidade, 10) || 0
            });
        }
        for (const d of devRows) {
            const devVal = parseFloat(d.total || 0);
            if (!devVal) continue;
            const entry = dayMap.get(d.data) || { data: d.data, total: 0, quantidade: 0 };
            entry.total = entry.total - devVal;
            dayMap.set(d.data, entry);
        }

        const formatted = Array.from(dayMap.values())
            .sort((a, b) => a.data.localeCompare(b.data))
            .map(r => ({
                data: r.data,
                total: Math.round(r.total * 100) / 100,
                quantidade: r.quantidade
            }));

        res.json({ period: { start, end, label: period }, data: formatted });
    } catch (err) {
        next(err);
    }
});

// GET /api/vendas/por-horario
router.get('/por-horario', async (req, res, next) => {
    try {
        const date = req.query.date;
        const tenantId = req.tenant.id;
        let sql;
        let params;

        if (date) {
            sql = `
                SELECT 
                    EXTRACT(HOUR FROM COALESCE(data_hora_proc, data_vencimento, data_venda)) AS hora,
                    COUNT(*) AS quantidade,
                    SUM(valor_total - COALESCE(valor_desconto, 0)) AS total
                FROM dash_vendas
                WHERE tenant_id = $1
                  AND TO_CHAR(COALESCE(data_hora_proc, data_vencimento, data_venda), 'YYYY-MM-DD') = $2
                  ${cfopUtil.getSalesFilterClause('')}
                GROUP BY EXTRACT(HOUR FROM COALESCE(data_hora_proc, data_vencimento, data_venda))
                ORDER BY hora
            `;
            params = [tenantId, date];
        } else {
            // Últimos 30 dias
            sql = `
                SELECT 
                    EXTRACT(HOUR FROM COALESCE(data_hora_proc, data_vencimento, data_venda)) AS hora,
                    COUNT(*) AS quantidade,
                    SUM(valor_total - COALESCE(valor_desconto, 0)) AS total
                FROM dash_vendas
                WHERE tenant_id = $1
                  AND COALESCE(data_hora_proc, data_vencimento, data_venda) >= NOW() - INTERVAL '30 days'
                  ${cfopUtil.getSalesFilterClause('')}
                GROUP BY EXTRACT(HOUR FROM COALESCE(data_hora_proc, data_vencimento, data_venda))
                ORDER BY hora
            `;
            params = [tenantId];
        }

        const { rows } = await db.query(sql, params);

        const map = new Map();
        for (let h = 0; h < 24; h++) map.set(h, { hora: h, quantidade: 0, total: 0 });

        for (const r of rows) {
            const h = parseInt(r.hora, 10);
            map.set(h, { hora: h, quantidade: parseInt(r.quantidade, 10), total: parseFloat(r.total) || 0 });
        }

        res.json({ data: Array.from(map.values()) });
    } catch (err) {
        next(err);
    }
});

// GET /api/vendas/pedidos-abertos
router.get('/pedidos-abertos', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const { rows } = await db.query(`
            SELECT 
                TRIM(status) as status, 
                COUNT(*) AS quantidade, 
                SUM(valor_total - COALESCE(valor_desconto, 0)) AS total
            FROM dash_vendas
            WHERE tenant_id = $1 
              AND TRIM(status) NOT IN ('FATURADO', 'FINALIZADO', 'CANCELADO', 'PROCESSADO')
            GROUP BY TRIM(status)
            ORDER BY quantidade DESC
        `, [tenantId]);

        const formatted = rows.map(r => ({
            status: r.status,
            quantidade: parseInt(r.quantidade, 10),
            total: parseFloat(r.total || 0)
        }));

        res.json({ data: formatted });
    } catch (err) {
        next(err);
    }
});

// GET /api/vendas/kpis
router.get('/kpis', async (req, res, next) => {
    try {
        const period = req.query.period || 'hoje';
        const tenantId = req.tenant.id;
        const vendedorId = req.query.vendedor_id;
        const deptoId = req.query.depto_id;
        const { start_date, end_date } = req.query;

        const store = db.dbContext.getStore();
        const tzOffset = store ? store.tzOffset : -180;
        const anchorDate = new Date(Date.now() + (tzOffset * 60 * 1000));
        const { start, end } = getPeriodRange(period, start_date, end_date, anchorDate);

        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const df = buildDeptoFilter(deptoId, 4, 'v');
        const vf = buildVendedorFilter(vendedorId, 4 + df.params.length, 'v', req.user?.allowedSellers);

        const devSql = `
            SELECT COALESCE(SUM(d.valor), 0) AS total
            FROM dash_devolucoes d
            LEFT JOIN dash_vendas v2 ON v2.id_firebird = d.venda_id_firebird AND v2.tenant_id = d.tenant_id
            WHERE d.tenant_id = $1
              AND d.data_devolucao >= $2
              AND d.data_devolucao <= $3
              ${df.clause.replace(/v\./g, 'v2.')}
              ${vf.clause.replace(/v\./g, 'v2.')}
              ${cfopUtil.getDevolucaoNfFilterClause('v2', 'd')}
        `;

        const [{ rows }, { rows: devRows }] = await Promise.all([
            db.query(`
                SELECT 
                    COALESCE(SUM(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS total_faturado,
                    COUNT(*) AS qtd_pedidos,
                    COALESCE(MAX(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS maior_venda,
                    COALESCE(MIN(v.valor_total - COALESCE(v.valor_desconto, 0)), 0) AS menor_venda
                FROM dash_vendas v
                WHERE v.tenant_id = $1
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) >= $2
                  AND COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) <= $3
                  ${salesFilter}
                  ${df.clause}
                  ${vf.clause}
            `, [tenantId, start, end, ...df.params, ...vf.params]),
            db.query(devSql, [tenantId, start, end, ...df.params, ...vf.params])
        ]);

        const totalFaturado = parseFloat(rows[0].total_faturado) - parseFloat(devRows[0]?.total || 0);
        const qtdPedidos = parseInt(rows[0].qtd_pedidos, 10);
        const kpis = {
            total_faturado: totalFaturado,
            qtd_pedidos: qtdPedidos,
            ticket_medio: qtdPedidos > 0 ? totalFaturado / qtdPedidos : 0,
            maior_venda: parseFloat(rows[0].maior_venda),
            menor_venda: parseFloat(rows[0].menor_venda)
        };

        res.json({ period: { start, end, label: period }, kpis });
    } catch (err) {
        next(err);
    }
});

// GET /api/vendas/recentes
router.get('/recentes', async (req, res, next) => {
    try {
        const limit = parseInt(req.query.limit, 10) || 20;
        const tenantId = req.tenant.id;
        const vendedorId = req.query.vendedor_id;
        const deptoId = req.query.depto_id;

        const df = buildDeptoFilter(deptoId, 3, 'v');
        const vf = buildVendedorFilter(vendedorId, 3 + df.params.length, 'v', req.user?.allowedSellers);

        // join com tabelas sincronizadas usa id_firebird pq é ele quem vem nos FKs da tabela de vendas
        const salesFilter = cfopUtil.getSalesFilterClause('v');
        const { rows } = await db.query(`
            SELECT 
                v.id_firebird AS id, 
                v.numero_pedido, 
                COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) AS data_venda, 
                (v.valor_total - COALESCE(v.valor_desconto, 0)) AS valor_total, 
                v.status,
                c.nome AS cliente, 
                vd.nome AS vendedor
            FROM dash_vendas v
            LEFT JOIN dash_clientes c ON c.id_firebird = v.cliente_id_firebird AND c.tenant_id = v.tenant_id
            LEFT JOIN dash_vendedores vd ON vd.id_firebird = v.vendedor_id_firebird AND vd.tenant_id = v.tenant_id
            WHERE v.tenant_id = $1 ${salesFilter} ${df.clause} ${vf.clause}
            ORDER BY COALESCE(v.data_hora_proc, v.data_vencimento, v.data_venda) DESC
            LIMIT $2
        `, [tenantId, limit, ...df.params, ...vf.params]);

        res.json({ data: rows });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
