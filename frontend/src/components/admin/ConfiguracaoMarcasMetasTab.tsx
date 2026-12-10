import { useState, useEffect, useMemo } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Tag, CheckCircle2, Save, RefreshCw, Plus, Search, Filter, Layers, AlertTriangle, X
} from 'lucide-react'
import clsx from 'clsx'
import { BIService } from '../../services/biApi'
import { MarcasMetasConfigResponse, RegrasMarcasMetas } from '../../types/goals.types'
import { formatNum, formatDateTime } from '../../utils/format'

export default function ConfiguracaoMarcasMetasTab() {
  const queryClient = useQueryClient()
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const { data, isLoading, isError } = useQuery<MarcasMetasConfigResponse>({
    queryKey: ['config-marcas-metas'],
    queryFn: BIService.getMarcasMetasConfig,
  })

  // Regras gerais
  const [deduzirDevolucoes, setDeduzirDevolucoes] = useState(true)
  const [descontarBonificacoes, setDescontarBonificacoes] = useState(true)
  const [consolidarPorMarca, setConsolidarPorMarca] = useState(true)

  // Linhas comerciais e mapa marca -> linha
  const [linhasDisponiveis, setLinhasDisponiveis] = useState<string[]>([])
  const [novaLinha, setNovaLinha] = useState('')
  const [linhasMarcas, setLinhasMarcas] = useState<Record<string, string>>({})
  const [excluidasNormSet, setExcluidasNormSet] = useState<Set<string>>(new Set())

  // Filtros da tabela
  const [searchTerm, setSearchTerm] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'entra' | 'fora'>('all')
  const [linhaFilter, setLinhaFilter] = useState<string>('todas')
  const [initialized, setInitialized] = useState(false)

  useEffect(() => {
    if (!data || initialized) return
    const r = data.regras_metas
    setDeduzirDevolucoes(r?.deduzir_devolucoes_meta !== false)
    setDescontarBonificacoes(r?.descontar_bonificacoes_meta !== false)
    setConsolidarPorMarca(r?.consolidar_meta_por_marca !== false)

    const lm: Record<string, string> = {}
    const excl = new Set<string>()
    for (const m of data.marcas || []) {
      if (m.linha_comercial) lm[m.normalized] = m.linha_comercial
      if (!m.entra_meta) excl.add(m.normalized)
    }
    setLinhasMarcas(lm)
    setExcluidasNormSet(excl)
    setLinhasDisponiveis(data.linhas_disponiveis || [])
    setInitialized(true)
  }, [data, initialized])

  const saveMutation = useMutation({
    mutationFn: async () => {
      const marcas = data?.marcas || []
      const linhasPayload: Record<string, string> = {}
      const excluidasPayload: string[] = []

      for (const m of marcas) {
        const linha = linhasMarcas[m.normalized]
        if (linha) linhasPayload[m.marca] = linha
        if (excluidasNormSet.has(m.normalized)) {
          excluidasPayload.push(m.marca)
        }
      }

      const payload: RegrasMarcasMetas = {
        deduzir_devolucoes_meta: deduzirDevolucoes,
        descontar_bonificacoes_meta: descontarBonificacoes,
        consolidar_meta_por_marca: consolidarPorMarca,
        linhas_marcas: linhasPayload,
        marcas_excluidas_meta: excluidasPayload,
      }
      return BIService.saveMarcasMetasConfig(payload)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['config-marcas-metas'] })
      queryClient.invalidateQueries({ queryKey: ['goalsBrands'] })
      queryClient.invalidateQueries({ queryKey: ['bi', 'goals'] })
      setFeedback({ type: 'success', text: 'Regras de Marcas & Metas salvas com sucesso! Os painéis de metas já refletem a nova configuração.' })
      setTimeout(() => setFeedback(null), 6000)
    },
    onError: (err: any) => {
      setFeedback({ type: 'error', text: err?.response?.data?.error || err?.message || 'Erro ao salvar regras de Marcas & Metas.' })
      setTimeout(() => setFeedback(null), 6500)
    },
  })

  const handleAddLinha = () => {
    const clean = novaLinha.trim()
    if (!clean) return
    if (!linhasDisponiveis.some((l) => l.toLowerCase() === clean.toLowerCase())) {
      setLinhasDisponiveis((prev) => [...prev, clean].sort((a, b) => a.localeCompare(b, 'pt-BR')))
    }
    setNovaLinha('')
  }

  const toggleEntraMeta = (normalized: string) => {
    setExcluidasNormSet((prev) => {
      const next = new Set(prev)
      if (next.has(normalized)) next.delete(normalized)
      else next.add(normalized)
      return next
    })
  }

  const handleChangeLinhaMarca = (normalized: string, linha: string) => {
    setLinhasMarcas((prev) => {
      const next = { ...prev }
      if (!linha) delete next[normalized]
      else next[normalized] = linha
      return next
    })
  }

  const marcasList = data?.marcas || []

  const filteredMarcas = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    return marcasList.filter((m) => {
      const entra = !excluidasNormSet.has(m.normalized)
      if (statusFilter === 'entra' && !entra) return false
      if (statusFilter === 'fora' && entra) return false

      const linhaAtual = linhasMarcas[m.normalized] || ''
      if (linhaFilter === '__sem_linha__' && linhaAtual) return false
      if (linhaFilter !== 'todas' && linhaFilter !== '__sem_linha__' && linhaAtual !== linhaFilter) return false

      if (!q) return true
      const idMatch = m.ids.some((id) => String(id).includes(q))
      return (
        m.marca.toLowerCase().includes(q) ||
        m.categoria_predominante.toLowerCase().includes(q) ||
        linhaAtual.toLowerCase().includes(q) ||
        idMatch
      )
    })
  }, [marcasList, searchTerm, statusFilter, linhaFilter, excluidasNormSet, linhasMarcas])

  const stats = useMemo(() => {
    const total = marcasList.length
    const fora = marcasList.filter((m) => excluidasNormSet.has(m.normalized)).length
    const entra = total - fora
    const classificadas = marcasList.filter((m) => Boolean(linhasMarcas[m.normalized])).length
    return { total, entra, fora, classificadas }
  }, [marcasList, excluidasNormSet, linhasMarcas])

  if (isLoading) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-10 flex items-center justify-center gap-3 text-sm text-slate-500">
        <RefreshCw size={18} className="animate-spin text-blue-600" />
        <span>Carregando catálogo de marcas e regras de metas...</span>
      </div>
    )
  }

  if (isError) {
    return (
      <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800/60 rounded-2xl p-5 flex items-center gap-3 text-sm text-red-700 dark:text-red-300">
        <AlertTriangle size={18} />
        <span>Não foi possível carregar as configurações de Marcas & Metas.</span>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* Feedback Banner */}
      {feedback && (
        <div
          className={clsx(
            'rounded-2xl px-4 py-3 flex items-center justify-between gap-3 text-xs sm:text-sm font-medium border animate-in fade-in duration-200',
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300'
              : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-300'
          )}
        >
          <div className="flex items-center gap-2.5">
            {feedback.type === 'success' ? (
              <CheckCircle2 size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle size={18} className="text-red-600 dark:text-red-400 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button type="button" onClick={() => setFeedback(null)} className="p-1 opacity-70 hover:opacity-100 cursor-pointer">
            <X size={15} />
          </button>
        </div>
      )}

      {/* Card 1: Regras Gerais de Apuração das Metas */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-5 sm:p-6 shadow-[0_4px_16px_rgba(15,23,42,0.04)] space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 dark:border-slate-800 pb-4">
          <div className="flex items-start gap-3.5">
            <div className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 bg-emerald-500/10 border border-emerald-500/25 text-emerald-600 dark:text-emerald-400">
              <Tag size={19} strokeWidth={1.9} />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                Regras Gerais de Apuração de Metas
              </h3>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                Configure como devoluções, bonificações e consolidação por marca impactam o cálculo oficial das metas.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={saveMutation.isPending}
            onClick={() => saveMutation.mutate()}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm transition-colors cursor-pointer disabled:opacity-50 self-start sm:self-center shrink-0"
          >
            {saveMutation.isPending ? <RefreshCw size={15} className="animate-spin" /> : <Save size={15} />}
            <span>{saveMutation.isPending ? 'Salvando...' : 'Salvar Marcas & Metas'}</span>
          </button>
        </div>

        {/* 3 Checkboxes de Regras Gerais */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          <label className="flex items-start gap-3 p-4 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 hover:border-emerald-400/60 transition-colors cursor-pointer">
            <input
              type="checkbox"
              checked={deduzirDevolucoes}
              onChange={(e) => setDeduzirDevolucoes(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
            />
            <div className="space-y-0.5">
              <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                Deduzir Devoluções nas Metas
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Abate automaticamente as devoluções do período por vendedor, marca e produto no realizado das metas.
              </p>
            </div>
          </label>

          <label className="flex items-start gap-3 p-4 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 hover:border-blue-400/60 transition-colors cursor-pointer">
            <input
              type="checkbox"
              checked={descontarBonificacoes}
              onChange={(e) => setDescontarBonificacoes(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
            />
            <div className="space-y-0.5">
              <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                Alinhar Bonificações ao Faturamento
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Aplica nas metas exatamente a mesma regra fiscal/comercial do faturamento da Visão Estratégica.
              </p>
            </div>
          </label>

          <label className="flex items-start gap-3 p-4 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 hover:border-amber-400/60 transition-colors cursor-pointer">
            <input
              type="checkbox"
              checked={consolidarPorMarca}
              onChange={(e) => setConsolidarPorMarca(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500 cursor-pointer"
            />
            <div className="space-y-0.5">
              <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                Consolidar Meta por Marca
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Ao salvar o detalhamento por marca de um vendedor, a meta total mensal passa a ser a soma automática das marcas.
              </p>
            </div>
          </label>
        </div>

        {/* Gestão de Linhas Comerciais */}
        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
              <Layers size={14} className="text-blue-600 dark:text-blue-400" />
              <span>Linhas Comerciais</span>
            </div>
            <div className="flex items-center gap-2 w-full sm:w-auto">
              <input
                type="text"
                value={novaLinha}
                onChange={(e) => setNovaLinha(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleAddLinha()
                  }
                }}
                placeholder="Ex.: Linha Principal, Linha Pet, Distribuição..."
                className="flex-1 sm:w-64 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
              />
              <button
                type="button"
                onClick={handleAddLinha}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white transition-colors cursor-pointer shrink-0"
              >
                <Plus size={14} />
                <span>Criar Linha</span>
              </button>
            </div>
          </div>

          {linhasDisponiveis.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {linhasDisponiveis.map((linha) => (
                <span
                  key={linha}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800/60 text-sky-700 dark:text-sky-300 text-[11px] font-semibold"
                >
                  {linha}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Card 2: Catálogo Filtrável de Marcas */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-5 sm:p-6 shadow-[0_4px_16px_rgba(15,23,42,0.04)] space-y-4">
        {/* Resumo */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/70 dark:border-slate-700/60">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Total de Marcas</span>
            <span className="text-base font-black font-mono text-slate-900 dark:text-white">{formatNum(stats.total)}</span>
          </div>
          <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/70 dark:border-emerald-800/50">
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 block">Entram na Meta</span>
            <span className="text-base font-black font-mono text-emerald-700 dark:text-emerald-300">{formatNum(stats.entra)}</span>
          </div>
          <div className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200/70 dark:border-amber-800/50">
            <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400 block">Fora da Meta</span>
            <span className="text-base font-black font-mono text-amber-700 dark:text-amber-300">{formatNum(stats.fora)}</span>
          </div>
          <div className="p-3 rounded-xl bg-sky-50/70 dark:bg-sky-950/25 border border-sky-200/70 dark:border-sky-800/50">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400 block">Com Linha Definida</span>
            <span className="text-base font-black font-mono text-sky-700 dark:text-sky-300">{formatNum(stats.classificadas)}</span>
          </div>
        </div>

        {/* Filtros */}
        <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
          <div className="relative flex-1">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              placeholder="Buscar marca por nome, código ou categoria..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200/70 dark:border-slate-700">
              {(['all', 'entra', 'fora'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={clsx(
                    'px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer',
                    statusFilter === st
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  )}
                >
                  {st === 'all' ? 'Todas' : st === 'entra' ? 'Entra na Meta' : 'Fora da Meta'}
                </button>
              ))}
            </div>

            <div className="relative flex items-center">
              <Filter size={13} className="absolute left-2.5 text-slate-400 pointer-events-none" />
              <select
                value={linhaFilter}
                onChange={(e) => setLinhaFilter(e.target.value)}
                className="pl-7 pr-7 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 focus:outline-none focus:border-blue-500 cursor-pointer"
              >
                <option value="todas">Todas as Linhas</option>
                <option value="__sem_linha__">Sem Linha Definida</option>
                {linhasDisponiveis.map((l) => (
                  <option key={l} value={l}>{l}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Tabela de Marcas */}
        <div className="overflow-x-auto border border-slate-200/80 dark:border-slate-800 rounded-xl max-h-[500px] overflow-y-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10">
              <tr className="bg-slate-50 dark:bg-slate-800/90 border-b border-slate-200/80 dark:border-slate-700 text-[10px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <th className="py-2.5 px-3">Marca</th>
                <th className="py-2.5 px-3">Categoria Predominante</th>
                <th className="py-2.5 px-3 text-right">Produtos (Ativos)</th>
                <th className="py-2.5 px-3">Linha Comercial</th>
                <th className="py-2.5 px-3 text-center">Entra na Meta</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/70">
              {filteredMarcas.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-400">
                    Nenhuma marca encontrada para os filtros selecionados.
                  </td>
                </tr>
              ) : (
                filteredMarcas.map((m) => {
                  const entra = !excluidasNormSet.has(m.normalized)
                  const linhaAtual = linhasMarcas[m.normalized] || ''
                  return (
                    <tr
                      key={m.normalized}
                      className={clsx(
                        'transition-colors',
                        entra
                          ? 'hover:bg-slate-50/80 dark:hover:bg-slate-800/35'
                          : 'bg-amber-50/30 dark:bg-amber-950/10 opacity-75 hover:opacity-100'
                      )}
                    >
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-slate-900 dark:text-white">{m.marca}</div>
                        {m.ids.length > 0 && (
                          <div className="text-[10px] text-slate-400 font-mono">
                            ID{m.ids.length > 1 ? 's' : ''}: {m.ids.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                        {m.categoria_predominante}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-slate-700 dark:text-slate-300">
                        {formatNum(m.qtd_produtos)}{' '}
                        <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                          ({formatNum(m.produtos_ativos)})
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <select
                          value={linhaAtual}
                          onChange={(e) => handleChangeLinhaMarca(m.normalized, e.target.value)}
                          className="w-full min-w-[150px] px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none focus:border-blue-500 cursor-pointer"
                        >
                          <option value="">Sem linha</option>
                          {linhasDisponiveis.map((l) => (
                            <option key={l} value={l}>{l}</option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={entra}
                          onClick={() => toggleEntraMeta(m.normalized)}
                          className={clsx(
                            'relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer',
                            entra ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'
                          )}
                          title={entra ? 'Clique para remover esta marca das metas' : 'Clique para incluir esta marca nas metas'}
                        >
                          <span
                            className={clsx(
                              'inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform',
                              entra ? 'translate-x-6' : 'translate-x-1'
                            )}
                          />
                        </button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Rodapé */}
        <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
          <span>
            Exibindo <strong>{filteredMarcas.length}</strong> de <strong>{marcasList.length}</strong> marcas deduplicadas.
          </span>
          {data?.updated_at && (
            <span>
              Última atualização: <strong>{formatDateTime(data.updated_at)}</strong>
              {data.updated_by ? ` por ${data.updated_by}` : ''}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
