import { useMemo, useState, useEffect } from 'react'
import { useBranchPeriodQuery } from '../hooks/useApi'
import {
  TrendingUp, TrendingDown, DollarSign, ShoppingBag,
  Calculator, Wallet, Trophy, Medal, ChevronRight, BarChart2,
  AlertTriangle, Crown, Target, Users, Tag, Box, ArrowUpRight,
  ChevronDown, Sliders, X, LayoutDashboard, MapPin
} from 'lucide-react'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Cell, LineChart, Line, PieChart, Pie
} from 'recharts'
import { formatBRL, formatBRLCompact, formatNum, formatGrowthPct } from '../utils/format'
import { usePeriodStore, PERIOD_OPTIONS, type PeriodKey } from '../store/periodStore'
import PeriodFilter from '../components/PeriodFilter'
import FaturamentoPeriodoCard from '../components/bi/FaturamentoPeriodoCard'
import MetaSpeedometerPanel from '../components/bi/MetaSpeedometerPanel'
import clsx from 'clsx'

// ─── Sparkline Component ──────────────────────────────────────────────────────
function Sparkline({ data }: { data: number[] }) {
  if (!data || data.length === 0) return null
  const max = Math.max(...data)
  const min = Math.min(...data)
  const range = max - min || 1
  const width = 120
  const height = 30
  const points = data.map((val, index) => {
    const x = (index / (data.length - 1)) * width
    const y = height - ((val - min) / range) * (height - 4) - 2
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const pathD = `M ${points.join(' L ')}`
  return (
    <svg className="overflow-visible shrink-0 opacity-60" width={width} height={height}>
      <path
        d={pathD}
        fill="none"
        stroke="#00a896"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

const MEDAL_COLORS = ['#F59E0B', '#94A3B8', '#CD7C2F']
const MEDAL_LABELS = ['🥇', '🥈', '🥉']
const BAR_COLORS = [
  '#0066CC', '#10B981', '#F59E0B', '#EF4444',
  '#06B6D4', '#0891B2', '#EC4899', '#F97316',
  '#14B8A6', '#0284C7',
]

// ─── Tooltip ─────────────────────────────────────────────────────────────────
const CustomTooltip = ({ active, payload, label }: any) => {
  if (!active || !payload?.length) return null
  return (
    <div className="bg-bg-primary border border-border shadow-card-hover rounded-xl p-3 text-xs z-50">
      <p className="font-semibold text-text-secondary mb-1">{label}</p>
      {payload.map((e: any, i: number) => (
        <p key={i} className="font-bold text-text-primary">{formatBRL(e.value)}</p>
      ))}
    </div>
  )
}

// ─── Format helper for date range ───────────────────────────────────────────
const formatDateBRL = (dateStr: string) => {
  if (!dateStr) return ''
  const parts = dateStr.slice(0, 10).split('-')
  if (parts.length < 3) return dateStr
  return `${parts[2]}/${parts[1]}/${parts[0]}`
}

// Gauge Chart Component using PieChart for HomeV1
const GaugeChart = ({ realizado, meta }: { realizado: number, meta: number }) => {
  const atingimento = meta > 0 ? (realizado / meta) * 100 : 0
  const value = Math.min(atingimento, 100)
  const data = [
    { name: 'Atingido', value: value, color: '#00a896' },
    { name: 'Restante', value: 100 - value, color: '#f1f5f9' }
  ]
  
  return (
    <div className="w-full flex flex-col items-center">
      <div className="relative h-32 w-full mt-2">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={data}
              cx="50%"
              cy="100%"
              startAngle={180}
              endAngle={0}
              innerRadius={60}
              outerRadius={80}
              paddingAngle={0}
              dataKey="value"
              stroke="none"
              cornerRadius={4}
            >
              {data.map((entry, index) => (
                <Cell key={`cell-${index}`} fill={entry.color} />
              ))}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
        <div className="absolute inset-0 flex flex-col items-center justify-end pb-1">
          <span className="text-2xl font-black text-slate-800 dark:text-white tracking-tight">{atingimento.toFixed(1)}%</span>
        </div>
      </div>
      <div className="text-center mt-3">
        <div className="text-[10px] text-slate-400 uppercase font-bold tracking-widest">Realizado vs Meta</div>
        <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 mt-0.5">
          {formatBRLCompact(realizado)} / <span className="text-slate-400">{formatBRLCompact(meta)}</span>
        </div>
      </div>
    </div>
  )
}

export default function HomeV1() {
  const period = usePeriodStore((s) => s.period)
  const setPeriod = usePeriodStore((s) => s.setPeriod)
  const setCustomRange = usePeriodStore((s) => s.setCustomRange)
  const globalStartDate = usePeriodStore((s) => s.startDate)
  const globalEndDate = usePeriodStore((s) => s.endDate)

  // ─── Selector States ────────────────────────────────────────────────────────
  const [selectedVendedor, setSelectedVendedor] = useState('todas')
  const [selectedMarca, setSelectedMarca] = useState('todas')
  const [selectedCidade, setSelectedCidade] = useState('todas')
  const [showMetasMode, setShowMetasMode] = useState(false)

  // ─── Mobile Layout States ──────────────────────────────────────────────────
  const [isMobile, setIsMobile] = useState(false)
  const [activeTab, setActiveTab] = useState<'estatisticas' | 'receitas' | 'vendedores' | 'cidades'>('estatisticas')
  const [showFiltersSheet, setShowFiltersSheet] = useState(false)

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768)
    handleResize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // ─── Query Filters ──────────────────────────────────────────────────────────
  const queryParams = useMemo(() => {
    const p: Record<string, any> = {}
    if (selectedVendedor !== 'todas') {
      p.vendedor_id = selectedVendedor
    }
    if (selectedMarca !== 'todas') {
      p.marca = selectedMarca
    }
    if (selectedCidade !== 'todas') {
      p.cidade = selectedCidade
    }
    return p
  }, [selectedVendedor, selectedMarca, selectedCidade])

  // ─── API Queries ────────────────────────────────────────────────────────────
  const ov = useBranchPeriodQuery<any>('/estatisticas/overview', queryParams)
  const goalsQuery = useBranchPeriodQuery<any>('/bi/goals/summary', queryParams)
  const kpisQuery = useBranchPeriodQuery<any>('/estatisticas/kpis', queryParams)
  const vd = useBranchPeriodQuery<any>('/ranking/vendedores', { ...queryParams, limit: 100 })
  const marcasQuery = useBranchPeriodQuery<any>('/ranking/marcas', { ...queryParams, limit: 100 })
  const cidadesQuery = useBranchPeriodQuery<any>('/ranking/cidades', { ...queryParams, limit: 100 })
  const clientesQuery = useBranchPeriodQuery<any>('/ranking/clientes', { ...queryParams, limit: 100 })
  const categoriasQuery = useBranchPeriodQuery<any>('/ranking/categorias', { ...queryParams, limit: 100 })

  // ─── Dropdown Lists Queries (Unfiltered to list options) ────────────────────
  const sellersDropdown = useBranchPeriodQuery<any>('/ranking/vendedores', { limit: 100 })
  const brandsDropdown = useBranchPeriodQuery<any>('/ranking/marcas', { limit: 100 })
  const citiesDropdown = useBranchPeriodQuery<any>('/ranking/cidades', { limit: 100 })

  // ─── Calculations ───────────────────────────────────────────────────────────
  const totalPeriodo = ov.data?.mes?.total || 0
  const totalAnterior = ov.data?.anterior?.total || 0
  const qtdPeriodo = kpisQuery.data?.vendas?.qtd_pedidos || ov.data?.mes?.qtd || 0
  const qtdItens = kpisQuery.data?.vendas?.qtd_itens || ov.data?.mes?.qtd_itens || 0
  const ticketMedio = kpisQuery.data?.vendas?.ticket_medio || (qtdPeriodo > 0 ? totalPeriodo / qtdPeriodo : 0)
  const crescimentoPct = totalAnterior > 0 ? ((totalPeriodo - totalAnterior) / totalAnterior) * 100 : 0
  const taxaConversao = kpisQuery.data?.kpis?.taxa_conversao_pct || 0
  const clientesAtivos = kpisQuery.data?.kpis?.clientes_ativos || 0

  // ─── Derived Primary KPIs ───────────────────────────────────────────────────
  const melhorVendedor = vd.data?.data?.[0]
  const melhorCliente = clientesQuery.data?.data?.[0]
  const melhorMarca = marcasQuery.data?.data?.[0]
  const melhorCidade = cidadesQuery.data?.data?.[0]

  // Filter rankings local lists by Brand and City if selected (mostrando todos)
  const filteredTopSellers = useMemo(() => {
    return vd.data?.data || []
  }, [vd.data])

  const top10Marcas = useMemo(() => {
    let list = marcasQuery.data?.data || []
    if (selectedMarca !== 'todas') {
      list = list.filter((m: any) => m.marca === selectedMarca || m.nome === selectedMarca)
    }
    return list
  }, [marcasQuery.data, selectedMarca])

  const top10Grupos = useMemo(() => {
    return categoriasQuery.data?.data || []
  }, [categoriasQuery.data])

  const top10Cidades = useMemo(() => {
    let list = cidadesQuery.data?.data || []
    if (selectedCidade !== 'todas') {
      list = list.filter((c: any) => c.nome === selectedCidade)
    }
    return list
  }, [cidadesQuery.data, selectedCidade])

  const top10Clientes = useMemo(() => {
    return clientesQuery.data?.data || []
  }, [clientesQuery.data])

  return (
    <div className={clsx("space-y-4 pb-8", isMobile ? "pb-28" : "pb-8")} aria-label="Visão Estratégica Dashboard">

      {/* ── BARRA UNIFICADA DE FILTROS (PERÍODO + VENDEDOR) ──────────────── */}
      <div className="hidden md:flex bi-filter-bar">
        <PeriodFilter excludePeriods={['yesterday']} />

        <div className="flex items-center gap-2 min-w-[210px] sm:min-w-[240px] max-w-xs ml-auto">
          <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider shrink-0">Vendedor:</span>
          <div className="relative flex-1 min-w-0">
            <select
              value={selectedVendedor}
              onChange={(e) => setSelectedVendedor(e.target.value)}
              className="bi-select w-full appearance-none pr-7 truncate"
            >
              <option value="todas">Todos os Vendedores</option>
              {sellersDropdown.data?.data?.map((s: any) => (
                <option key={s.id} value={s.id}>{s.nome}</option>
              ))}
            </select>
            <ChevronDown size={14} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          </div>
        </div>
      </div>

      {/* ── HERO KPI: FATURAMENTO PRINCIPAL COMPARATIVO ──────────────────── */}
      {(!isMobile || activeTab === 'estatisticas') && (
        <>
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-5 shadow-sm relative overflow-hidden flex flex-col gap-4 transition-all duration-300 hover:shadow-md">
            <div className="absolute left-0 top-0 h-full w-1.5 bg-[#00a896] rounded-l-2xl" />

            {/* Top Toggle: Comparativo | 🎯 Metas */}
            <div className="pl-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800/80 pb-2.5">
              <span className="text-[10px] font-black text-slate-500 dark:text-slate-400 uppercase tracking-widest">
                {showMetasMode ? 'Acompanhamento de Metas no Período' : 'Resumo Executivo de Faturamento'}
              </span>
              <div className="inline-flex items-center bg-slate-100 dark:bg-slate-800 p-0.5 rounded-xl border border-slate-200/80 dark:border-slate-700 gap-0.5">
                <button
                  type="button"
                  onClick={() => setShowMetasMode(false)}
                  className={clsx(
                    'px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer inline-flex items-center gap-1',
                    !showMetasMode
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  )}
                >
                  <DollarSign size={12} className="text-emerald-500" />
                  <span>Faturamento</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowMetasMode(true)}
                  className={clsx(
                    'px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer inline-flex items-center gap-1',
                    showMetasMode
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  )}
                >
                  <Target size={12} className={showMetasMode ? 'text-white' : 'text-amber-500'} />
                  <span>🎯 Metas</span>
                </button>
              </div>
            </div>

            {showMetasMode ? (
              <div className="pl-3">
                <MetaSpeedometerPanel
                  realizado={goalsQuery.data?.meta_geral?.realizado ?? totalPeriodo}
                  metaTotal={goalsQuery.data?.meta_geral?.meta_total ?? 0}
                  periodoLabel={
                    kpisQuery.data?.period?.start
                      ? `${formatDateBRL(kpisQuery.data.period.start)} a ${formatDateBRL(kpisQuery.data.period.end)}`
                      : 'Consolidado no período'
                  }
                  isLoading={goalsQuery.isLoading}
                />
              </div>
            ) : (
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            {/* Current Period */}
            <div className="flex-1 min-w-0 pl-3 flex items-center gap-3.5">
              <div className="p-2.5 sm:p-3 bg-emerald-50 rounded-xl text-emerald-600 dark:bg-emerald-950/30 dark:text-emerald-400 shrink-0">
                <ShoppingBag size={22} />
              </div>
              <div className="min-w-0">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest leading-none block mb-1">
                  Faturamento Período Atual
                </span>
                <div className="font-black text-slate-800 dark:text-white mono bi-kpi-hero">
                  {ov.isLoading ? '...' : formatBRL(totalPeriodo)}
                </div>
                <div className="text-[10px] text-slate-400 font-bold tracking-wide mt-1 truncate">
                  {kpisQuery.data?.period?.start ? `${formatDateBRL(kpisQuery.data.period.start)} a ${formatDateBRL(kpisQuery.data.period.end)}` : ''}
                </div>
              </div>
            </div>

            {/* Center Growth Comparison Badge */}
            <div className="shrink-0 flex flex-col items-center justify-center border-y lg:border-y-0 lg:border-x border-slate-100 dark:border-slate-800 py-3 lg:py-0 lg:px-7">
              <div
                title={`${crescimentoPct >= 0 ? '+' : ''}${crescimentoPct.toFixed(2)}%`}
                className={clsx(
                  'min-w-[3.75rem] px-3 h-11 rounded-2xl flex items-center justify-center gap-1 font-black text-xs border shadow-sm tabular-nums whitespace-nowrap',
                  crescimentoPct >= 0
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-600 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-400'
                    : 'bg-red-50 border-red-200 text-red-600 dark:bg-red-950/40 dark:border-red-800 dark:text-red-400'
                )}
              >
                {crescimentoPct >= 0 ? <TrendingUp size={13} /> : <TrendingDown size={13} />}
                <span>{formatGrowthPct(Math.abs(crescimentoPct), 1, false)}</span>
              </div>
              <span className="text-[9px] text-slate-400 font-bold uppercase tracking-wider text-center mt-1.5 block max-w-[140px] leading-tight">
                em relação ao mesmo período anterior
              </span>
            </div>

            {/* Previous Period */}
            <div className="flex-1 min-w-0 flex items-center gap-3.5 justify-start lg:justify-end pr-2">
              <div className="text-left lg:text-right min-w-0">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest leading-none block mb-1">
                  Faturamento Período Anterior
                </span>
                <div className="font-extrabold text-slate-700 dark:text-slate-200 mono bi-kpi-value">
                  {ov.isLoading ? '...' : formatBRL(totalAnterior)}
                </div>
                <div className="text-[10px] text-slate-400 font-bold tracking-wide mt-1">
                  Período de Referência Anterior
                </div>
              </div>
              <div className="p-2.5 sm:p-3 bg-slate-50 rounded-xl text-slate-400 dark:bg-slate-800/50 dark:text-slate-400 shrink-0">
                <BarChart2 size={22} />
              </div>
            </div>
            </div>
            )}
          </div>

          {/* ── ROW 2 OF KPIs: TOP PERFORMANCE ENTITIES (4 Cards Auto-Adaptáveis) ── */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
            {/* Melhor Vendedor */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Melhor Vendedor
                </span>
                <div className="w-7 h-7 bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 rounded-lg flex items-center justify-center shrink-0">
                  <Crown size={15} />
                </div>
              </div>
              <div className="text-xs sm:text-[13px] font-extrabold text-slate-800 dark:text-white truncate uppercase mb-1" title={melhorVendedor?.nome || ''}>
                {melhorVendedor?.nome || '—'}
              </div>
              <div className="font-black text-[#00a896] mono bi-kpi-value">
                {melhorVendedor ? formatBRL(melhorVendedor.total) : '—'}
              </div>
              <div className="text-[10px] text-slate-400 font-semibold mt-1 truncate">
                {melhorVendedor && totalPeriodo > 0 ? `${((melhorVendedor.total / totalPeriodo) * 100).toFixed(1)}% do faturamento total` : '—'}
              </div>
            </div>

            {/* Melhor Cliente */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Melhor Cliente
                </span>
                <div className="w-7 h-7 bg-rose-50 dark:bg-rose-950/40 text-rose-500 dark:text-rose-400 rounded-lg flex items-center justify-center shrink-0">
                  <Users size={15} />
                </div>
              </div>
              <div className="text-xs sm:text-[13px] font-extrabold text-slate-800 dark:text-white truncate uppercase mb-1" title={melhorCliente?.nome || ''}>
                {melhorCliente?.nome || '—'}
              </div>
              <div className="font-black text-rose-500 mono bi-kpi-value">
                {melhorCliente ? formatBRL(melhorCliente.total) : '—'}
              </div>
              <div className="text-[10px] text-slate-400 font-semibold mt-1 truncate">
                Cliente com maior faturamento
              </div>
            </div>

            {/* Marca Destaque */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Marca Mais Vendida
                </span>
                <div className="w-7 h-7 bg-sky-50 dark:bg-sky-950/40 text-sky-500 dark:text-sky-400 rounded-lg flex items-center justify-center shrink-0">
                  <Tag size={15} />
                </div>
              </div>
              <div className="text-xs sm:text-[13px] font-extrabold text-slate-800 dark:text-white truncate uppercase mb-1" title={melhorMarca?.nome || melhorMarca?.marca || ''}>
                {melhorMarca?.nome || melhorMarca?.marca || '—'}
              </div>
              <div className="font-black text-sky-500 mono bi-kpi-value">
                {melhorMarca ? formatBRL(melhorMarca.total) : '—'}
              </div>
              <div className="text-[10px] text-slate-400 font-semibold mt-1 truncate">
                Marca líder em faturamento
              </div>
            </div>

            {/* Cidade Destaque */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Cidade Destaque
                </span>
                <div className="w-7 h-7 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 rounded-lg flex items-center justify-center shrink-0">
                  <Target size={15} />
                </div>
              </div>
              <div className="text-xs sm:text-[13px] font-extrabold text-slate-800 dark:text-white truncate uppercase mb-1" title={melhorCidade?.nome || ''}>
                {melhorCidade?.nome || '—'}
              </div>
              <div className="font-black text-emerald-600 mono bi-kpi-value">
                {melhorCidade ? formatBRL(melhorCidade.total) : '—'}
              </div>
              <div className="text-[10px] text-slate-400 font-semibold mt-1 truncate">
                Cidade líder em faturamento
              </div>
            </div>
          </div>

          {/* ── ROW 3 OF KPIs: METRICS DETAILS (4 Cards Auto-Adaptáveis) ──────── */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
            {/* Volume de Itens */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Volume de Itens
                </span>
                <div className="w-7 h-7 bg-sky-50 dark:bg-sky-950/40 text-sky-500 dark:text-sky-400 rounded-lg flex items-center justify-center shrink-0">
                  <Box size={15} />
                </div>
              </div>
              <div className="font-black text-slate-800 dark:text-white mono bi-kpi-value mb-0.5">
                {ov.isLoading ? '...' : formatNum(qtdItens)}
              </div>
              <span className="text-[10px] text-slate-400 font-semibold truncate">Total de itens faturados</span>
            </div>

            {/* Ticket Médio */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Ticket Médio
                </span>
                <div className="w-7 h-7 bg-amber-50 dark:bg-amber-950/40 text-amber-500 dark:text-amber-400 rounded-lg flex items-center justify-center shrink-0">
                  <Calculator size={15} />
                </div>
              </div>
              <div className="font-black text-slate-800 dark:text-white mono bi-kpi-value mb-0.5">
                {ov.isLoading ? '...' : formatBRL(ticketMedio)}
              </div>
              <span className="text-[10px] text-slate-400 font-semibold truncate">Média por nota fiscal</span>
            </div>

            {/* Taxa de Conversão */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Taxa de Conversão
                </span>
                <div className="w-7 h-7 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 rounded-lg flex items-center justify-center shrink-0">
                  <TrendingUp size={15} />
                </div>
              </div>
              <div className="font-black text-slate-800 dark:text-white mono bi-kpi-value mb-0.5">
                {kpisQuery.isLoading ? '...' : `${taxaConversao.toFixed(1)}%`}
              </div>
              <span className="text-[10px] text-slate-400 font-semibold truncate">Conversão de metas no período</span>
            </div>

            {/* Clientes com Compra */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-sm hover:-translate-y-0.5 transition-all duration-200 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider truncate">
                  Clientes com Compra
                </span>
                <div className="w-7 h-7 bg-teal-50 dark:bg-teal-950/40 text-teal-600 dark:text-teal-400 rounded-lg flex items-center justify-center shrink-0">
                  <Users size={15} />
                </div>
              </div>
              <div className="font-black text-slate-800 dark:text-white mono bi-kpi-value mb-0.5">
                {kpisQuery.isLoading ? '...' : formatNum(clientesAtivos)}
              </div>
              <span className="text-[10px] text-slate-400 font-semibold truncate">Clientes ativos no período</span>
            </div>
          </div>
      </>)}

      {/* ── ROW 4: PERIOD EVOLUTION CHART (FATURAMENTO NO PERÍODO - COLUNAS / 12 MESES) ── */}
      {(!isMobile || activeTab === 'receitas') && (
        <FaturamentoPeriodoCard
          vendedorId={selectedVendedor !== 'todas' ? selectedVendedor : undefined}
          marca={selectedMarca !== 'todas' ? selectedMarca : undefined}
          subtitle="Valores Excluindo Departamento Equipamentos"
          initialViewMode="grid"
        />
      )}

      {/* ── MIDDLE ROW: SELLERS CHART + RANKING LIST ─────────────────────── */}
      {(!isMobile || activeTab === 'vendedores') && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Sellers Horizontal Bar Chart */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 shadow-sm">
          <div className="flex justify-between items-center mb-5">
            <h3 className="font-extrabold text-slate-800 dark:text-white text-xs uppercase tracking-widest">
              Desempenho dos Vendedores (Gráfico)
            </h3>
            <span className="text-[10px] font-bold text-slate-400">{filteredTopSellers.length} vendedores</span>
          </div>
          <div className="h-[260px] sm:h-[350px]">
            {vd.isLoading ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">Carregando gráfico...</div>
            ) : filteredTopSellers.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">Sem dados comerciais</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={filteredTopSellers} layout="vertical" margin={{ left: 10, right: 30, top: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="var(--color-border)" opacity={0.4} />
                  <XAxis type="number" hide />
                  <YAxis
                    dataKey="nome"
                    type="category"
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v) => String(v).length > 12 ? String(v).substring(0, 12) + '...' : v}
                    tick={{ fontSize: 9, fill: 'var(--color-text-primary)', fontWeight: 700 }}
                    width={90}
                  />
                  <Tooltip content={<CustomTooltip />} cursor={{ fill: 'var(--color-bg-tertiary)', opacity: 0.3 }} />
                  <Bar dataKey="total" radius={[0, 4, 4, 0]} maxBarSize={16}>
                    {filteredTopSellers.map((_: any, index: number) => (
                      <Cell key={`cell-${index}`} fill={BAR_COLORS[index % BAR_COLORS.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Top Sellers Ranked List */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 shadow-sm flex flex-col">
          <div className="flex justify-between items-center mb-4">
            <h3 className="font-extrabold text-slate-800 dark:text-white text-xs uppercase tracking-widest">
              Ranking de Vendedores
            </h3>
            <span className="text-[10px] font-bold text-slate-400">{filteredTopSellers.length} total</span>
          </div>
          <div className="flex-1 space-y-2 pr-1 overflow-y-visible sm:overflow-y-auto max-h-none sm:max-h-[350px]">
            {vd.isLoading ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">Carregando ranking...</div>
            ) : filteredTopSellers.map((seller: any, i: number) => {
              const pct = totalPeriodo > 0 ? (seller.total / totalPeriodo) * 100 : 0
              const initials = seller.nome ? seller.nome.split(' ').map((n: string) => n[0]).join('').substring(0, 2).toUpperCase() : 'V'
              const medal = i < 3 ? MEDAL_LABELS[i] : null

              return (
                <div key={seller.id} className="flex items-center gap-3.5 p-2 hover:bg-slate-50 dark:hover:bg-slate-800/30 rounded-xl transition-all duration-200 border border-transparent hover:border-slate-100">
                  {/* Medal or Index */}
                  <div className="w-8 shrink-0 flex items-center justify-center">
                    {medal ? (
                      <span className="text-xl">{medal}</span>
                    ) : (
                      <span className="text-xs font-black text-slate-400 mono">#{i + 1}</span>
                    )}
                  </div>

                  {/* Avatar bubble */}
                  <div className="w-9 h-9 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-xs font-bold text-slate-600 shrink-0">
                    {initials}
                  </div>

                  {/* Seller name & faturamento */}
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-extrabold text-slate-700 dark:text-slate-200 uppercase truncate">
                      {seller.nome}
                    </div>
                    <div className="text-[10px] text-slate-400 font-semibold mt-0.5">
                      Participação de vendas
                    </div>
                  </div>

                  {/* Value & percentage share */}
                  <div className="text-right shrink-0 pl-2">
                    <div className="text-xs font-black text-slate-800 dark:text-white mono">
                      {formatBRL(seller.total)}
                    </div>
                    <div className="text-[9px] text-[#00a896] font-bold mt-0.5">
                      {pct.toFixed(1)}% share
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
      )}

      {/* ── ROW 5: CIDADES CHART + RANKING LIST ─────────────────────────── */}
      {(!isMobile || activeTab === 'cidades') && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Cities Horizontal Bar Chart */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 shadow-sm">
          <div className="flex justify-between items-center mb-5">
            <h3 className="font-extrabold text-slate-800 dark:text-white text-xs uppercase tracking-widest flex items-center gap-1.5">
              <Target size={14} className="text-emerald-600" /> Desempenho das Cidades (Gráfico)
            </h3>
            <span className="text-[10px] font-bold text-slate-400">{top10Cidades.length} cidades</span>
          </div>
          <div className="h-[260px] sm:h-[350px]">
            {cidadesQuery.isLoading ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">Carregando gráfico...</div>
            ) : top10Cidades.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">Sem dados de cidades</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={top10Cidades} layout="vertical" margin={{ left: 10, right: 30, top: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="var(--color-border)" opacity={0.4} />
                  <XAxis type="number" hide />
                  <YAxis
                    dataKey="nome"
                    type="category"
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v) => String(v).length > 12 ? String(v).substring(0, 12) + '...' : v}
                    tick={{ fontSize: 9, fill: 'var(--color-text-primary)', fontWeight: 700 }}
                    width={90}
                  />
                  <Tooltip content={<CustomTooltip />} cursor={{ fill: 'var(--color-bg-tertiary)', opacity: 0.3 }} />
                  <Bar dataKey="total" radius={[0, 4, 4, 0]} maxBarSize={16}>
                    {top10Cidades.map((_: any, index: number) => (
                      <Cell key={`cell-${index}`} fill={BAR_COLORS[index % BAR_COLORS.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Top Cidades Ranking */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 shadow-sm flex flex-col">
          <div className="flex justify-between items-center mb-4">
            <h3 className="font-extrabold text-slate-800 dark:text-white text-xs uppercase tracking-widest flex items-center gap-1.5">
              <Target size={14} className="text-emerald-600" /> Ranking de Cidades
            </h3>
            <span className="text-[10px] font-bold text-slate-400">{top10Cidades.length} total</span>
          </div>
          <div className="flex-1 space-y-2 pr-1 overflow-y-visible sm:overflow-y-auto max-h-none sm:max-h-[350px]">
            {cidadesQuery.isLoading ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">Carregando ranking...</div>
            ) : top10Cidades.map((item: any, i: number) => {
              const pct = totalPeriodo > 0 ? (item.total / totalPeriodo) * 100 : 0
              return (
                <div key={i} className="flex items-center gap-3.5 p-2 hover:bg-slate-50 dark:hover:bg-slate-800/30 rounded-xl transition-all duration-200 border border-transparent hover:border-slate-100">
                  {/* Position */}
                  <div className="w-8 shrink-0 flex items-center justify-center">
                    <span className="text-xs font-black text-slate-400 mono">#{i + 1}</span>
                  </div>

                  {/* City Name */}
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-extrabold text-slate-700 dark:text-slate-200 uppercase truncate">
                      {item.nome}
                    </div>
                  </div>

                  {/* Value */}
                  <div className="text-right shrink-0 pl-2">
                    <div className="text-xs font-black text-slate-800 dark:text-white mono">
                      {formatBRL(item.total)}
                    </div>
                    <div className="text-[9px] text-[#00a896] font-bold mt-0.5">
                      {pct.toFixed(1)}% share
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
      )}





      {/* ── MOBILE STICKY BOTTOM NAVIGATION ──────────────────────────────── */}
      {isMobile && (
        <div className="fixed bottom-0 left-0 right-0 z-40 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-t border-slate-200/80 dark:border-slate-800/80 py-2 px-4 shadow-[0_-4px_12px_rgba(0,0,0,0.05)] select-none">
          <div className="flex items-center justify-around w-full max-w-md mx-auto">
            {/* Tab Estatísticas */}
            <button
              onClick={() => setActiveTab('estatisticas')}
              className={clsx(
                "flex flex-col items-center justify-center py-1 flex-1 cursor-pointer transition-all",
                activeTab === 'estatisticas' ? "text-[#00a896]" : "text-slate-400 dark:text-slate-500"
              )}
            >
              <LayoutDashboard size={18} />
              <span className="text-[8px] font-bold uppercase tracking-wider mt-1">ESTATÍSTICAS</span>
            </button>

            {/* Tab Receitas */}
            <button
              onClick={() => setActiveTab('receitas')}
              className={clsx(
                "flex flex-col items-center justify-center py-1 flex-1 cursor-pointer transition-all",
                activeTab === 'receitas' ? "text-[#00a896]" : "text-slate-400 dark:text-slate-500"
              )}
            >
              <TrendingUp size={18} />
              <span className="text-[8px] font-bold uppercase tracking-wider mt-1">RECEITAS</span>
            </button>

            {/* Tab Vendedores */}
            <button
              onClick={() => setActiveTab('vendedores')}
              className={clsx(
                "flex flex-col items-center justify-center py-1 flex-1 cursor-pointer transition-all",
                activeTab === 'vendedores' ? "text-[#00a896]" : "text-slate-400 dark:text-slate-500"
              )}
            >
              <Trophy size={18} />
              <span className="text-[8px] font-bold uppercase tracking-wider mt-1">VENDEDORES</span>
            </button>

            {/* Tab Cidades */}
            <button
              onClick={() => setActiveTab('cidades')}
              className={clsx(
                "flex flex-col items-center justify-center py-1 flex-1 cursor-pointer transition-all",
                activeTab === 'cidades' ? "text-[#00a896]" : "text-slate-400 dark:text-slate-500"
              )}
            >
              <MapPin size={18} />
              <span className="text-[8px] font-bold uppercase tracking-wider mt-1">CIDADES</span>
            </button>

            {/* Tab Filtros (Trigger Bottom Sheet) */}
            <button
              onClick={() => setShowFiltersSheet(true)}
              className="flex flex-col items-center justify-center py-1 flex-1 cursor-pointer transition-all text-slate-400 dark:text-slate-500 relative"
            >
              {(selectedVendedor !== 'todas' || period !== 'thisMonth') && (
                <span className="absolute top-1 right-6 w-2 h-2 rounded-full bg-emerald-500 border border-white" />
              )}
              <Sliders size={18} />
              <span className="text-[8px] font-bold uppercase tracking-wider mt-1">FILTROS</span>
            </button>
          </div>
        </div>
      )}

      {/* ── MOBILE FILTERS BOTTOM SHEET ──────────────────────────────────── */}
      {isMobile && showFiltersSheet && (
        <div className="fixed inset-0 z-50 flex items-end justify-center select-none animate-in fade-in duration-200">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity duration-300"
            onClick={() => setShowFiltersSheet(false)}
          />
          {/* Bottom Sheet Drawer */}
          <div className="relative w-full max-w-md bg-white dark:bg-slate-900 rounded-t-3xl p-6 shadow-2xl z-10 animate-in slide-in-from-bottom duration-300 max-h-[85vh] overflow-y-auto flex flex-col pb-8">
            {/* Handle bar */}
            <div className="w-12 h-1 bg-slate-200 dark:bg-slate-700 rounded-full mx-auto mb-5 shrink-0" />

            <div className="flex justify-between items-center mb-6 shrink-0">
              <h3 className="text-sm font-black text-slate-800 dark:text-white uppercase tracking-widest">
                Filtrar Relatórios
              </h3>
              <button
                onClick={() => setShowFiltersSheet(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-6 flex-1">
              {/* Seletor de Período */}
              <div>
                <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-2.5 pl-1">
                  Período
                </span>
                <PeriodFilter excludePeriods={['yesterday']} compact={true} />
              </div>

              {/* Vendedor Dropdown */}
              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest pl-1">
                  Vendedor
                </label>
                <div className="relative">
                  <select
                    value={selectedVendedor}
                    onChange={(e) => setSelectedVendedor(e.target.value)}
                    className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-100 dark:border-slate-800 rounded-xl px-4 py-2.5 text-xs font-semibold text-slate-800 dark:text-white outline-none appearance-none focus:border-[#00a896] transition-colors cursor-pointer"
                  >
                    <option value="todas">Todos os Vendedores</option>
                    {sellersDropdown.data?.data?.map((s: any) => (
                      <option key={s.id} value={s.id}>{s.nome}</option>
                    ))}
                  </select>
                  <ChevronDown size={14} className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                </div>
              </div>
            </div>

            <div className="mt-8 shrink-0">
              <button
                onClick={() => setShowFiltersSheet(false)}
                className="w-full py-3.5 bg-[#00a896] hover:bg-[#008f80] text-white font-bold rounded-2xl text-xs shadow-md transition-all active:scale-[0.98] cursor-pointer"
              >
                Aplicar Filtros
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
