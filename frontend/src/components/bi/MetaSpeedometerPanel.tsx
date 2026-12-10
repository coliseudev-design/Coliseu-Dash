import { DollarSign, Target, Trophy, AlertCircle } from 'lucide-react';
import clsx from 'clsx';
import { formatBRL } from '../../utils/format';

interface MetaSpeedometerPanelProps {
  realizado: number;
  metaTotal: number;
  periodoLabel?: string;
  isLoading?: boolean;
}

/**
 * Converte percentual (0..120) para ponto (x, y) no arco semicircular superior
 * centrado em (cx, cy) com raio r (0% = esquerda 180°, 120% = direita 0°).
 */
function pctToArcPoint(pct: number, cx: number, cy: number, r: number) {
  const rad = Math.PI * (1 - pct / 120);
  return {
    x: cx + r * Math.cos(rad),
    y: cy - r * Math.sin(rad),
  };
}

function describeArcSegment(startPct: number, endPct: number, cx: number, cy: number, r: number) {
  const start = pctToArcPoint(startPct, cx, cy, r);
  const end = pctToArcPoint(endPct, cx, cy, r);
  const largeArc = endPct - startPct > 60 ? 1 : 0;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

const ARC_ZONES = [
  { start: 0, end: 28, color: '#ef4444' },
  { start: 30, end: 56, color: '#f97316' },
  { start: 58, end: 84, color: '#eab308' },
  { start: 86, end: 120, color: '#16a34a' },
];

const SCALE_TICKS = [
  { pct: 0, label: '0%' },
  { pct: 50, label: '50%' },
  { pct: 100, label: '100%' },
  { pct: 120, label: '120%+' },
];

export default function MetaSpeedometerPanel({
  realizado,
  metaTotal,
  periodoLabel = 'Consolidado no período',
  isLoading = false,
}: MetaSpeedometerPanelProps) {
  const safeRealizado = Number.isFinite(realizado) ? realizado : 0;
  const safeMeta = Number.isFinite(metaTotal) ? metaTotal : 0;
  const atingimentoPct = safeMeta > 0 ? (safeRealizado / safeMeta) * 100 : 0;
  const clampedPct = Math.min(120, Math.max(0, atingimentoPct));
  const needleAngleDeg = -90 + (clampedPct / 120) * 180;

  const isBeat = safeMeta > 0 && atingimentoPct >= 100;
  const faltaPct = Math.max(0, 100 - atingimentoPct);
  const diffVal = safeRealizado - safeMeta;

  const cx = 140;
  const cy = 128;
  const r = 92;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 items-center gap-6 py-1 animate-in fade-in duration-300">
      {/* ESQUERDA: Faturamento Realizado */}
      <div className="flex items-center gap-3.5 min-w-0">
        <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
          <DollarSign size={24} />
        </div>
        <div className="min-w-0">
          <span className="text-[10px] font-black text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
            Faturamento Realizado
          </span>
          <div className="font-black text-slate-900 dark:text-white font-mono tracking-tight my-0.5 bi-kpi-hero">
            {isLoading ? '...' : formatBRL(safeRealizado)}
          </div>
          <span className="text-[11px] text-slate-400 dark:text-slate-500 font-semibold block truncate">
            {periodoLabel}
          </span>
        </div>
      </div>

      {/* CENTRO: Velocímetro Semicircular SVG (0% -> 120%+) */}
      <div className="flex flex-col items-center justify-center border-y lg:border-y-0 lg:border-x border-slate-100 dark:border-slate-800 py-4 lg:py-0 lg:px-5">
        {/* Badge superior */}
        <div className="mb-1">
          {safeMeta <= 0 ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              <AlertCircle size={12} /> Sem meta cadastrada no período
            </span>
          ) : isBeat ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-black bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
              <Trophy size={12} /> 🏆 META BATIDA!
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
              Falta {faltaPct.toFixed(1).replace('.', ',')}% para a meta
            </span>
          )}
        </div>

        {/* SVG Semicircular Speedometer */}
        <svg
          viewBox="0 0 280 156"
          className="w-full max-w-[265px] h-auto overflow-visible select-none"
          role="img"
          aria-label={`Velocímetro de meta: ${atingimentoPct.toFixed(1)}% da meta`}
        >
          {/* Trilha de fundo sutil */}
          <path
            d={describeArcSegment(0, 120, cx, cy, r)}
            fill="none"
            stroke="currentColor"
            className="text-slate-200/70 dark:text-slate-800"
            strokeWidth={16}
            strokeLinecap="round"
          />

          {/* 4 Zonas de Arco Coloridas */}
          {ARC_ZONES.map((z, idx) => (
            <path
              key={idx}
              d={describeArcSegment(z.start, z.end, cx, cy, r)}
              fill="none"
              stroke={z.color}
              strokeWidth={14}
              strokeLinecap="round"
            />
          ))}

          {/* Marcações 0%, 50%, 100%, 120%+ */}
          {SCALE_TICKS.map((t) => {
            const pt = pctToArcPoint(t.pct, cx, cy, r + 19);
            const anchor =
              t.pct === 0 ? 'end' : t.pct === 120 ? 'start' : 'middle';
            return (
              <text
                key={t.label}
                x={pt.x}
                y={pt.y + 3}
                textAnchor={anchor}
                className="fill-slate-400 dark:fill-slate-500 font-mono font-bold"
                style={{ fontSize: '9.5px' }}
              >
                {t.label}
              </text>
            );
          })}

          {/* Ponteiro Animado com mola cubic-bezier(0.34,1.56,0.64,1) */}
          <g
            style={{
              transformOrigin: `${cx}px ${cy}px`,
              transform: `rotate(${needleAngleDeg}deg)`,
              transition: 'transform 900ms cubic-bezier(0.34, 1.56, 0.64, 1)',
            }}
          >
            <polygon
              points={`${cx - 4},${cy} ${cx + 4},${cy} ${cx},${cy - 76}`}
              className="fill-slate-800 dark:fill-slate-100"
            />
            <circle cx={cx} cy={cy} r={8} className="fill-slate-900 dark:fill-white" />
            <circle cx={cx} cy={cy} r={3.5} className="fill-emerald-500" />
          </g>
        </svg>

        {/* Valor Central Grande */}
        <div className="-mt-2 text-center">
          <div
            className={clsx(
              'text-xl sm:text-2xl font-black font-mono tracking-tight',
              isBeat
                ? 'text-emerald-600 dark:text-emerald-400'
                : atingimentoPct >= 80
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : atingimentoPct >= 50
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-red-600 dark:text-red-400'
            )}
          >
            {isLoading ? '...' : `${atingimentoPct.toFixed(1)}% da meta`}
          </div>
        </div>

        {/* 2 Mini-cards inferiores: Realizado e Restante/Superado */}
        <div className="grid grid-cols-2 gap-2 w-full max-w-[280px] mt-2.5">
          <div className="rounded-xl px-2.5 py-1.5 border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-center">
            <span className="text-[9px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
              Realizado
            </span>
            <span className="text-xs font-black font-mono text-slate-800 dark:text-white truncate block">
              {formatBRL(safeRealizado)}
            </span>
          </div>

          {isBeat ? (
            <div className="rounded-xl px-2.5 py-1.5 border border-emerald-500/35 bg-emerald-500/15 text-center">
              <span className="text-[9px] font-extrabold uppercase tracking-wider text-emerald-700 dark:text-emerald-300 block">
                Superado
              </span>
              <span className="text-xs font-black font-mono text-emerald-700 dark:text-emerald-300 truncate block">
                +{formatBRL(Math.abs(diffVal))}
              </span>
            </div>
          ) : (
            <div className="rounded-xl px-2.5 py-1.5 border border-red-500/30 bg-red-500/10 text-center">
              <span className="text-[9px] font-extrabold uppercase tracking-wider text-red-600 dark:text-red-400 block">
                Restante
              </span>
              <span className="text-xs font-black font-mono text-red-600 dark:text-red-400 truncate block">
                {formatBRL(Math.max(0, safeMeta - safeRealizado))}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* DIREITA: Valor da Meta */}
      <div className="flex items-center gap-3.5 lg:justify-end text-left lg:text-right min-w-0">
        <div className="order-2 lg:order-1 min-w-0">
          <span className="text-[10px] font-black text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
            Valor da Meta
          </span>
          <div className="font-black text-blue-600 dark:text-blue-400 font-mono tracking-tight my-0.5 bi-kpi-hero">
            {isLoading ? '...' : formatBRL(safeMeta)}
          </div>
          <span className="text-[11px] text-slate-400 dark:text-slate-500 font-semibold block truncate">
            Meta de vendas para o período
          </span>
        </div>
        <div className="w-12 h-12 rounded-2xl bg-blue-500/10 border border-blue-500/25 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 order-1 lg:order-2">
          <Target size={24} />
        </div>
      </div>
    </div>
  );
}
