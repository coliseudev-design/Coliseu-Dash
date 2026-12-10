import { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  Save, Trash2, ChevronLeft, ChevronRight, Copy, RotateCcw, Layers,
  HelpCircle, Search, Target, Percent, Store, Users, Tag, ArrowRight,
  SlidersHorizontal, CheckCircle2
} from 'lucide-react';
import { BIService } from '../services/biApi';
import ModalMetasMarca from './ModalMetasMarca';
import BulkReplicateModal from './BulkReplicateModal';
import { formatBRL } from '../utils/format';
import './GerenciadorMetas.css';

interface Goal {
  id: number;
  tipo: string;
  referencia_id: number;
  data_referencia: string;
  valor_meta: number;
  periodo: string;
  nome_referencia: string;
  detalhado_por_marca?: boolean;
}

type EntityTab = 'loja' | 'vendedor' | 'marca';

export default function GerenciadorMetas() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // Filtros de competência, aba e métrica
  const [year, setYear] = useState(new Date().getFullYear());
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [entityType, setEntityType] = useState<EntityTab>('vendedor');
  const [metric, setMetric] = useState<'faturamento' | 'pedidos' | 'ticket'>('faturamento');
  const [searchTerm, setSearchTerm] = useState('');
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Modais
  const [brandModalOpen, setBrandModalOpen] = useState(false);
  const [selectedSellerForBrands, setSelectedSellerForBrands] = useState<{ id: number; nome: string } | null>(null);
  const [replicateModalOpen, setReplicateModalOpen] = useState(false);
  const [replicateMode, setReplicateMode] = useState<'replicate' | 'zero'>('replicate');

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 4500);
  };

  // Listas mestras: Lojas/Filiais, Vendedores e Marcas (opcional)
  const { data: lojasList = [] } = useQuery<any[]>({
    queryKey: ['goalsLojas'],
    queryFn: BIService.getLojasList,
  });

  const { data: sellers = [] } = useQuery<any[]>({
    queryKey: ['goalsSellers'],
    queryFn: BIService.getSellersList,
  });

  const { data: brandsList = [] } = useQuery<any[]>({
    queryKey: ['goalsBrands', month, year],
    queryFn: () => BIService.getBrandsList({ for_association: true, mes: month, ano: year }),
    enabled: entityType === 'marca',
  });

  // Metas da Loja (sempre carregadas para mostrar referência da Meta Geral no topo)
  const { data: lojaGoalsData, isLoading: loadingLojaGoals } = useQuery<{ meta_total_empresa: number; metas: Goal[] }>({
    queryKey: ['goalsList', 'loja', metric, month, year],
    queryFn: () => BIService.getGoalsList({ tipo_entidade: 'loja', metric, month, year }),
  });

  // Metas dos Vendedores (sempre carregadas para mostrar soma dos vendedores no topo)
  const { data: sellerGoalsData, isLoading: loadingSellerGoals } = useQuery<{ meta_total_empresa: number; metas: Goal[] }>({
    queryKey: ['goalsList', 'vendedor', metric, month, year],
    queryFn: () => BIService.getGoalsList({ tipo_entidade: 'vendedor', metric, month, year }),
  });

  // Metas por Marca (carregadas apenas na aba opcional Por Marca)
  const { data: marcaGoalsData, isLoading: loadingMarcaGoals } = useQuery<{ meta_total_empresa: number; metas: Goal[] }>({
    queryKey: ['goalsList', 'marca', metric, month, year],
    queryFn: () => BIService.getGoalsList({ tipo_entidade: 'marca', metric, month, year }),
    enabled: entityType === 'marca',
  });

  const currentGoalsData = entityType === 'loja'
    ? lojaGoalsData
    : entityType === 'vendedor'
      ? sellerGoalsData
      : marcaGoalsData;

  const isLoading = entityType === 'loja'
    ? loadingLojaGoals
    : entityType === 'vendedor'
      ? loadingSellerGoals
      : loadingMarcaGoals;

  const goalsList = currentGoalsData?.metas || [];

  // Valores editáveis no grid atual
  const [localValues, setLocalValues] = useState<Record<number, string>>({});

  useEffect(() => {
    const map: Record<number, string> = {};
    goalsList.forEach((g) => {
      map[g.referencia_id] = g.valor_meta > 0 ? g.valor_meta.toString() : '';
    });

    const list = entityType === 'loja'
      ? lojasList
      : entityType === 'vendedor'
        ? sellers
        : brandsList;

    list.forEach((item) => {
      const refId = item.id_firebird || item.id;
      if (map[refId] === undefined) {
        map[refId] = '';
      }
    });

    setLocalValues(map);
  }, [currentGoalsData, entityType, lojasList, sellers, brandsList]);

  const invalidateAllGoalsCaches = () => {
    queryClient.invalidateQueries({ queryKey: ['goalsList'] });
    queryClient.invalidateQueries({ queryKey: ['bi', 'goals'] });
    queryClient.invalidateQueries({ queryKey: ['goals-summary'] });
    queryClient.invalidateQueries({ queryKey: ['seller-goals-details'] });
    queryClient.invalidateQueries({ queryKey: ['/bi/goals/summary'] });
    queryClient.invalidateQueries({ queryKey: ['/estatisticas/overview'] });
  };

  // Mutations
  const saveBatchMutation = useMutation({
    mutationFn: BIService.batchUpsertGoals,
    onSuccess: () => {
      invalidateAllGoalsCaches();
      showToast('Metas salvas com sucesso! Os painéis já foram atualizados.');
    },
    onError: (err: any) => {
      alert(`Erro ao salvar metas: ${err.response?.data?.error || err.message}`);
    },
  });

  const saveSingleSellerGoalMutation = useMutation({
    mutationFn: BIService.saveSellerGoal,
    onSuccess: () => {
      invalidateAllGoalsCaches();
      setBrandModalOpen(false);
      setSelectedSellerForBrands(null);
      showToast('Detalhamento por marca salvo com sucesso!');
    },
    onError: (err: any) => {
      alert(`Erro ao salvar detalhamento: ${err.response?.data?.error || err.message}`);
    },
  });

  const deleteGoalMutation = useMutation({
    mutationFn: BIService.deleteGoal,
    onSuccess: () => {
      invalidateAllGoalsCaches();
      showToast('Meta removida com sucesso.');
    },
    onError: (err: any) => {
      alert(`Erro ao excluir meta: ${err.response?.data?.error || err.message}`);
    },
  });

  const bulkReplicateMutation = useMutation({
    mutationFn: BIService.bulkReplicateGoals,
    onSuccess: (data: any) => {
      invalidateAllGoalsCaches();
      setReplicateModalOpen(false);
      showToast(data.message || 'Metas replicadas com sucesso!');
    },
    onError: (err: any) => {
      alert(`Erro na replicação: ${err.response?.data?.error || err.message}`);
    },
  });

  const zeroGoalsMutation = useMutation({
    mutationFn: BIService.zeroGoals,
    onSuccess: (data: any) => {
      invalidateAllGoalsCaches();
      setReplicateModalOpen(false);
      showToast(data.message || 'Metas zeradas com sucesso!');
    },
    onError: (err: any) => {
      alert(`Erro ao zerar: ${err.response?.data?.error || err.message}`);
    },
  });

  const copyBrandsMutation = useMutation({
    mutationFn: async (payload: { vendedor_id: number; mes: number; ano: number }) => {
      return BIService.copyBrandsNextMonth({ ...payload, tipo_meta: metric });
    },
    onSuccess: (data: any) => {
      invalidateAllGoalsCaches();
      showToast(data.message || 'Metas copiadas para o próximo mês!');
    },
    onError: (err: any) => {
      alert(`Erro ao copiar metas: ${err.response?.data?.error || err.message}`);
    },
  });

  const handleValueChange = (refId: number, val: string) => {
    setLocalValues((prev) => ({
      ...prev,
      [refId]: val,
    }));
  };

  const getEntitiesList = () => {
    if (entityType === 'loja') {
      return lojasList.map((l) => ({ id: Number(l.id_firebird || l.id), nome: l.nome }));
    }
    if (entityType === 'vendedor') {
      return sellers.map((s) => ({ id: Number(s.id_firebird || s.id), nome: s.nome }));
    }
    return brandsList.map((b) => ({ id: Number(b.id_firebird || b.id), nome: b.nome }));
  };

  const handleSaveGrid = () => {
    const entities = getEntitiesList();
    const items: { referencia_id: number; valor: number }[] = [];

    entities.forEach((ent) => {
      const raw = localValues[ent.id];
      if (raw === '' || raw === undefined) return;
      const val = parseFloat(String(raw).replace(',', '.'));
      if (!isNaN(val) && val >= 0) {
        items.push({ referencia_id: ent.id, valor: val });
      }
    });

    if (items.length === 0) {
      alert('Digite pelo menos um valor de meta antes de salvar.');
      return;
    }

    const dateRef = `${year}-${String(month).padStart(2, '0')}-01`;
    saveBatchMutation.mutate({
      tipo_meta: metric,
      tipo_entidade: entityType,
      data_referencia: dateRef,
      periodo: 'mensal',
      metas: items,
    });
  };

  const handleDeleteGoal = (goalId: number) => {
    if (window.confirm('Tem certeza que deseja remover esta meta?')) {
      deleteGoalMutation.mutate(goalId);
    }
  };

  const handleSaveBrandsDetail = (sellerId: number, total: number, metasPorMarca: any[]) => {
    saveSingleSellerGoalMutation.mutate({
      vendedor_id: sellerId,
      mes: month,
      ano: year,
      valor_meta_total: total,
      metas_por_marca: metasPorMarca,
      tipo_meta: metric,
    });
  };

  const handleCopyBrandsNextMonth = (vendedorId: number, nome: string) => {
    const nextM = month === 12 ? 1 : month + 1;
    const nextY = month === 12 ? year + 1 : year;
    if (window.confirm(`Deseja copiar as metas detalhadas de ${nome} para ${String(nextM).padStart(2, '0')}/${nextY}?`)) {
      copyBrandsMutation.mutate({ vendedor_id: vendedorId, mes: month, ano: year });
    }
  };

  const handlePrevMonth = () => {
    if (month === 1) {
      setMonth(12);
      setYear((y) => y - 1);
    } else {
      setMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (month === 12) {
      setMonth(1);
      setYear((y) => y + 1);
    } else {
      setMonth((m) => m + 1);
    }
  };

  // Cálculos de resumo em tempo real
  const entities = useMemo(() => getEntitiesList(), [entityType, lojasList, sellers, brandsList]);

  const mergedRows = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return entities
      .filter((ent) => !q || String(ent.nome || '').toLowerCase().includes(q))
      .map((ent) => {
        const existing = goalsList.find((g) => Number(g.referencia_id) === Number(ent.id));
        const valStr = localValues[ent.id] !== undefined
          ? localValues[ent.id]
          : (existing && existing.valor_meta > 0 ? existing.valor_meta.toString() : '');
        return {
          id: ent.id,
          nome: ent.nome,
          goal_id: existing?.id,
          detalhado: Boolean(existing?.detalhado_por_marca),
          valor: valStr,
        };
      });
  }, [entities, searchTerm, goalsList, localValues]);

  // Totais consolidados (Loja vs Soma Vendedores)
  const metaLojaTotal = useMemo(() => {
    if (entityType === 'loja') {
      return entities.reduce((acc, ent) => acc + (parseFloat(localValues[ent.id] || '0') || 0), 0);
    }
    return (lojaGoalsData?.metas || []).reduce((acc, m) => acc + (Number(m.valor_meta) || 0), 0);
  }, [entityType, entities, localValues, lojaGoalsData]);

  const somaVendedoresTotal = useMemo(() => {
    if (entityType === 'vendedor') {
      return entities.reduce((acc, ent) => acc + (parseFloat(localValues[ent.id] || '0') || 0), 0);
    }
    return (sellerGoalsData?.metas || []).reduce((acc, m) => acc + (Number(m.valor_meta) || 0), 0);
  }, [entityType, entities, localValues, sellerGoalsData]);

  const filledCount = useMemo(
    () => entities.filter((ent) => (parseFloat(localValues[ent.id] || '0') || 0) > 0).length,
    [entities, localValues]
  );
  const fillPercentage = entities.length > 0 ? Math.round((filledCount / entities.length) * 100) : 0;

  // Ferramentas de preenchimento rápido (para Vendedores)
  const handleDistributeStoreGoal = () => {
    if (entities.length === 0) return;
    const defaultTotal = metaLojaTotal > 0 ? metaLojaTotal.toFixed(2) : '';
    const totalInput = window.prompt(
      'Digite o valor total para dividir igualmente entre todos os vendedores:',
      defaultTotal
    );
    if (totalInput === null) return;
    const totalVal = parseFloat(totalInput.replace(',', '.'));
    if (isNaN(totalVal) || totalVal <= 0) {
      alert('Digite um valor numérico válido maior que zero.');
      return;
    }
    const equalShare = (totalVal / entities.length).toFixed(2);
    const next: Record<number, string> = { ...localValues };
    entities.forEach((ent) => {
      next[ent.id] = equalShare;
    });
    setLocalValues(next);
    showToast(`Dividido em ${entities.length} parcelas de ${formatBRL(parseFloat(equalShare))}. Clique em "Salvar Metas" para confirmar.`);
  };

  const handleApplyFixedValue = () => {
    if (entities.length === 0) return;
    const valueInput = window.prompt('Digite o valor fixo para aplicar a todos os vendedores:');
    if (valueInput === null) return;
    const fixedVal = parseFloat(valueInput.replace(',', '.'));
    if (isNaN(fixedVal) || fixedVal < 0) {
      alert('Digite um valor numérico válido.');
      return;
    }
    const next: Record<number, string> = { ...localValues };
    entities.forEach((ent) => {
      next[ent.id] = fixedVal.toString();
    });
    setLocalValues(next);
    showToast(`Valor aplicado a todos os vendedores. Clique em "Salvar Metas" para confirmar.`);
  };

  const formatMetricValue = (v: number) =>
    metric === 'pedidos' ? `${Math.round(v)} pedidos` : formatBRL(v);

  const monthStr = `${String(month).padStart(2, '0')}/${year}`;

  return (
    <div className="space-y-6 animate-fade-in text-text-primary pb-10">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="font-heading text-xl font-bold flex items-center gap-2">
            <Target size={22} className="text-brand-500" />
            <span>Cadastro de Metas</span>
          </h2>
          <p className="text-text-secondary text-sm mt-0.5">
            Defina a <strong>Meta Geral da Loja</strong> e a <strong>Meta Individual de cada Vendedor</strong> para o mês.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => navigate('/bi/goals')}
            className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-bg-primary hover:bg-bg-secondary border border-border rounded-xl text-xs font-semibold transition-all cursor-pointer"
          >
            <span>Ver Análise de Metas</span>
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            onClick={() => {
              setReplicateMode('replicate');
              setReplicateModalOpen(true);
            }}
            className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-bg-primary hover:bg-bg-secondary border border-border rounded-xl text-xs font-semibold transition-all cursor-pointer"
          >
            <Copy size={15} />
            <span>Replicar Mês</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setReplicateMode('zero');
              setReplicateModalOpen(true);
            }}
            className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-red-50 hover:bg-red-100 dark:bg-red-950/15 dark:hover:bg-red-950/30 border border-red-200 dark:border-red-900/20 rounded-xl text-red-600 dark:text-red-400 text-xs font-semibold transition-all cursor-pointer"
          >
            <RotateCcw size={15} />
            <span>Zerar Período</span>
          </button>
          <button
            type="button"
            onClick={handleSaveGrid}
            disabled={saveBatchMutation.isPending}
            className="flex items-center justify-center gap-1.5 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all cursor-pointer disabled:opacity-60"
          >
            <Save size={16} />
            <span>{saveBatchMutation.isPending ? 'Salvando...' : 'Salvar Metas'}</span>
          </button>
        </div>
      </div>

      {/* Toast Feedback */}
      {toastMsg && (
        <div className="flex items-center gap-2.5 px-4 py-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/40 text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
          <CheckCircle2 size={16} className="shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Resumo Comparativo: Meta Geral da Loja x Soma dos Vendedores x Status */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Card 1: Meta Geral da Loja */}
        <div className="bg-gradient-to-br from-emerald-600 to-teal-700 text-white rounded-2xl p-5 shadow-md border border-emerald-500/20 relative overflow-hidden flex flex-col justify-between min-h-[132px]">
          <div className="flex justify-between items-start gap-2">
            <div>
              <span className="text-[11px] uppercase font-bold tracking-wider text-white/80 block mb-1">
                Meta Geral da Loja ({monthStr})
              </span>
              <span className="text-2xl font-black font-mono tracking-tight block">
                {formatMetricValue(metaLojaTotal)}
              </span>
            </div>
            <div className="bg-white/15 p-2.5 rounded-xl border border-white/15">
              <Store size={19} className="text-white" />
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between gap-2">
            <span className="text-[11px] text-white/80">
              {metaLojaTotal > 0 ? 'Usada na Visão Estratégica (Geral)' : 'Se zerada, usa a soma dos vendedores'}
            </span>
            {entityType !== 'loja' && (
              <button
                type="button"
                onClick={() => setEntityType('loja')}
                className="text-[11px] font-bold bg-white/15 hover:bg-white/25 px-2.5 py-1 rounded-lg transition-colors cursor-pointer shrink-0"
              >
                Definir Loja
              </button>
            )}
          </div>
        </div>

        {/* Card 2: Soma das Metas dos Vendedores */}
        <div className="bg-bg-primary rounded-2xl p-5 shadow-sm border border-border flex flex-col justify-between min-h-[132px]">
          <div className="flex justify-between items-start gap-2">
            <div>
              <span className="text-[11px] uppercase font-bold tracking-wider text-text-secondary block mb-1">
                Soma das Metas dos Vendedores
              </span>
              <span className="text-2xl font-black font-mono tracking-tight text-text-primary block">
                {formatMetricValue(somaVendedoresTotal)}
              </span>
            </div>
            <div className="bg-blue-50 text-blue-600 dark:bg-blue-950/30 dark:text-blue-400 p-2.5 rounded-xl border border-blue-200/60 dark:border-blue-800/30">
              <Users size={19} />
            </div>
          </div>
          <div className="mt-3 text-[11px] text-text-secondary flex items-center justify-between gap-2">
            {metaLojaTotal > 0 ? (
              <span>
                {Math.abs(somaVendedoresTotal - metaLojaTotal) < 0.01
                  ? 'Bate 100% com a Meta Geral da Loja'
                  : somaVendedoresTotal > metaLojaTotal
                    ? `Acima da loja em ${formatMetricValue(somaVendedoresTotal - metaLojaTotal)}`
                    : `Falta ${formatMetricValue(metaLojaTotal - somaVendedoresTotal)} para igualar a loja`}
              </span>
            ) : (
              <span>Meta consolidada da equipe no mês</span>
            )}
            {entityType !== 'vendedor' && (
              <button
                type="button"
                onClick={() => setEntityType('vendedor')}
                className="text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer shrink-0"
              >
                Ver Vendedores
              </button>
            )}
          </div>
        </div>

        {/* Card 3: Progresso de Preenchimento */}
        <div className="bg-bg-primary rounded-2xl p-5 shadow-sm border border-border flex flex-col justify-between min-h-[132px]">
          <div className="flex justify-between items-start gap-2">
            <div>
              <span className="text-[11px] uppercase font-bold tracking-wider text-text-secondary block mb-1">
                Status ({entityType === 'loja' ? 'Lojas' : entityType === 'vendedor' ? 'Vendedores' : 'Marcas'})
              </span>
              <span className="text-2xl font-black text-text-primary block">
                {filledCount} de {entities.length}{' '}
                <span className="text-xs text-text-secondary font-semibold">com meta</span>
              </span>
            </div>
            <div className="bg-emerald-50 text-emerald-600 dark:bg-emerald-950/30 dark:text-emerald-400 p-2.5 rounded-xl border border-emerald-200/60 dark:border-emerald-800/30">
              <Percent size={19} />
            </div>
          </div>
          <div className="mt-3 space-y-1">
            <div className="flex justify-between text-[11px] font-semibold text-text-secondary">
              <span>Preenchimento</span>
              <span>{fillPercentage}%</span>
            </div>
            <div className="w-full h-2 bg-bg-secondary rounded-full overflow-hidden border border-border/40">
              <div
                className="h-full bg-emerald-500 rounded-full transition-all duration-300"
                style={{ width: `${fillPercentage}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Barra de Controles: Período + Tipo de Cadastro (Vendedores | Meta da Loja | Por Marca) + Métrica */}
      <div className="bg-bg-primary rounded-2xl border border-border p-4 sm:p-5 shadow-sm space-y-4">
        <div className="flex flex-col xl:flex-row gap-4 justify-between items-stretch xl:items-center">
          {/* Abas Principais */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => { setEntityType('vendedor'); setSearchTerm(''); }}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer border ${
                entityType === 'vendedor'
                  ? 'bg-slate-900 dark:bg-emerald-600 text-white border-transparent shadow-sm'
                  : 'bg-bg-secondary text-text-secondary border-border hover:text-text-primary'
              }`}
            >
              <Users size={15} />
              <span>Metas por Vendedor</span>
            </button>
            <button
              type="button"
              onClick={() => { setEntityType('loja'); setSearchTerm(''); }}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer border ${
                entityType === 'loja'
                  ? 'bg-slate-900 dark:bg-emerald-600 text-white border-transparent shadow-sm'
                  : 'bg-bg-secondary text-text-secondary border-border hover:text-text-primary'
              }`}
            >
              <Store size={15} />
              <span>Meta Geral / Loja</span>
            </button>
            <button
              type="button"
              onClick={() => { setEntityType('marca'); setSearchTerm(''); }}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer border ${
                entityType === 'marca'
                  ? 'bg-slate-900 dark:bg-emerald-600 text-white border-transparent shadow-sm'
                  : 'bg-bg-secondary/60 text-text-secondary border-border hover:text-text-primary'
              }`}
            >
              <Tag size={14} />
              <span>Por Marca (Opcional)</span>
            </button>
          </div>

          {/* Período + Métrica */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-text-secondary text-[11px] uppercase font-bold tracking-wider">Mês:</span>
              <div className="flex items-center bg-bg-secondary border border-border rounded-xl p-1">
                <button
                  type="button"
                  onClick={handlePrevMonth}
                  className="p-1.5 hover:bg-bg-primary rounded-lg text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
                >
                  <ChevronLeft size={16} />
                </button>
                <span className="font-mono text-sm font-bold min-w-[84px] text-center select-none">
                  {monthStr}
                </span>
                <button
                  type="button"
                  onClick={handleNextMonth}
                  className="p-1.5 hover:bg-bg-primary rounded-lg text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            </div>

            <div className="flex bg-bg-secondary border border-border rounded-xl p-1 gap-1">
              {([
                { id: 'faturamento', label: 'Faturamento' },
                { id: 'pedidos', label: 'Pedidos' },
                { id: 'ticket', label: 'Ticket Médio' },
              ] as const).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMetric(m.id)}
                  className={`px-2.5 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                    metric === m.id
                      ? 'bg-bg-primary text-text-primary shadow-sm border border-border/60'
                      : 'text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <hr className="border-border/60" />

        {/* Busca + Atalhos de preenchimento rápido */}
        <div className="flex flex-col md:flex-row gap-3 justify-between items-stretch md:items-center">
          <div className="relative flex-1 max-w-md">
            <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-text-secondary" />
            <input
              type="text"
              placeholder={
                entityType === 'loja'
                  ? 'Pesquisar loja / filial...'
                  : entityType === 'vendedor'
                    ? 'Pesquisar vendedor...'
                    : 'Pesquisar marca...'
              }
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2 bg-bg-secondary border border-border hover:border-text-secondary/30 focus:border-emerald-500 rounded-xl text-sm focus:outline-none transition-all"
            />
          </div>

          {entityType === 'vendedor' && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleDistributeStoreGoal}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-bg-secondary hover:bg-bg-secondary/80 border border-border text-text-primary transition-colors cursor-pointer"
              >
                <SlidersHorizontal size={13} />
                <span>{metaLojaTotal > 0 ? 'Dividir Meta da Loja' : 'Dividir Valor Igual'}</span>
              </button>
              <button
                type="button"
                onClick={handleApplyFixedValue}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-bg-secondary hover:bg-bg-secondary/80 border border-border text-text-primary transition-colors cursor-pointer"
              >
                <span>Aplicar Valor Fixo</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Tabela de Lançamento */}
      <div className="bg-bg-primary rounded-2xl border border-border overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-border bg-bg-secondary/40 text-text-secondary text-xs uppercase font-semibold">
                <th className="p-4 pl-6">
                  {entityType === 'loja' ? 'Loja / Filial' : entityType === 'vendedor' ? 'Vendedor' : 'Marca'}
                </th>
                <th className="p-4 text-right w-[260px]">
                  Meta Mensal ({metric === 'pedidos' ? 'Qtd' : 'R$'})
                </th>
                <th className="p-4 text-center w-[140px]">Status</th>
                <th className="p-4 text-right pr-6 w-[200px]">Ações</th>
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr>
                  <td colSpan={4} className="p-12 text-center text-text-secondary">
                    <div className="flex flex-col items-center gap-2 justify-center">
                      <div className="animate-spin rounded-full h-6 w-6 border-2 border-emerald-500 border-t-transparent" />
                      <span>Carregando metas...</span>
                    </div>
                  </td>
                </tr>
              ) : mergedRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="p-12 text-center text-text-secondary text-sm">
                    {searchTerm
                      ? 'Nenhum resultado encontrado para a pesquisa.'
                      : 'Nenhum registro disponível para este módulo.'}
                  </td>
                </tr>
              ) : (
                mergedRows.map((item) => {
                  const numVal = parseFloat(item.valor || '0') || 0;
                  const isDefined = Boolean(item.goal_id && numVal > 0);

                  return (
                    <tr
                      key={item.id}
                      className={`border-b border-border/40 hover:bg-bg-secondary/20 transition-colors ${isDefined ? 'row-defined' : ''}`}
                    >
                      <td className="p-4 pl-6 font-semibold text-text-primary">
                        <div className="flex items-center gap-2">
                          <span>{item.nome}</span>
                          {item.detalhado && (
                            <span className="text-[10px] bg-blue-500/10 text-blue-600 dark:text-blue-400 font-bold px-1.5 py-0.5 rounded border border-blue-500/20">
                              Por Marca
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="p-4 text-right font-semibold">
                        <div className="relative inline-flex items-center justify-end">
                          {metric !== 'pedidos' && (
                            <span className="absolute left-3 text-xs text-text-secondary font-mono pointer-events-none select-none">
                              R$
                            </span>
                          )}
                          <input
                            type="number"
                            placeholder="0,00"
                            value={item.valor}
                            onChange={(e) => handleValueChange(item.id, e.target.value)}
                            className={`metas-input-goal ${metric !== 'pedidos' ? '!pl-8' : ''} ${numVal > 0 ? 'filled' : ''}`}
                            step={metric === 'pedidos' ? '1' : '0.01'}
                            min="0"
                          />
                        </div>
                      </td>

                      <td className="p-4 text-center">
                        {isDefined ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 text-xs bg-emerald-500/10 px-2.5 py-0.5 rounded-full border border-emerald-500/20 font-semibold">
                            Definida
                          </span>
                        ) : numVal > 0 ? (
                          <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 text-xs bg-amber-500/10 px-2.5 py-0.5 rounded-full border border-amber-500/20 font-semibold">
                            Não salva
                          </span>
                        ) : (
                          <span className="text-text-secondary text-xs opacity-60">Sem meta</span>
                        )}
                      </td>

                      <td className="p-4 text-right pr-6">
                        <div className="flex items-center justify-end gap-1.5">
                          {entityType === 'vendedor' && (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedSellerForBrands({ id: item.id, nome: item.nome });
                                setBrandModalOpen(true);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-text-secondary hover:text-text-primary hover:bg-bg-secondary border border-border transition-colors cursor-pointer"
                              title="Opcional: detalhar meta deste vendedor por marca"
                            >
                              <Layers size={13} />
                              <span>Marcas</span>
                            </button>
                          )}

                          {entityType === 'vendedor' && item.goal_id && item.detalhado && (
                            <button
                              type="button"
                              onClick={() => handleCopyBrandsNextMonth(item.id, item.nome)}
                              className="p-1.5 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/20 rounded-lg transition-colors cursor-pointer"
                              title="Copiar detalhamento por marca para o próximo mês"
                            >
                              <Copy size={15} />
                            </button>
                          )}

                          {item.goal_id && (
                            <button
                              type="button"
                              onClick={() => handleDeleteGoal(item.goal_id!)}
                              className="p-1.5 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/20 rounded-lg transition-colors cursor-pointer"
                              title="Remover meta"
                            >
                              <Trash2 size={15} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Dicas simples */}
      <div className="flex items-start gap-2.5 text-xs text-text-secondary bg-bg-secondary/40 p-4 border border-border rounded-xl">
        <HelpCircle size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-semibold text-text-primary">Como funcionam as metas:</p>
          <ul className="list-disc list-inside space-y-0.5">
            <li><strong>Meta Geral / Loja:</strong> define a meta oficial da empresa (ou de cada filial) exibida no velocímetro da Visão Estratégica e do Monitor de Vendas.</li>
            <li><strong>Metas por Vendedor:</strong> digite o valor individual de cada vendedor direto na tabela e clique em <strong>Salvar Metas</strong>. Se nenhuma Meta Geral da Loja for informada, o sistema soma automaticamente as metas dos vendedores.</li>
            <li><strong>Botão Marcas (opcional):</strong> só use se desejar quebrar a meta de um vendedor específico por marca.</li>
          </ul>
        </div>
      </div>

      {/* Modal opcional de detalhamento por marca do vendedor */}
      {brandModalOpen && selectedSellerForBrands && (
        <ModalMetasMarca
          isOpen={brandModalOpen}
          onClose={() => {
            setBrandModalOpen(false);
            setSelectedSellerForBrands(null);
          }}
          onSave={handleSaveBrandsDetail}
          vendedor={selectedSellerForBrands}
          month={month}
          year={year}
          tipoMeta={metric}
          metaGeral={parseFloat(mergedRows.find((item) => item.id === selectedSellerForBrands.id)?.valor || '0') || 0}
        />
      )}

      {/* Modal de replicação / zerar período */}
      {replicateModalOpen && (
        <BulkReplicateModal
          isOpen={replicateModalOpen}
          onClose={() => setReplicateModalOpen(false)}
          isLoading={bulkReplicateMutation.isPending || zeroGoalsMutation.isPending}
          tipoEntidade={entityType}
          metric={metric}
          currentMonth={month}
          currentYear={year}
          mode={replicateMode}
          onConfirm={(payload) => {
            if (replicateMode === 'replicate') {
              bulkReplicateMutation.mutate(payload);
            } else {
              zeroGoalsMutation.mutate(payload);
            }
          }}
        />
      )}
    </div>
  );
}
