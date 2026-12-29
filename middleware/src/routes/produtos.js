'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/postgres');
const cfopUtil = require('../utils/cfop');
const { getFiscalStockMap } = require('../utils/fiscalStock');

// GET /api/produtos/lista?search=&limit=&offset=&categoria=&vendedor_id=
router.get('/lista', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const search = req.query.search || '';
        // Remove hard cap — permite até 50 000 itens para bases grandes
        const limit = Math.min(parseInt(req.query.limit, 10) || 200, 50000);
        const offset = parseInt(req.query.offset, 10) || 0;
        const categoria = req.query.categoria;
        const vendedorId = req.query.vendedor_id ? parseInt(req.query.vendedor_id, 10) : null;
        const deptoId = req.query.depto_id || req.query.centro_custo;
        const deptoNum = parseInt(deptoId, 10);
        const hasDepto = !isNaN(deptoNum) && deptoNum > 0;

        const onlyNfActive = cfopUtil.isOnlyNfSalesActive();
        const fiscalStockInfo = onlyNfActive
            ? await getFiscalStockMap(tenantId, deptoId)
            : { hasFiscalStock: false, stockMap: new Map() };
        const useFiscalStock = Boolean(onlyNfActive && fiscalStockInfo.hasFiscalStock);

        const where = ['p.tenant_id = $1', 'p.ativo = true'];
        const binds = [tenantId];
        let pIndex = 2;

        if (search) {
            where.push(`(
                p.nome ILIKE $${pIndex} 
                OR CAST(p.id_firebird AS TEXT) ILIKE $${pIndex} 
                OR p.codigo ILIKE $${pIndex} 
                OR p.referencia ILIKE $${pIndex} 
                OR p.codigo_fabrica ILIKE $${pIndex}
            )`);
            binds.push(`%${search}%`);
            pIndex++;
        }

        if (categoria) {
            where.push(`p.categoria = $${pIndex}`);
            binds.push(categoria);
            pIndex++;
        }

        // Filtro por vendedor: retorna apenas produtos que esse vendedor vendeu
        if (vendedorId) {
            where.push(`p.id_firebird IN (
                SELECT DISTINCT vi.produto_id_firebird
                FROM dash_vendas_itens vi
                JOIN dash_vendas v ON v.id_firebird = vi.venda_id_firebird AND v.tenant_id = vi.tenant_id
                WHERE vi.tenant_id = $1
                  AND v.vendedor_id_firebird = $${pIndex}
            )`);
            binds.push(vendedorId);
            pIndex++;
        }

        const whereSql = `WHERE ${where.join(' AND ')}`;
        const deptoJoin = hasDepto
            ? `LEFT JOIN dash_produtos_depto pd ON pd.produto_id_firebird = p.id_firebird AND pd.tenant_id = p.tenant_id AND pd.depto_id = ${deptoNum}`
            : ``;
        const estoqueExpr = hasDepto ? `COALESCE(pd.estoque, 0)` : `p.estoque`;

        const totalP = await db.query(`SELECT COUNT(*) AS total FROM dash_produtos p ${whereSql}`, binds);

        const limitIdx = pIndex++;
        const offsetIdx = pIndex++;
        
        const { rows } = await db.query(`
            SELECT 
                p.id_firebird AS id, p.codigo, p.nome, p.categoria, p.marca, p.referencia, p.codigo_fabrica, p.preco, p.custo, 
                ${estoqueExpr} AS estoque, 
                p.estoque_minimo,
                (p.preco * ${estoqueExpr}) AS valor_total_estoque
            FROM dash_produtos p
            ${deptoJoin}
            ${whereSql}
            ORDER BY p.nome
            LIMIT $${limitIdx} OFFSET $${offsetIdx}
        `, [...binds, limit, offset]);

        const formatted = rows.map(r => {
            const preco = parseFloat(r.preco) || 0;
            const custo = parseFloat(r.custo) || 0;
            const estoque = useFiscalStock
                ? Number(fiscalStockInfo.stockMap.get(String(r.id)) ?? 0)
                : parseFloat(r.estoque || 0);
            return {
                ...r,
                preco,
                custo,
                estoque,
                estoque_minimo: parseFloat(r.estoque_minimo),
                valor_total_estoque: preco * (estoque > 0 ? estoque : 0),
                valor_custo_estoque: custo * (estoque > 0 ? estoque : 0),
            };
        });

        res.json({ 
            data: formatted, 
            total: parseInt(totalP.rows[0]?.total || 0, 10), 
            limit, 
            offset 
        });
    } catch (err) {
        next(err);
    }
});

// GET /api/produtos/categorias
router.get('/categorias', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const deptoId = req.query.depto_id || req.query.centro_custo;
        const onlyNfActive = cfopUtil.isOnlyNfSalesActive();
        const fiscalStockInfo = onlyNfActive
            ? await getFiscalStockMap(tenantId, deptoId)
            : { hasFiscalStock: false, stockMap: new Map() };
        const useFiscalStock = Boolean(onlyNfActive && fiscalStockInfo.hasFiscalStock);

        if (useFiscalStock) {
            const { rows } = await db.query(`
                SELECT id_firebird, COALESCE(NULLIF(categoria, ''), 'Sem categoria') AS categoria, preco
                FROM dash_produtos
                WHERE tenant_id = $1 AND ativo = true
            `, [tenantId]);
            const catMap = new Map();
            for (const r of rows) {
                const cat = r.categoria;
                const est = Number(fiscalStockInfo.stockMap.get(String(r.id_firebird)) ?? 0);
                const cur = catMap.get(cat) || { categoria: cat, qtd: 0, valor_estoque: 0 };
                cur.qtd++;
                if (est > 0) cur.valor_estoque += (parseFloat(r.preco) || 0) * est;
                catMap.set(cat, cur);
            }
            const formatted = Array.from(catMap.values()).sort((a, b) => a.categoria.localeCompare(b.categoria));
            return res.json({ data: formatted });
        }

        const deptoNum = parseInt(deptoId, 10);
        const hasDepto = !isNaN(deptoNum) && deptoNum > 0;
        const deptoJoin = hasDepto
            ? `LEFT JOIN dash_produtos_depto pd ON pd.produto_id_firebird = p.id_firebird AND pd.tenant_id = p.tenant_id AND pd.depto_id = ${deptoNum}`
            : ``;
        const estoqueExpr = hasDepto ? `COALESCE(pd.estoque, 0)` : `p.estoque`;

        const { rows } = await db.query(`
            SELECT 
                COALESCE(NULLIF(p.categoria, ''), 'Sem categoria') AS categoria, 
                COUNT(*) AS qtd, 
                COALESCE(SUM(CASE WHEN ${estoqueExpr} > 0 THEN p.preco * ${estoqueExpr} ELSE 0 END), 0) AS valor_estoque
            FROM dash_produtos p
            ${deptoJoin}
            WHERE p.tenant_id = $1 AND p.ativo = true
            GROUP BY COALESCE(NULLIF(p.categoria, ''), 'Sem categoria')
            ORDER BY categoria
        `, [tenantId]);

        const formatted = rows.map(r => ({
            categoria: r.categoria,
            qtd: parseInt(r.qtd, 10),
            valor_estoque: parseFloat(r.valor_estoque || 0)
        }));

        res.json({ data: formatted });
    } catch (err) {
        next(err);
    }
});

// GET /api/produtos/kpis
router.get('/kpis', async (req, res, next) => {
    try {
        const tenantId = req.tenant.id;
        const deptoId = req.query.depto_id || req.query.centro_custo;
        const deptoNum = parseInt(deptoId, 10);
        const hasDepto = !isNaN(deptoNum) && deptoNum > 0;
        const deptoJoin = hasDepto
            ? `LEFT JOIN dash_produtos_depto pd ON pd.produto_id_firebird = p.id_firebird AND pd.tenant_id = p.tenant_id AND pd.depto_id = ${deptoNum}`
            : ``;
        const estoqueExpr = hasDepto ? `COALESCE(pd.estoque, 0)` : `p.estoque`;

        const onlyNfActive = cfopUtil.isOnlyNfSalesActive();
        const fiscalStockInfo = onlyNfActive
            ? await getFiscalStockMap(tenantId, deptoId)
            : { hasFiscalStock: false, stockMap: new Map() };
        const useFiscalStock = Boolean(onlyNfActive && fiscalStockInfo.hasFiscalStock);

        if (useFiscalStock) {
            const { rows } = await db.query(`
                SELECT id_firebird, nome, preco, custo, estoque_minimo
                FROM dash_produtos
                WHERE tenant_id = $1 AND ativo = true
            `, [tenantId]);

            let total_produtos = 0;
            let valor_total_estoque = 0;
            let baixo_estoque = 0;
            let maisCaroVal = -1;
            let maisCaroNome = '—';
            let maisBaratoVal = Number.POSITIVE_INFINITY;
            let maisBaratoNome = '—';

            for (const r of rows) {
                total_produtos++;
                const preco = parseFloat(r.preco) || 0;
                const estMin = parseFloat(r.estoque_minimo) || 0;
                const est = Number(fiscalStockInfo.stockMap.get(String(r.id_firebird)) ?? 0);
                if (est > 0) {
                    valor_total_estoque += preco * est;
                }
                if (est <= estMin) {
                    baixo_estoque++;
                }
                if (preco > maisCaroVal) {
                    maisCaroVal = preco;
                    maisCaroNome = r.nome || '—';
                }
                if (preco > 0 && preco < maisBaratoVal) {
                    maisBaratoVal = preco;
                    maisBaratoNome = r.nome || '—';
                }
            }

            return res.json({
                kpis: {
                    total_produtos,
                    valor_total_estoque: Math.round(valor_total_estoque * 100) / 100,
                    baixo_estoque,
                    produto_mais_caro: maisCaroNome,
                    produto_mais_barato: maisBaratoNome,
                }
            });
        }
        
        const rP = await db.query(`
            SELECT 
                COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN ${estoqueExpr} > 0 THEN p.preco * ${estoqueExpr} ELSE 0 END), 0) AS valor_total_estoque,
                COALESCE(MAX(p.preco), 0) AS mais_caro,
                COALESCE(MIN(p.preco), 0) AS mais_barato,
                SUM(CASE WHEN ${estoqueExpr} <= p.estoque_minimo THEN 1 ELSE 0 END) AS baixo_estoque
            FROM dash_produtos p
            ${deptoJoin}
            WHERE p.tenant_id = $1 AND p.ativo = true
        `, [tenantId]);

        const caroP = await db.query(`
            SELECT p.nome FROM dash_produtos p
            ${deptoJoin}
            WHERE p.tenant_id = $1 AND p.ativo = true 
            ORDER BY p.preco DESC LIMIT 1
        `, [tenantId]);

        const baratoP = await db.query(`
            SELECT p.nome FROM dash_produtos p
            ${deptoJoin}
            WHERE p.tenant_id = $1 AND p.ativo = true AND p.preco > 0 
            ORDER BY p.preco ASC LIMIT 1
        `, [tenantId]);

        res.json({
            kpis: {
                total_produtos: parseInt(rP.rows[0]?.total || 0, 10),
                valor_total_estoque: parseFloat(rP.rows[0]?.valor_total_estoque || 0),
                baixo_estoque: parseInt(rP.rows[0]?.baixo_estoque || 0, 10),
                produto_mais_caro: caroP.rows[0]?.nome || '—',
                produto_mais_barato: baratoP.rows[0]?.nome || '—',
            }
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
