-- Normalizes customer return rows (return CFOPs) ingested with processo = 1 and positive valor_total
UPDATE dash_vendas
SET
    valor_total = -ABS(valor_total),
    valor_custo = CASE WHEN valor_custo IS NOT NULL THEN -ABS(valor_custo) ELSE valor_custo END,
    processo = 2
WHERE COALESCE(processo, 1) = 1
  AND cfop IN (1201, 1202, 12026, 1411, 2201, 2202, 2411)
  AND valor_total > 0;
