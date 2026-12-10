import { useState, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  Target, Search, ShieldCheck, Calendar, SlidersHorizontal, X,
  ChevronDown, ChevronUp, Users, UserCheck, Package, ArrowUpDown,
  Loader2, AlertTriangle, Settings2, CheckCircle2, Clock, AlertCircle
} from 'lucide-react';
import clsx from 'clsx';
import { BIService } from '../../services/biApi';
import { useAuthStore } from '../../store/authStore';
import { useBranchParam } from '../../contexts/BranchContext';
import { formatBRL, formatNum } from '../../utils/format';
import { MonthlyGoalDetail, MonthlyGoalBrandItem, SellerBrandProductRow } from '../../types/goals.types';

const MONTH_NAMES = [
  'JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO',
  'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'
];

type PeriodWindow = 'current' | 'last3' | 'last6' | 'full_year';
type GoalViewMode = 'vendedores' | 'promotoras';

interface ProductModalState {
  open: boolean;
  vendedorId: number | null;
  vendedorNome: string;
  brandName: string;
  grupoId?: number | null;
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
  const isPromotoraUser = Boolean(user?.is_promotora) && !isMasterOrAdmin;
  const hasSellerRls = Array.isArray(user?.allowedSellers) && user.allowedSellers.length > 0;

  const canSeeSellers = isMasterOrAdmin || permissions.includes('bi_goals') || permissions.includes('bi_goals_seller') || (!permissions.includes('bi_goals_promoter') && !isPromotoraUser);
  const canSeePromoters = isMasterOrAdmin || permissions.includes('bi_goals') || permissions.includes('bi_goals_promoter') || isPromotoraUser;
  const canManageGoals = isMasterOrAdmin || permissions.includes('cadastro_metas');
  const showViewSwitcher = canSeeSellers && canSeePromoters;

  const currentYearNow = new Date().getFullYear();
  const currentMonthNow = new Date().getMonth() + 1;

  // Estados de filtro
  const [viewMode, setViewMode] = useState<GoalViewMode>(() => (canSeeSellers ? 'vendedores' : 'promotoras'));
  const [selectedYear, setSelectedYear] = useState<number>(currentYearNow);
  const [periodWindow, setPeriodWindow] = useState<PeriodWindow>('last3');
  const [oldestFirst, setOldestFirst] = useState<boolean>(false);

  // Filtros de Vendedor / Promotora / Marca
  const [sellerSearch, setSellerSearch] = useState<string>('');
  const [selectedSellerId, setSelectedSellerId] = useState<number | null>(null);
  const [selectedPromotoraId, setSelectedPromotoraId] = useState<number | null>(null);
  const [promoterFilterSellerId, setPromoterFilterSellerId] = useState<string>('todos');
  const [promoterFilterBrand, setPromoterFilterBrand] = useState<string>('todas');

  // UI states
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [productModal, setProductModal] = useState<ProductModalState>({
    open: false,
    vendedorId: null,
    vendedorNome: '',
    brandName: '',
    grupoId: null,
    mes: currentMonthNow,
    ano: currentYearNow,
  });

  useEffect(() => {
    if (viewMode === 'vendedores' && !canSeeSellers && canSeePromoters) {
      setViewMode('promotoras');
    } else if (viewMode === 'promotoras' && !canSeePromoters && canSeeSellers) {
      setViewMode('vendedores');
    }
  }, [viewMode, canSeeSellers, canSeePromoters]);

  // Fechar modal com ESC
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

  // Listas mestras
  const { data: sellersList = [], isLoading: loadingSellers } = useQuery<any[]>({
    queryKey: ['goalsSellers'],
    queryFn: BIService.getSellersList,
    staleTime: 5 * 60_000,
  });

  const { data: promotersList = [], isLoading: loadingPromoters } = useQuery<any[]>({
    queryKey: ['goalsPromoters'],
    queryFn: BIService.getPromotersList,
    enabled: canSeePromoters,
    staleTime: 5 * 60_000,
  });

  const { data: brandsList = [] } = useQuery<any[]>({
    queryKey: ['goalsBrands', 'dedup'],
    queryFn: () => BIService.getBrandsList(),
    enabled: viewMode === 'promotoras',
    staleTime: 5 * 60_000,
  });

  // Deduplica lista de marcas A–Z para o filtro cruzado de promotoras
  const sortedBrands = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const b of brandsList) {
      const name = String(b?.nome || '').trim();
      const key = String(b?.normalized || name.toUpperCase());
      if (name && !seen.has(key)) {
        seen.add(key);
        list.push(name);
      }
    }
    return list.sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [brandsList]);

  // Filtra vendedores pelo termo de busca
  const filteredSellers = useMemo(() => {
    const q = sellerSearch.trim().toLowerCase();
    if (!q) return sellersList;
    return sellersList.filter((s) => String(s.nome || '').toLowerCase().includes(q));
  }, [sellersList, sellerSearch]);

  // Seleciona vendedor inicial automaticamente
  useEffect(() => {
    if (sellersList.length === 0) return;
    if (hasSellerRls && user?.allowedSellers?.length) {
      const allowedFirst = sellersList.find((s) => user.allowedSellers!.map(Number).includes(Number(s.id)));
      if (allowedFirst && selectedSellerId !== Number(allowedFirst.id)) {
        setSelectedSellerId(Number(allowedFirst.id));
        return;
      }
    }
    if (selectedSellerId === null || !sellersList.some((s) => Number(s.id) === selectedSellerId)) {
      setSelectedSellerId(Number(sellersList[0].id));
    }
  }, [sellersList, hasSellerRls, user?.allowedSellers, selectedSellerId]);

  // Seleciona promotora inicial automaticamente
  useEffect(() => {
    if (promotersList.length === 0) return;
    if (isPromotoraUser && user?.id) {
      setSelectedPromotoraId(Number(user.id));
      return;
    }
    if (selectedPromotoraId === null || !promotersList.some((p) => Number(p.id) === selectedPromotoraId)) {
      setSelectedPromotoraId(Number(promotersList[0].id));
    }
  }, [promotersList, isPromotoraUser, user?.id, selectedPromotoraId]);

  // Query dos detalhes mensais (12 meses do ano selecionado)
  const {
    data: sellerMonthlyData = [],
    isLoading: loadingSellerDetails,
    isError: errorSellerDetails,
  } = useQuery<MonthlyGoalDetail[]>({
    queryKey: ['seller-goals-details', selectedSellerId, selectedYear, deptoId],
    queryFn: () => BIService.getSellerGoalsDetails(selectedSellerId!, selectedYear, deptoId),
    enabled: viewMode === 'vendedores' && selectedSellerId !== null,
  });

  const {
    data: promoterMonthlyData = [],
    isLoading: loadingPromoterDetails,
    isError: errorPromoterDetails,
  } = useQuery<MonthlyGoalDetail[]>({
    queryKey: ['promotora-goals-details', selectedPromotoraId, selectedYear, promoterFilterSellerId, promoterFilterBrand, deptoId],
    queryFn: () =>
      BIService.getPromotoraGoalsDetails(selectedPromotoraId!, selectedYear, {
        vendedor_id: promoterFilterSellerId !== 'todos' ? Number(promoterFilterSellerId) : undefined,
        marca_nome: promoterFilterBrand !== 'todas' ? promoterFilterBrand : undefined,
        depto_id: deptoId,
      }),
    enabled: viewMode === 'promotoras' && selectedPromotoraId !== null,
  });

  // Query do modal Produtos da Marca
  const {
    data: modalProducts = [],
    isLoading: loadingModalProducts,
    isError: errorModalProducts,
  } = useQuery<SellerBrandProductRow[]>({
    queryKey: ['seller-brand-products', productModal.vendedorId, productModal.brandName, productModal.grupoId, productModal.mes, productModal.ano],
    queryFn: () =>
      BIService.getSellerBrandProducts(
        productModal.vendedorId,
        productModal.brandName,
        productModal.mes,
        productModal.ano,
        productModal.grupoId
      ),
    enabled: productModal.open && Boolean(productModal.brandName || productModal.grupoId),
  });

  const activeMonthlyRaw = viewMode === 'vendedores' ? sellerMonthlyData : promoterMonthlyData;
  const isLoadingActive = viewMode === 'vendedores' ? (loadingSellers || loadingSellerDetails) : (loadingPromoters || loadingPromoterDetails);
  const isErrorActive = viewMode === 'vendedores' ? errorSellerDetails : errorPromoterDetails;

  // Filtragem de janela temporal + ordenação Antigos Primeiro
  const visibleMonths = useMemo(() => {
    const refMonth = selectedYear === currentYearNow ? currentMonthNow : 12;
    let filtered = activeMonthlyRaw.filter((m) => {
      if (periodWindow === 'current') return m.mes === refMonth;
      if (periodWindow === 'last3') return m.mes <= refMonth && m.mes > refMonth - 3;
      if (periodWindow === 'last6') return m.mes <= refMonth && m.mes > refMonth - 6;
      return true;
    });

    filtered = [...filtered].sort((a, b) => (oldestFirst ? a.mes - b.mes : b.mes - a.mes));
    return filtered;
  }, [activeMonthlyRaw, periodWindow, selectedYear, currentYearNow, currentMonthNow, oldestFirst]);

  // Totais consolidados do rodapé do bloco
  const consolidated = useMemo(() => {
    const realizadoTotal = visibleMonths.reduce((acc, m) => acc + (m.realizado || 0), 0);
    const metaTotal = visibleMonths.reduce((acc, m) => acc + (m.meta || 0), 0);
    const atingimentoPct = metaTotal > 0 ? Math.round((realizadoTotal / metaTotal) * 1000) / 10 : 0;
    return { realizadoTotal, metaTotal, atingimentoPct };
  }, [visibleMonths]);

  const activeEntityName = useMemo(() => {
    if (viewMode === 'vendedores') {
      return sellersList.find((s) => Number(s.id) === selectedSellerId)?.nome || 'Vendedor';
    }
    return promotersList.find((p) => Number(p.id) === selectedPromotoraId)?.nome || 'Promotora';
  }, [viewMode, sellersList, promotersList, selectedSellerId, selectedPromotoraId]);

  const toggleExpandMonth = (key: string) => {
    setExpandedMonths((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const openBrandProductsModal = (brandItem: MonthlyGoalBrandItem, mes: number, ano: number) => {
    const targetVendedorId =
      viewMode === 'vendedores'
        ? selectedSellerId
        : promoterFilterSellerId !== 'todos'
          ? Number(promoterFilterSellerId)
          : null;

    setProductModal({
      open: true,
      vendedorId: targetVendedorId,
      vendedorNome: activeEntityName,
      brandName: brandItem.marca,
      grupoId: brandItem.tipo === 'grupo' ? brandItem.grupo_id : null,
      mes,
      ano,
    });
  };

  const yearsOptions = [currentYearNow - 2, currentYearNow - 1, currentYearNow, currentYearNow + 1];

  const renderFiltersContent = (isMobileDrawer = false) => (
    <div className={clsx('flex flex-col gap-3', !isMobileDrawer && 'lg:flex-row lg:flex-wrap lg:items-end')}>
      {/* Seletor Visão: Vendedores | Promotoras (ocultado se só houver 1 permissão) */}
      {showViewSwitcher && (
        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
            Visão
          </label>
          <div className="inline-flex bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700 w-full sm:w-auto">
            <button
              type="button"
              onClick={() => setViewMode('vendedores')}
              className={clsx(
                'flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer',
                viewMode === 'vendedores'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              )}
            >
              <Users size={13} className="text-blue-600 dark:text-blue-400" />
              <span>Vendedores</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('promotoras')}
              className={clsx(
                'flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer',
                viewMode === 'promotoras'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              )}
            >
              <UserCheck size={13} className="text-emerald-600 dark:text-emerald-400" />
              <span>Promotoras</span>
            </button>
          </div>
        </div>
      )}

      {/* Vendedores: Busca + Seletor (travado com badge Isolado RLS se allowedSellers) */}
      {viewMode === 'vendedores' ? (
        <div className={clsx('flex flex-col sm:flex-row gap-2.5 flex-1 min-w-[240px]', isMobileDrawer && 'w-full')}>
          {!hasSellerRls && (
            <div className="space-y-1 flex-1 min-w-[160px]">
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                Buscar Vendedor
              </label>
              <div className="relative">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={sellerSearch}
                  onChange={(e) => setSellerSearch(e.target.value)}
                  placeholder="Filtrar nome..."
                  className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-medium text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>
          )}

          <div className="space-y-1 flex-1 min-w-[190px]">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Vendedor
              </label>
              {hasSellerRls && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 text-[9px] font-extrabold uppercase">
                  <ShieldCheck size={10} /> Isolado RLS
                </span>
              )}
            </div>
            <select
              value={selectedSellerId ?? ''}
              disabled={hasSellerRls && sellersList.length <= 1}
              onChange={(e) => setSelectedSellerId(e.target.value ? Number(e.target.value) : null)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 cursor-pointer disabled:opacity-75 disabled:cursor-not-allowed"
            >
              {filteredSellers.length === 0 ? (
                <option value="">Nenhum vendedor encontrado</option>
              ) : (
                filteredSellers.map((s) => (
                  <option key={s.id} value={s.id}>{s.nome}</option>
                ))
              )}
            </select>
          </div>
        </div>
      ) : (
        /* Promotoras: Selecionar Promotora + Filtros Extras (Vendedor + Marca deduplicada A-Z) */
        <div className={clsx('flex flex-col sm:flex-row flex-wrap gap-2.5 flex-1', isMobileDrawer && 'w-full')}>
          <div className="space-y-1 flex-1 min-w-[170px]">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Promotora
              </label>
              {isPromotoraUser && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 text-[9px] font-extrabold uppercase">
                  <ShieldCheck size={10} /> Isolado RLS
                </span>
              )}
            </div>
            <select
              value={selectedPromotoraId ?? ''}
              disabled={isPromotoraUser}
              onChange={(e) => setSelectedPromotoraId(e.target.value ? Number(e.target.value) : null)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-emerald-500 cursor-pointer disabled:opacity-75 disabled:cursor-not-allowed"
            >
              {promotersList.length === 0 ? (
                <option value="">Nenhuma promotora cadastrada</option>
              ) : (
                promotersList.map((p) => (
                  <option key={p.id} value={p.id}>{p.nome}</option>
                ))
              )}
            </select>
          </div>

          <div className="space-y-1 flex-1 min-w-[155px]">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
              Filtrar por Vendedor
            </label>
            <select
              value={promoterFilterSellerId}
              onChange={(e) => setPromoterFilterSellerId(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 cursor-pointer"
            >
              <option value="todos">Todos os Vendedores</option>
              {sellersList.map((s) => (
                <option key={s.id} value={String(s.id)}>{s.nome}</option>
              ))}
            </select>
          </div>

          <div className="space-y-1 flex-1 min-w-[155px]">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
              Filtrar por Marca
            </label>
            <select
              value={promoterFilterBrand}
              onChange={(e) => setPromoterFilterBrand(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 cursor-pointer"
            >
              <option value="todas">Todas as Marcas</option>
              {sortedBrands.map((brand) => (
                <option key={brand} value={brand}>{brand}</option>
              ))}
            </select>
          </div>
        </div>
      )}

      {/* Ano Base */}
      <div className="space-y-1 min-w-[100px]">
        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
          Ano Base
        </label>
        <div className="relative">
          <Calendar size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <select
            value={selectedYear}
            onChange={(e) => setSelectedYear(Number(e.target.value))}
            className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold font-mono text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 cursor-pointer"
          >
            {yearsOptions.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Período */}
      <div className="space-y-1 min-w-[150px]">
        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
          Período
        </label>
        <select
          value={periodWindow}
          onChange={(e) => setPeriodWindow(e.target.value as PeriodWindow)}
          className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 cursor-pointer"
        >
          <option value="current">Mês Atual</option>
          <option value="last3">Últimos 3 Meses</option>
          <option value="last6">Últimos 6 Meses</option>
          <option value="full_year">Ano Completo</option>
        </select>
      </div>

      {/* Checkbox Antigos Primeiro */}
      <label className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer select-none h-[34px]">
        <input
          type="checkbox"
          checked={oldestFirst}
          onChange={(e) => setOldestFirst(e.target.checked)}
          className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
        />
        <ArrowUpDown size={13} className="text-slate-400" />
        <span className="whitespace-nowrap">Antigos Primeiro</span>
      </label>
    </div>
  );

  return (
    <div className="space-y-4 pb-10 animate-in fade-in duration-300 min-w-0">
      {/* Cabeçalho + Ação Mobile Drawer / Cadastro de Metas */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
            <Target size={20} />
          </div>
          <div>
            <h2 className="text-sm sm:text-base font-black text-slate-900 dark:text-white uppercase tracking-wide">
              Acompanhamento de Metas — {viewMode === 'vendedores' ? 'Vendedores' : 'Promotoras'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Performance mensal detalhada por marca/grupo com drill-down de produtos vendidos e paridade fiscal.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-end sm:self-center">
          <button
            type="button"
            onClick={() => setMobileDrawerOpen(true)}
            className="lg:hidden inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <SlidersHorizontal size={14} className="text-blue-600" />
            <span>Filtros</span>
          </button>

          {canManageGoals && (
            <button
              type="button"
              onClick={() => navigate('/bi/goals/manage')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
            >
              <Settings2 size={14} />
              <span>Cadastro de Metas</span>
            </button>
          )}
        </div>
      </div>

      {/* Barra de Filtros Desktop */}
      <div className="hidden lg:block bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-xs">
        {renderFiltersContent(false)}
      </div>

      {/* Drawer Mobile de Filtros */}
      {mobileDrawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex justify-end">
          <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs" onClick={() => setMobileDrawerOpen(false)} />
          <div className="relative w-full max-w-sm bg-white dark:bg-slate-900 h-full shadow-2xl p-5 flex flex-col z-10 overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3 mb-4">
              <div className="flex items-center gap-2 font-bold text-sm text-slate-900 dark:text-white">
                <SlidersHorizontal size={16} className="text-blue-600" />
                <span>Filtros de Metas</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="flex-1">{renderFiltersContent(true)}</div>
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              className="mt-5 w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-xs cursor-pointer"
            >
              Aplicar Filtros
            </button>
          </div>
        </div>
      )}

      {/* Bloco Principal do Vendedor / Promotora */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl shadow-xs overflow-hidden">
        {/* Header da Entidade */}
        <div className="px-5 py-4 border-b border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
            <h3 className="text-sm sm:text-base font-black text-slate-900 dark:text-white uppercase tracking-tight">
              {activeEntityName}
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-500/10 text-blue-700 dark:text-blue-300 border border-blue-500/20">
              {selectedYear}
            </span>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 font-medium">
            {visibleMonths.length} {visibleMonths.length === 1 ? 'mês exibido' : 'meses exibidos'}
          </div>
        </div>

        {/* Conteúdo: Grade de Cards Mensais (1 / 2 / 3 colunas) */}
        <div className="p-4 sm:p-5">
          {isLoadingActive ? (
            <div className="py-14 flex flex-col items-center justify-center gap-3 text-slate-500">
              <Loader2 size={28} className="animate-spin text-emerald-600" />
              <span className="text-xs font-semibold">Apurando metas e faturamento real...</span>
            </div>
          ) : isErrorActive ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2 text-red-600 dark:text-red-400 text-xs font-semibold">
              <AlertTriangle size={24} />
              <span>Não foi possível carregar os dados de metas para este recorte.</span>
            </div>
          ) : (viewMode === 'promotoras' && promotersList.length === 0) ? (
            <div className="py-12 text-center text-xs sm:text-sm text-slate-500 dark:text-slate-400 space-y-2">
              <UserCheck size={28} className="mx-auto text-slate-300 dark:text-slate-600" />
              <p className="font-semibold">Nenhuma promotora ativa cadastrada.</p>
              <p className="text-xs">Vá em <strong>Usuários → Ações → Definir Promotora</strong> e cadastre as metas em <strong>Cadastro de Metas</strong>.</p>
            </div>
          ) : visibleMonths.length === 0 ? (
            <div className="py-12 text-center text-xs sm:text-sm text-slate-500">
              Nenhum dado disponível para o período selecionado.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {visibleMonths.map((item) => {
                const monthKey = `${item.ano}-${item.mes}`;
                const isExpanded = Boolean(expandedMonths[monthKey]);
                const pct = item.atingimento_pct || 0;
                const colors = getAttainmentClasses(pct);

                return (
                  <div
                    key={monthKey}
                    className="border border-slate-200/90 dark:border-slate-800 rounded-2xl bg-white dark:bg-slate-950/40 shadow-[0_2px_10px_rgba(15,23,42,0.03)] flex flex-col overflow-hidden transition-all hover:border-slate-300 dark:hover:border-slate-700"
                  >
                    {/* Cabeçalho MÊS + ANO */}
                    <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200/70 dark:border-slate-800 flex items-center justify-between gap-2">
                      <span className="text-xs font-black tracking-wider text-slate-800 dark:text-slate-100 uppercase">
                        {MONTH_NAMES[item.mes - 1]} {item.ano}
                      </span>
                      <span className={clsx('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-black border font-mono', colors.badge)}>
                        {pct >= 100 ? <CheckCircle2 size={11} /> : pct >= 50 ? <Clock size={11} /> : <AlertCircle size={11} />}
                        {pct.toFixed(1)}%
                      </span>
                    </div>

                    {/* Boxes Realizado (esmeralda) & Meta (azul) */}
                    <div className="p-4 space-y-3 flex-1">
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="rounded-xl p-2.5 border border-emerald-500/35 bg-emerald-500/5 dark:bg-emerald-500/10">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 block">
                            Realizado
                          </span>
                          <span className="text-sm font-black font-mono text-slate-900 dark:text-white mt-0.5 block truncate" title={formatBRL(item.realizado)}>
                            {formatBRL(item.realizado)}
                          </span>
                        </div>

                        <div className="rounded-xl p-2.5 border border-blue-500/35 bg-blue-500/5 dark:bg-blue-500/10">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-blue-700 dark:text-blue-400 block">
                            Meta
                          </span>
                          <span className="text-sm font-black font-mono text-slate-900 dark:text-white mt-0.5 block truncate" title={formatBRL(item.meta)}>
                            {formatBRL(item.meta)}
                          </span>
                        </div>
                      </div>

                      {/* Barra de Atingimento */}
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px] font-bold text-slate-500 dark:text-slate-400">
                          <span>Atingimento</span>
                          <span className={clsx('font-mono', colors.text)}>
                            {item.meta > 0
                              ? item.realizado >= item.meta
                                ? `+${formatBRL(item.realizado - item.meta)}`
                                : `Falta ${formatBRL(item.meta - item.realizado)}`
                              : 'Sem meta definida'}
                          </span>
                        </div>
                        <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                          <div
                            className={clsx('h-full rounded-full transition-all duration-500', colors.bar)}
                            style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                          />
                        </div>
                      </div>

                      {/* Botão Ver Marcas / Ocultar Marcas */}
                      {item.marcas && item.marcas.length > 0 && (
                        <div className="pt-1">
                          <button
                            type="button"
                            onClick={() => toggleExpandMonth(monthKey)}
                            className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl bg-slate-100/90 hover:bg-slate-200/80 dark:bg-slate-800/80 dark:hover:bg-slate-700/80 text-[11px] font-bold text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                          >
                            <span>
                              {isExpanded ? 'Ocultar Marcas' : `Ver Marcas (${item.marcas.length})`}
                            </span>
                            {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                          </button>

                          {isExpanded && (
                            <div className="mt-2.5 space-y-2 border-t border-slate-100 dark:border-slate-800 pt-2.5">
                              {item.marcas.map((brand, bIdx) => {
                                const bColors = getAttainmentClasses(brand.atingimento_pct || 0);
                                return (
                                  <div
                                    key={`${brand.marca}-${bIdx}`}
                                    className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 space-y-1.5"
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <div className="min-w-0 flex items-center gap-1.5">
                                        {brand.tipo === 'grupo' && (
                                          <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 text-[9px] font-extrabold uppercase shrink-0">
                                            Grupo
                                          </span>
                                        )}
                                        <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate" title={brand.marca}>
                                          {brand.marca}
                                        </span>
                                      </div>

                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <span className={clsx('text-[10px] font-black font-mono px-1.5 py-0.5 rounded border', bColors.badge)}>
                                          {(brand.atingimento_pct || 0).toFixed(1)}%
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => openBrandProductsModal(brand, item.mes, item.ano)}
                                          className="p-1 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400 border border-blue-500/20 transition-colors cursor-pointer"
                                          title={`Ver produtos vendidos de ${brand.marca}`}
                                          aria-label={`Ver produtos de ${brand.marca}`}
                                        >
                                          <Search size={12} />
                                        </button>
                                      </div>
                                    </div>

                                    <div className="w-full h-1.5 rounded-full bg-slate-200/70 dark:bg-slate-800 overflow-hidden">
                                      <div
                                        className={clsx('h-full rounded-full', bColors.bar)}
                                        style={{ width: `${Math.min(100, Math.max(0, brand.atingimento_pct || 0))}%` }}
                                      />
                                    </div>

                                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 dark:text-slate-400">
                                      <span>Real: <strong className="text-emerald-600 dark:text-emerald-400">{formatBRL(brand.realizado)}</strong></span>
                                      <span>Meta: <strong className="text-blue-600 dark:text-blue-400">{formatBRL(brand.meta)}</strong></span>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Rodapé Consolidado do Bloco */}
        {visibleMonths.length > 0 && !isLoadingActive && (
          <div className="px-5 py-4 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-200/80 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="flex flex-col">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Realizado Total (Meses Visíveis)
              </span>
              <span className="text-base sm:text-lg font-black font-mono text-emerald-600 dark:text-emerald-400">
                {formatBRL(consolidated.realizadoTotal)}
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Meta Total (Meses Visíveis)
              </span>
              <span className="text-base sm:text-lg font-black font-mono text-blue-600 dark:text-blue-400">
                {formatBRL(consolidated.metaTotal)}
              </span>
            </div>
            <div className="flex flex-col sm:items-end">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Atingimento Consolidado
              </span>
              <span className={clsx('text-base sm:text-lg font-black font-mono', getAttainmentClasses(consolidated.atingimentoPct).text)}>
                {consolidated.atingimentoPct.toFixed(1)}%
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Modal Drill-down: Produtos da Marca */}
      {productModal.open && (
        <div
          className="fixed inset-0 z-[2000] bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setProductModal((prev) => ({ ...prev, open: false }))}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden animate-in fade-in duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                  <Package size={18} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm sm:text-base font-black text-slate-900 dark:text-white truncate">
                    Produtos da Marca: {productModal.brandName}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {productModal.vendedorNome} • {MONTH_NAMES[productModal.mes - 1]} / {productModal.ano}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setProductModal((prev) => ({ ...prev, open: false }))}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                aria-label="Fechar modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5">
              {loadingModalProducts ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-slate-500 text-xs">
                  <Loader2 size={24} className="animate-spin text-blue-600" />
                  <span>Carregando produtos vendidos...</span>
                </div>
              ) : errorModalProducts ? (
                <div className="py-10 text-center text-xs text-red-500 font-semibold">
                  Erro ao carregar produtos vendidos para esta marca.
                </div>
              ) : modalProducts.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  Nenhum produto faturado encontrado para esta marca/vendedor neste mês.
                </div>
              ) : (
                <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700 text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 px-3">Código</th>
                        <th className="py-2.5 px-3">Produto</th>
                        <th className="py-2.5 px-3 text-right">Qtd</th>
                        <th className="py-2.5 px-3 text-right">Total Vendido</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800">
                      {modalProducts.map((p, idx) => (
                        <tr key={`${p.codigo}-${idx}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                          <td className="py-2 px-3 font-mono font-semibold text-slate-500 dark:text-slate-400">
                            {p.codigo}
                          </td>
                          <td className="py-2 px-3 font-semibold text-slate-800 dark:text-slate-100">
                            {p.nome}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-slate-700 dark:text-slate-300">
                            {formatNum(p.quantidade)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-black text-emerald-600 dark:text-emerald-400">
                            {formatBRL(p.total_vendido)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between text-xs">
              <span className="text-slate-500 dark:text-slate-400">
                {modalProducts.length} produto(s) • Total:{' '}
                <strong className="font-mono text-emerald-600 dark:text-emerald-400">
                  {formatBRL(modalProducts.reduce((acc, p) => acc + (p.total_vendido || 0), 0))}
                </strong>
              </span>
              <button
                type="button"
                onClick={() => setProductModal((prev) => ({ ...prev, open: false }))}
                className="px-3.5 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-800 dark:text-white font-bold cursor-pointer"
              >
                Fechar (Esc)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
