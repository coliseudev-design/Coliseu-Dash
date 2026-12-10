import { useState, useEffect } from 'react';
import { X, Save, Loader2, AlertTriangle, Search } from 'lucide-react';
import { BIService } from '../services/biApi';

interface Brand {
  id: number;
  nome: string;
}

interface ModalMetasMarcaProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (
    vendedorId: number,
    total: number,
    metasPorMarca: { marca_id: number; valor_meta: number }[]
  ) => void;
  vendedor: { id: number; nome: string } | null;
  month: number;
  year: number;
  tipoMeta?: string;
  metaGeral?: number;
}

export default function ModalMetasMarca({
  isOpen,
  onClose,
  onSave,
  vendedor,
  month,
  year,
  tipoMeta = 'faturamento',
  metaGeral = 0
}: ModalMetasMarcaProps) {
  const [marcas, setMarcas] = useState<Brand[]>([]);
  const [metas, setMetas] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [loadingData, setLoadingData] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [onlyWithGoals, setOnlyWithGoals] = useState(false);

  useEffect(() => {
    if (isOpen && vendedor) {
      setError(null);
      loadMarcas();
      loadExistingGoals();
    }
  }, [isOpen, vendedor, month, year]);

  useEffect(() => {
    if (!isOpen) {
      setSearchTerm('');
      setOnlyWithGoals(false);
    }
  }, [isOpen]);

  const loadExistingGoals = async () => {
    if (!vendedor) return;
    setLoadingData(true);
    try {
      const data = await BIService.getSellerBrandGoals(vendedor.id, {
        mes: month,
        ano: year,
        tipo_meta: tipoMeta
      });
      const metasList = data.metas_por_marca || [];
      const metasMap: Record<string, number> = {};
      metasList.forEach((m: any) => {
        metasMap[String(m.marca_id)] = parseFloat(m.valor_meta || 0);
      });
      setMetas(metasMap);
    } catch (err) {
      console.error('Error loading existing brand goals', err);
      setMetas({});
    } finally {
      setLoadingData(false);
    }
  };

  const loadMarcas = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await BIService.getBrandsList({ for_association: true, mes: month, ano: year });
      if (!data || data.length === 0) {
        setError('Nenhuma marca encontrada. Verifique a sincronização de marcas.');
      }
      setMarcas(data || []);
    } catch (err: any) {
      console.error('Error loading brands', err);
      setError('Erro ao carregar marcas: ' + err.message);
      setMarcas([]);
    } finally {
      setLoading(false);
    }
  };

  const handleValueChange = (id: number, val: string) => {
    setMetas((prev) => ({
      ...prev,
      [String(id)]: parseFloat(val) || 0
    }));
  };

  const handleSave = () => {
    if (!vendedor) return;
    const metasPorMarca = Object.keys(metas)
      .map((marcaId) => ({
        marca_id: parseInt(marcaId, 10),
        valor_meta: parseFloat(metas[marcaId] as any) || 0
      }))
      .filter((m) => m.valor_meta > 0);

    const totalCalculado = metasPorMarca.reduce((acc, m) => acc + m.valor_meta, 0);
    onSave(vendedor.id, totalCalculado, metasPorMarca);
  };

  const calculateTotal = () =>
    Object.values(metas).reduce((acc, val) => acc + (parseFloat(val as any) || 0), 0);

  const hasExistingBrandGoals = Object.values(metas).some((val) => val > 0);
  const isLockedByGeneralGoal = metaGeral > 0 && !hasExistingBrandGoals;

  const filteredMarcas = marcas.filter((m) => {
    const matchesSearch = m.nome.toLowerCase().includes(searchTerm.toLowerCase());
    if (onlyWithGoals) {
      return matchesSearch && (metas[String(m.id)] || 0) > 0;
    }
    return matchesSearch;
  });

  if (!isOpen || !vendedor) return null;

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[2000] flex items-center justify-center p-4">
      <div className="bg-bg-primary rounded-2xl shadow-xl border border-border w-full max-w-xl flex flex-col max-h-[90vh] overflow-hidden animate-fade-in text-text-primary">
        <div className="p-5 border-b border-border flex justify-between items-center bg-bg-secondary/50">
          <div>
            <h3 className="font-semibold text-lg">Detalhar Meta por Marca (Opcional)</h3>
            <span className="text-xs text-text-secondary">
              {vendedor.nome} — Mês {String(month).padStart(2, '0')}/{year}
            </span>
          </div>
          <button
            type="button"
            className="text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>

        {isLockedByGeneralGoal && (
          <div className="p-4 bg-amber-500/10 border-b border-amber-500/20 text-amber-700 dark:text-amber-300 text-xs flex gap-2.5 items-start">
            <AlertTriangle size={18} className="shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold text-sm">Meta Individual Direta Ativa</p>
              <p className="leading-relaxed">
                Este vendedor já possui uma meta direta de{' '}
                <strong>{metaGeral.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</strong>{' '}
                definida na tabela principal. Para quebrar por marca, primeiro remova a meta direta dele na tabela.
              </p>
            </div>
          </div>
        )}

        <div className="px-5 py-3 border-b border-border flex items-center gap-3 bg-bg-secondary/20 flex-wrap">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-text-secondary" size={16} />
            <input
              type="text"
              placeholder="Pesquisar marca..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 bg-bg-primary border border-border focus:border-emerald-500 rounded-xl text-xs focus:outline-none transition-all"
            />
          </div>
          <label className="flex items-center gap-2 text-xs font-semibold text-text-secondary cursor-pointer hover:text-text-primary transition-all">
            <input
              type="checkbox"
              checked={onlyWithGoals}
              onChange={(e) => setOnlyWithGoals(e.target.checked)}
              className="rounded border-border text-emerald-600 focus:ring-emerald-500"
            />
            <span>Somente com Meta</span>
          </label>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {loading || loadingData ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-text-secondary">
              <Loader2 className="animate-spin text-emerald-500" size={32} />
              <span>Carregando marcas...</span>
            </div>
          ) : error ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-red-500">
              <AlertTriangle size={32} />
              <span>{error}</span>
              <button
                type="button"
                onClick={loadMarcas}
                className="mt-2 px-4 py-2 bg-bg-secondary border border-border rounded-xl text-text-primary hover:bg-bg-primary transition-all text-sm font-medium cursor-pointer"
              >
                Tentar novamente
              </button>
            </div>
          ) : (
            <div className="overflow-hidden border border-border rounded-xl">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border bg-bg-secondary/40 text-text-secondary text-xs uppercase font-semibold">
                    <th className="p-3">Marca</th>
                    <th className="p-3 text-right">Valor da Meta (R$)</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredMarcas.length === 0 ? (
                    <tr>
                      <td colSpan={2} className="p-8 text-center text-text-secondary text-sm">
                        Nenhuma marca disponível.
                      </td>
                    </tr>
                  ) : (
                    filteredMarcas.map((marca) => {
                      const key = String(marca.id);
                      const hasValue = (metas[key] || 0) > 0;
                      return (
                        <tr key={marca.id} className="border-b border-border/50 hover:bg-bg-secondary/20 transition-colors">
                          <td className="p-3 text-sm font-medium">{marca.nome}</td>
                          <td className="p-3 text-right">
                            <input
                              type="number"
                              placeholder="0,00"
                              value={metas[key] || ''}
                              onChange={(e) => handleValueChange(marca.id, e.target.value)}
                              className={`w-36 p-2 rounded-lg border outline-none text-right text-sm transition-all focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 bg-bg-primary text-text-primary ${
                                hasValue
                                  ? 'border-emerald-500 bg-emerald-500/5 font-semibold text-emerald-700 dark:text-emerald-400'
                                  : 'border-border'
                              }`}
                              step="0.01"
                              disabled={isLockedByGeneralGoal}
                            />
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="p-5 border-t border-border bg-bg-secondary/30 flex flex-col sm:flex-row justify-between items-center gap-4">
          <div className="font-semibold text-text-primary text-sm sm:text-base">
            Total Distribuído:{' '}
            <span className="text-emerald-600 dark:text-emerald-400">
              R$ {calculateTotal().toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
            </span>
          </div>
          <div className="flex gap-3 w-full sm:w-auto">
            <button
              type="button"
              className="flex-1 sm:flex-initial px-4 py-2 border border-border rounded-xl text-text-secondary hover:bg-bg-secondary transition-colors text-sm font-medium cursor-pointer"
              onClick={onClose}
            >
              Cancelar
            </button>
            <button
              type="button"
              className={`flex-1 sm:flex-initial px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl flex items-center justify-center gap-1.5 transition-colors text-sm font-semibold shadow-sm cursor-pointer ${
                isLockedByGeneralGoal ? 'opacity-50 cursor-not-allowed' : ''
              }`}
              onClick={handleSave}
              disabled={isLockedByGeneralGoal}
            >
              <Save size={16} />
              <span>Salvar Detalhes</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
