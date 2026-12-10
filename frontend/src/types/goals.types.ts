export interface GoalMetric {
  meta?: number;
  meta_total: number;
  realizado: number;
  atingimento_pct: number;
  diferenca: number;
  projecao: number;
  status?: 'ATINGIDA' | 'PARCIAL' | 'NAO_ATINGIDA';
}

export interface GeneralGoal extends GoalMetric {
  qtd_itens?: number;
  projecao_atingimento_pct: number;
  dias_uteis: number;
  dias_passados_uteis?: number;
  media_diaria: number;
  meta_diaria: number;
  dias_restantes: number;
}

export interface SellerGoal extends GoalMetric {
  vendedor_id: number;
  nome: string;
}

export interface BrandGoal extends GoalMetric {
  marca: string;
}

export interface GroupGoal extends GoalMetric {
  grupo: string;
}

export interface GoalsResponse {
  meta_geral: GeneralGoal;
  metas_por_vendedor: SellerGoal[];
  metas_por_marca: BrandGoal[];
  metas_por_grupo: GroupGoal[];
}

export interface MonthlyGoalBrandItem {
  tipo?: 'marca' | 'grupo';
  marca_id?: number | null;
  grupo_id?: number | null;
  marca: string;
  meta: number;
  realizado: number;
  atingimento_pct: number;
}

export interface MonthlyGoalSellerItem {
  vendedor_id: number;
  nome: string;
  meta: number;
  realizado: number;
  atingimento_pct: number;
}

export interface GoalSellerItem {
  id: number;
  id_firebird?: number;
  nome: string;
  ativo?: boolean;
  ativo_dashboard?: boolean;
  ativo_efetivo?: boolean;
  ultima_venda?: string | null;
}

export interface MonthlyGoalDetail {
  mes: number;
  ano: number;
  meta: number;
  realizado: number;
  atingimento_pct: number;
  marcas: MonthlyGoalBrandItem[];
  vendedores?: MonthlyGoalSellerItem[];
}

export interface SellerBrandProductRow {
  codigo: string;
  nome: string;
  quantidade: number;
  total_vendido: number;
}

export interface RegrasMarcasMetas {
  deduzir_devolucoes_meta: boolean;
  descontar_bonificacoes_meta: boolean;
  consolidar_meta_por_marca: boolean;
  linhas_marcas: Record<string, string>;
  marcas_excluidas_meta: string[];
}

export interface MarcaConfigItem {
  id: number | null;
  ids: number[];
  marca: string;
  normalized: string;
  qtd_produtos: number;
  produtos_ativos: number;
  categoria_predominante: string;
  linha_comercial: string;
  entra_meta: boolean;
}

export interface MarcasMetasConfigResponse {
  marcas: MarcaConfigItem[];
  regras_metas: RegrasMarcasMetas;
  linhas_disponiveis: string[];
  updated_at: string | null;
  updated_by: string | null;
}
