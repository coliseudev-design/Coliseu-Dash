import { useState, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  Target, Search, ShieldCheck, Calendar, SlidersHorizontal, X,
  ChevronDown, ChevronUp, Users, Package, ArrowUpDown,
  Loader2, AlertTriangle, Settings2, CheckCircle2, Clock, AlertCircle, Store
} from 'lucide-react';
import clsx from 'clsx';
import { BIService } from '../../services/biApi';
import { useAuthStore } from '../../store/authStore';
import { useBranchParam } from '../../contexts/BranchContext';
import { formatBRL, formatNum } from '../../utils/format';
import { MonthlyGoalDetail, MonthlyGoalBrandItem, SellerBrandProductRow, GoalsResponse } from '../../types/goals.types';

const MONTH_NAMES = [
  'JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO',
  'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'
];

type PeriodWindow = 'current' | 'last3' | 'last6' | 'full_year';

interface ProductModalState {
  open: boolean;
  vendedorId: number | null;
  vendedorNome: string;
  brandName: string;
  mes: number;
  ano: number;
}

function getAttainmentClasses(pct: number) {
  if (pct >= 80) {
    return {
      badge: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
      bar: 'bg-emerald-500',
      text: 'text-emerald-600 dark:text-emerald-400',
    };
  }
  if (pct >= 50) {
    return {
      badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
      bar: 'bg-amber-500',
      text: 'text-amber-600 dark:text-amber-400',
    };
  }
  return {
    badge: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
    bar: 'bg-red-500',
    text: 'text-red-600 dark:text-red-400',
  };
}

export default function GoalsPerformanceDashboard() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const branchParam = useBranchParam();
  const deptoId = branchParam?.depto_id;

  const permissions = useMemo(() => user?.permissions || [], [user]);
  const role = String(user?.role || '').toLowerCase();
  const isMasterOrAdmin = role === 'master' || role === 'admin';
  const hasSellerRls = Array.isArray(user?.allowedSellers) && user.allowedSellers.length > 0;
  const canManageGoals = isMasterOrAdmin || permissions.includes('cadastro_metas') || permissions.includes('bi_goals');

  const currentYearNow = new Date().getFullYear();
  const currentMonthNow = new Date().getMonth() + 1;

  // Estados de filtro
  const [selectedYear, setSelectedYear] = useState<number>(currentYearNow);
  const [periodWindow, setPeriodWindow] = useState<PeriodWindow>('last3');
  const [oldestFirst, setOldestFirst] = useState<boolean>(false);
  const [sellerSearch, setSellerSearch] = useState<string>('');
  const [selectedSellerId, setSelectedSellerId] = useState<number | 'todos' | null>(
    hasSellerRls ? null : 'todos'
  );

  // UI states
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [productModal, setProductModal] = useState<ProductModalState>({
    open: false,
    vendedorId: null,
    vendedorNome: '',
    brandName: '',
    mes: currentMonthNow,
    ano: currentYearNow,
  });

  useEffect(() => {
    if (!productModal.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setProductModal((prev) => ({ ...prev, open: false }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [productModal.open]);

  // Resumo Geral da Loja (Mês Atual)
  const { data: storeSummary } = useQuery<GoalsResponse>({
    queryKey: ['bi', 'goals', 'store-overview', deptoId],
    queryFn: () => BIService.getGoals({ period: 'thisMonth', depto_id: deptoId } as any),
    staleTime: 60_000,
  });

  // Lista de vendedores ativos
  const { data: sellersList = [], isLoading: loadingSellers } = useQuery<any[]>({
    queryKey: ['goalsSellers'],
    queryFn: () => BIService.getSellersList(),
    staleTime: 5 * 60_000,
  });

  const filteredSellers = useMemo(() => {
    const q = sellerSearch.trim().toLowerCase();
    if (!q) return sellersList;
    return sellersList.filter((s) => String(s.nome || '').toLowerCase().includes(q));
  }, [sellersList, sellerSearch]);

  useEffect(() => {
    if (hasSellerRls && user?.allowedSellers?.length) {
      if (sellersList.length === 0) return;
      const allowedFirst = sellersList.find((s) => user.allowedSellers!.map(Number).includes(Number(s.id)));
      if (allowedFirst && selectedSellerId !== Number(allowedFirst.id)) {
        setSelectedSellerId(Number(allowedFirst.id));
      }
      return;
    }
    if (selectedSellerId === null) {
      setSelectedSellerId('todos');
      return;
    }
    if (
      selectedSellerId !== 'todos' &&
      sellersList.length > 0 &&
      !sellersList.some((s) => Number(s.id) === selectedSellerId)
    ) {
      setSelectedSellerId('todos');
    }
  }, [sellersList, hasSellerRls, user?.allowedSellers, selectedSellerId]);

  // Detalhes mensais do vendedor selecionado
  const {
    data: sellerMonthlyData = [],
    isLoading: loadingDetails,
    isError: isErrorDetails,
  } = useQuery<MonthlyGoalDetail[]>({
    queryKey: ['seller-goals-details', selectedSellerId, selectedYear, deptoId],
    queryFn: () => BIService.getSellerGoalsDetails(selectedSellerId!, selectedYear, deptoId),
    enabled: selectedSellerId !== null,
    staleTime: 60_000,
  });

  // Modal de produtos por marca
  const {
    data: modalProducts = [],
    isLoading: loadingModalProducts,
  } = useQuery<SellerBrandProductRow[]>({
    queryKey: [
      'seller-brand-products',
      productModal.vendedorId,
      productModal.brandName,
      productModal.mes,
      productModal.ano,
    ],
    queryFn: () =>
      BIService.getSellerBrandProducts(
        productModal.vendedorId,
        productModal.brandName,
        productModal.mes,
        productModal.ano
      ),
    enabled: productModal.open && Boolean(productModal.brandName),
  });

  const visibleMonths = useMemo(() => {
    const referenceMonth = selectedYear === currentYearNow ? currentMonthNow : 12;
    let filtered: MonthlyGoalDetail[];

    if (periodWindow === 'current') {
      filtered = sellerMonthlyData.filter((m) => m.mes === referenceMonth);
    } else if (periodWindow === 'last3') {
      const minMonth = Math.max(1, referenceMonth - 2);
      filtered = sellerMonthlyData.filter((m) => m.mes >= minMonth && m.mes <= referenceMonth);
    } else if (periodWindow === 'last6') {
      const minMonth = Math.max(1, referenceMonth - 5);
      filtered = sellerMonthlyData.filter((m) => m.mes >= minMonth && m.mes <= referenceMonth);
    } else {
      filtered = [...sellerMonthlyData];
    }

    return filtered.sort((a, b) => (oldestFirst ? a.mes - b.mes : b.mes - a.mes));
  }, [sellerMonthlyData, periodWindow, selectedYear, currentYearNow, currentMonthNow, oldestFirst]);

  const consolidated = useMemo(() => {
    const meta = visibleMonths.reduce((acc, m) => acc + (Number(m.meta) || 0), 0);
    const realizado = visibleMonths.reduce((acc, m) => acc + (Number(m.realizado) || 0), 0);
    const pct = meta > 0 ? Math.round((realizado / meta) * 1000) / 10 : 0;
    const diferenca = realizado - meta;
    return { meta, realizado, pct, diferenca };
  }, [visibleMonths]);

  const isAllSellers = selectedSellerId === 'todos';

  const activeSellerName = useMemo(() => {
    if (isAllSellers) {
      return `Todos os Vendedores (${sellersList.length} ${sellersList.length === 1 ? 'ativo' : 'ativos'})`;
    }
    const found = sellersList.find((s) => Number(s.id) === selectedSellerId);
    return found?.nome || 'Selecione um vendedor';
  }, [sellersList, selectedSellerId, isAllSellers]);

  const toggleExpandMonth = (mes: number) => {
    const key = `${selectedYear}-${mes}`;
    setExpandedMonths((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const openProductsModal = (mes: number, item: MonthlyGoalBrandItem) => {
    setProductModal({
      open: true,
      vendedorId: typeof selectedSellerId === 'number' ? selectedSellerId : null,
      vendedorNome: activeSellerName,
      brandName: item.marca,
      mes,
      ano: selectedYear,
    });
  };

  const yearOptions = [currentYearNow + 1, currentYearNow, currentYearNow - 1, currentYearNow - 2];

  const metaGeralLoja = storeSummary?.meta_geral;
  const lojaPct = metaGeralLoja?.atingimento_pct ?? 0;
  const lojaColors = getAttainmentClasses(lojaPct);
  const consolidatedColors = getAttainmentClasses(consolidated.pct);

  const renderFilterControls = (isMobile = false) => (
    <div className={clsx('flex gap-3', isMobile ? 'flex-col' : 'flex-wrap items-end')}>
      {/* Vendedor */}
      <div className={clsx('flex flex-col gap-1', isMobile ? 'w-full' : 'min-w-[260px] flex-1 max-w-sm')}>
        <div className="flex items-center justify-between gap-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Vendedor
          </label>
          {hasSellerRls && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold border border-emerald-500/20">
              <ShieldCheck size={11} />
              Isolado RLS
            </span>
          )}
        </div>
        {!hasSellerRls && sellersList.length > 8 && (
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={sellerSearch}
              onChange={(e) => setSellerSearch(e.target.value)}
              placeholder="Filtrar vendedor..."
              className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:border-emerald-500"
            />
          </div>
        )}
        <select
          value={selectedSellerId ?? ''}
          disabled={hasSellerRls}
          onChange={(e) => {
            const val = e.target.value;
            setSelectedSellerId(val === 'todos' ? 'todos' : val ? Number(val) : 'todos');
          }}
          className={clsx(
            'h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-white focus:outline-none focus:border-emerald-500',
            hasSellerRls && 'opacity-80 cursor-not-allowed'
          )}
        >
          {!hasSellerRls && (
            <option value="todos">Todos os Vendedores (Consolidado)</option>
          )}
          {filteredSellers.length === 0 && hasSellerRls ? (
            <option value="">Nenhum vendedor encontrado</option>
          ) : (
            filteredSellers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.nome}
              </option>
            ))
          )}
        </select>
      </div>

      {/* Ano Base */}
      <div className={clsx('flex flex-col gap-1', isMobile ? 'w-full' : 'w-28')}>
        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Ano Base
        </label>
        <select
          value={selectedYear}
          onChange={(e) => setSelectedYear(Number(e.target.value))}
          className="h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-white focus:outline-none focus:border-emerald-500"
        >
          {yearOptions.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
      </div>

      {/* Período */}
      <div className={clsx('flex flex-col gap-1', isMobile ? 'w-full' : 'w-44')}>
        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Período
        </label>
        <select
          value={periodWindow}
          onChange={(e) => setPeriodWindow(e.target.value as PeriodWindow)}
          className="h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-white focus:outline-none focus:border-emerald-500"
        >
          <option value="current">Mês Atual</option>
          <option value="last3">Últimos 3 Meses</option>
          <option value="last6">Últimos 6 Meses</option>
          <option value="full_year">Ano Completo</option>
        </select>
      </div>

      {/* Ordenação */}
      <button
        type="button"
        onClick={() => setOldestFirst((v) => !v)}
        className={clsx(
          'h-9 px-3 rounded-xl border text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer',
          oldestFirst
            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
            : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
        )}
      >
        <ArrowUpDown size={13} />
        <span>{oldestFirst ? 'Antigos Primeiro' : 'Recentes Primeiro'}</span>
      </button>
    </div>
  );

  return (
    <div className="space-y-5 pb-12 animate-in fade-in duration-300">
      {/* Cabeçalho */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-11 h-11 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0">
            <Target size={22} />
          </div>
          <div>
            <h1 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-tight">
              Análise de Metas — Loja e Vendedores
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Acompanhamento oficial da Meta Geral da Loja e do desempenho individual de cada vendedor em {selectedYear}.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setMobileDrawerOpen(true)}
            className="lg:hidden inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <SlidersHorizontal size={14} />
            <span>Filtros</span>
          </button>

          {canManageGoals && (
            <button
              type="button"
              onClick={() => navigate('/bi/goals/manage')}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
            >
              <Settings2 size={14} />
              <span>Cadastrar / Editar Metas</span>
            </button>
          )}
        </div>
      </div>

      {/* Card Destaque: Meta Geral da Loja (Mês Atual) */}
      {!hasSellerRls && metaGeralLoja && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-5 shadow-sm">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                <Store size={19} />
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Meta Geral da Loja — {MONTH_NAMES[currentMonthNow - 1]} / {currentYearNow}
                </p>
                <div className="flex flex-wrap items-center gap-2 mt-0.5">
                  <span className="text-lg sm:text-xl font-black font-mono text-slate-900 dark:text-white">
                    {formatBRL(metaGeralLoja.realizado)}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    de <strong className="text-blue-600 dark:text-blue-400 font-mono">{formatBRL(metaGeralLoja.meta_total)}</strong>
                  </span>
                  {metaGeralLoja.meta_total > 0 ? (
                    <span className={clsx('px-2 py-0.5 rounded-full text-[11px] font-black border', lojaColors.badge)}>
                      {lojaPct.toFixed(1)}%
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-bold border bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700">
                      Sem meta
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              <div className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/60">
                <span className="text-[10px] font-bold uppercase text-slate-400 block">Projeção</span>
                <span className="font-mono font-extrabold text-slate-800 dark:text-slate-100">
                  {formatBRL(metaGeralLoja.projecao)}
                </span>
              </div>
              <div className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/60">
                {metaGeralLoja.meta_total > 0 ? (
                  <>
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">
                      {metaGeralLoja.diferenca >= 0 ? 'Superado' : 'Faltante'}
                    </span>
                    <span className={clsx('font-mono font-extrabold', metaGeralLoja.diferenca >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400')}>
                      {formatBRL(Math.abs(metaGeralLoja.diferenca))}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">
                      Status da Meta
                    </span>
                    <span className="font-bold text-slate-500 dark:text-slate-400">
                      Não definida
                    </span>
                  </>
                )}
              </div>
              <div className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/60 col-span-2 sm:col-span-1">
                <span className="text-[10px] font-bold uppercase text-slate-400 block">Dias Úteis</span>
                <span className="font-mono font-extrabold text-slate-800 dark:text-slate-100">
                  {metaGeralLoja.dias_passados_uteis ?? 0} / {metaGeralLoja.dias_uteis}
                </span>
              </div>
            </div>
          </div>

          <div className="mt-3.5 w-full h-2.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className={clsx('h-full rounded-full transition-all duration-500', lojaColors.bar)}
              style={{ width: `${Math.min(100, Math.max(0, lojaPct))}%` }}
            />
          </div>
        </div>
      )}

      {/* Barra de Filtros Desktop */}
      <div className="hidden lg:block bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
        {renderFilterControls(false)}
      </div>

      {/* Drawer Mobile de Filtros */}
      {mobileDrawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex justify-end bg-slate-950/60 backdrop-blur-xs">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 h-full p-5 flex flex-col gap-4 overflow-y-auto shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <SlidersHorizontal size={15} />
                Filtros de Metas
              </h3>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            {renderFilterControls(true)}
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              className="mt-auto w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-bold cursor-pointer"
            >
              Aplicar Filtros
            </button>
          </div>
        </div>
      )}

      {/* Bloco Individual do Vendedor */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl overflow-hidden shadow-sm">
        <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-800/40">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 flex items-center justify-center font-black text-sm">
              <Users size={16} />
            </div>
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                {isAllSellers ? 'Visão Consolidada da Equipe' : 'Desempenho Individual do Vendedor'}
              </p>
              <h2 className="text-sm sm:text-base font-extrabold text-slate-900 dark:text-white">
                {activeSellerName}
              </h2>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <Calendar size={14} />
            <span className="font-semibold">
              {visibleMonths.length} {visibleMonths.length === 1 ? 'mês exibido' : 'meses exibidos'} • {selectedYear}
            </span>
          </div>
        </div>

        <div className="p-4 sm:p-5">
          {loadingSellers || loadingDetails ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-slate-500">
              <Loader2 size={28} className="animate-spin text-emerald-500" />
              <p className="text-xs font-semibold">
                {isAllSellers
                  ? 'Carregando realizado líquido e metas consolidadas...'
                  : 'Carregando realizado líquido e metas do vendedor...'}
              </p>
            </div>
          ) : isErrorDetails ? (
            <div className="py-14 flex flex-col items-center justify-center gap-2 text-red-500 text-center">
              <AlertTriangle size={28} />
              <p className="text-sm font-bold">Não foi possível carregar as metas deste vendedor.</p>
              <p className="text-xs text-slate-500">Verifique se você possui permissão de visualização.</p>
            </div>
          ) : !isAllSellers && sellersList.length === 0 ? (
            <div className="py-14 flex flex-col items-center justify-center gap-2 text-slate-500 text-center text-sm">
              <Target size={28} className="text-slate-400" />
              <p className="font-semibold">Nenhum vendedor ativo disponível para exibição.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {visibleMonths.map((m) => {
                const colors = getAttainmentClasses(m.atingimento_pct);
                const isExpanded = Boolean(expandedMonths[`${selectedYear}-${m.mes}`]);
                const hasBrands = !isAllSellers && Array.isArray(m.marcas) && m.marcas.length > 0;
                const hasSellersBreakdown = isAllSellers && Array.isArray(m.vendedores) && m.vendedores.length > 0;
                const progressWidth = m.meta > 0 ? Math.min(100, Math.max(0, m.atingimento_pct)) : 0;

                return (
                  <div
                    key={m.mes}
                    className="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 p-4 flex flex-col gap-3 transition-all hover:border-slate-300 dark:hover:border-slate-700"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black tracking-wider text-slate-800 dark:text-white">
                          {MONTH_NAMES[m.mes - 1]} / {m.ano}
                        </span>
                        {m.mes === currentMonthNow && m.ano === currentYearNow && (
                          <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 text-[9px] font-black uppercase">
                            Atual
                          </span>
                        )}
                      </div>
                      {m.meta > 0 ? (
                        <span className={clsx('px-2.5 py-0.5 rounded-full text-[11px] font-black border', colors.badge)}>
                          {m.atingimento_pct.toFixed(1)}%
                        </span>
                      ) : (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold border bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700">
                          Sem meta
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-700/70 p-2.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                          Realizado
                        </span>
                        <span className="text-sm font-black font-mono text-emerald-600 dark:text-emerald-400">
                          {formatBRL(m.realizado)}
                        </span>
                      </div>
                      <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-700/70 p-2.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                          Meta
                        </span>
                        <span className="text-sm font-black font-mono text-blue-600 dark:text-blue-400">
                          {formatBRL(m.meta)}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <div className="w-full h-2 rounded-full bg-slate-200/80 dark:bg-slate-700 overflow-hidden">
                        <div
                          className={clsx('h-full rounded-full transition-all duration-500', colors.bar)}
                          style={{ width: `${progressWidth}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1">
                          {m.meta <= 0 ? (
                            <><Clock size={11} /> Sem meta cadastrada</>
                          ) : m.atingimento_pct >= 100 ? (
                            <><CheckCircle2 size={11} className="text-emerald-500" /> Meta batida!</>
                          ) : (
                            <><AlertCircle size={11} className={colors.text} /> Falta {formatBRL(Math.max(0, m.meta - m.realizado))}</>
                          )}
                        </span>
                        {m.meta > 0 && m.realizado > m.meta && (
                          <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                            +{formatBRL(m.realizado - m.meta)}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Detalhamento por vendedor ativo quando na visão Todos */}
                    {hasSellersBreakdown && (
                      <div className="pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
                        <button
                          type="button"
                          onClick={() => toggleExpandMonth(m.mes)}
                          className="w-full flex items-center justify-between text-xs font-bold text-slate-600 dark:text-slate-300 hover:text-emerald-600 dark:hover:text-emerald-400 py-1 cursor-pointer"
                        >
                          <span>
                            {isExpanded ? 'Ocultar Vendedores' : 'Ver Vendedores'} ({m.vendedores!.length})
                          </span>
                          {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                        </button>

                        {isExpanded && (
                          <div className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1">
                            {m.vendedores!.map((sv) => {
                              const sc = getAttainmentClasses(sv.atingimento_pct);
                              return (
                                <button
                                  type="button"
                                  key={sv.vendedor_id}
                                  onClick={() => setSelectedSellerId(sv.vendedor_id)}
                                  className="w-full text-left rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-700/70 hover:border-emerald-500/40 p-2.5 flex flex-col gap-1.5 transition-colors cursor-pointer"
                                  title={`Abrir histórico completo de ${sv.nome}`}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                                      {sv.nome}
                                    </span>
                                    <span className={clsx('text-[10px] font-black shrink-0', sv.meta > 0 ? sc.text : 'text-slate-400')}>
                                      {sv.meta > 0 ? `${sv.atingimento_pct.toFixed(1)}%` : 'Sem meta'}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between text-[11px] font-mono">
                                    <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                                      {formatBRL(sv.realizado)}
                                    </span>
                                    <span className="text-slate-400">/</span>
                                    <span className="text-blue-600 dark:text-blue-400 font-semibold">
                                      {formatBRL(sv.meta)}
                                    </span>
                                  </div>
                                  {sv.meta > 0 && (
                                    <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                                      <div
                                        className={clsx('h-full rounded-full', sc.bar)}
                                        style={{ width: `${Math.min(100, Math.max(0, sv.atingimento_pct))}%` }}
                                      />
                                    </div>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Detalhamento opcional por marca (somente quando existir) */}
                    {hasBrands && (
                      <div className="pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
                        <button
                          type="button"
                          onClick={() => toggleExpandMonth(m.mes)}
                          className="w-full flex items-center justify-between text-xs font-bold text-slate-600 dark:text-slate-300 hover:text-emerald-600 dark:hover:text-emerald-400 py-1 cursor-pointer"
                        >
                          <span>
                            {isExpanded ? 'Ocultar Marcas' : 'Ver Marcas'} ({m.marcas.length})
                          </span>
                          {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                        </button>

                        {isExpanded && (
                          <div className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1">
                            {m.marcas.map((item, idx) => {
                              const bc = getAttainmentClasses(item.atingimento_pct);
                              return (
                                <div
                                  key={`${item.marca}-${idx}`}
                                  className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-700/70 p-2.5 flex flex-col gap-1.5"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                                      {item.marca}
                                    </span>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <span className={clsx('text-[10px] font-black', bc.text)}>
                                        {item.atingimento_pct.toFixed(1)}%
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => openProductsModal(m.mes, item)}
                                        className="p-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-emerald-500/15 hover:text-emerald-600 transition-colors cursor-pointer"
                                        title="Ver produtos vendidos nesta marca"
                                      >
                                        <Search size={12} />
                                      </button>
                                    </div>
                                  </div>
                                  <div className="flex items-center justify-between text-[11px] font-mono">
                                    <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                                      {formatBRL(item.realizado)}
                                    </span>
                                    <span className="text-slate-400">/</span>
                                    <span className="text-blue-600 dark:text-blue-400 font-semibold">
                                      {formatBRL(item.meta)}
                                    </span>
                                  </div>
                                  <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                                    <div
                                      className={clsx('h-full rounded-full', bc.bar)}
                                      style={{ width: `${Math.min(100, Math.max(0, item.atingimento_pct))}%` }}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Rodapé Consolidado */}
        {visibleMonths.length > 0 && !loadingDetails && (
          <div className="px-5 py-4 border-t border-slate-200/80 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                {isAllSellers ? 'Consolidado Geral' : 'Consolidado do Vendedor'} ({visibleMonths.length} {visibleMonths.length === 1 ? 'mês' : 'meses'})
              </span>
              {consolidated.meta > 0 ? (
                <span className={clsx('px-2.5 py-0.5 rounded-full text-xs font-black border', consolidatedColors.badge)}>
                  {consolidated.pct.toFixed(1)}%
                </span>
              ) : (
                <span className="px-2.5 py-0.5 rounded-full text-xs font-bold border bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700">
                  Sem meta
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <div>
                <span className="text-slate-400 font-bold uppercase mr-1.5">Realizado:</span>
                <span className="font-mono font-black text-emerald-600 dark:text-emerald-400">
                  {formatBRL(consolidated.realizado)}
                </span>
              </div>
              <div>
                <span className="text-slate-400 font-bold uppercase mr-1.5">Meta:</span>
                <span className="font-mono font-black text-blue-600 dark:text-blue-400">
                  {formatBRL(consolidated.meta)}
                </span>
              </div>
              {consolidated.meta > 0 && (
                <div>
                  <span className="text-slate-400 font-bold uppercase mr-1.5">Diferença:</span>
                  <span
                    className={clsx(
                      'font-mono font-black',
                      consolidated.diferenca >= 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-red-600 dark:text-red-400'
                    )}
                  >
                    {consolidated.diferenca >= 0 ? '+' : ''}
                    {formatBRL(consolidated.diferenca)}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Modal: Produtos da Marca */}
      {productModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onClick={() => setProductModal((prev) => ({ ...prev, open: false }))}
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50 dark:bg-slate-800/50">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                  <Package size={18} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-extrabold text-slate-900 dark:text-white truncate">
                    Produtos da Marca — {productModal.brandName}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {productModal.vendedorNome} • {MONTH_NAMES[productModal.mes - 1]}/{productModal.ano}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setProductModal((prev) => ({ ...prev, open: false }))}
                className="p-1.5 rounded-xl text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {loadingModalProducts ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-slate-500">
                  <Loader2 size={24} className="animate-spin text-emerald-500" />
                  <span className="text-xs font-semibold">Carregando produtos vendidos...</span>
                </div>
              ) : modalProducts.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-500">
                  Nenhum produto faturado encontrado para este recorte no mês selecionado.
                </div>
              ) : (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] font-black uppercase tracking-wider text-slate-400">
                      <th className="py-2 pr-3">Produto</th>
                      <th className="py-2 px-3 text-right">Qtd</th>
                      <th className="py-2 pl-3 text-right">Valor Líquido</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {modalProducts.map((p, idx) => (
                      <tr key={`${p.codigo || idx}-${idx}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2.5 pr-3">
                          <div className="font-semibold text-slate-800 dark:text-slate-100">{p.nome}</div>
                          {p.codigo && (
                            <span className="text-[10px] text-slate-400 font-mono">Cód: {p.codigo}</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-700 dark:text-slate-300">
                          {formatNum(p.quantidade)}
                        </td>
                        <td className="py-2.5 pl-3 text-right font-mono font-extrabold text-emerald-600 dark:text-emerald-400">
                          {formatBRL(p.total_vendido)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {modalProducts.length > 0 && (
              <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 flex items-center justify-between text-xs font-bold">
                <span className="text-slate-500">{modalProducts.length} produto(s)</span>
                <span className="font-mono text-emerald-600 dark:text-emerald-400">
                  Total: {formatBRL(modalProducts.reduce((acc, p) => acc + (Number(p.total_vendido) || 0), 0))}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
