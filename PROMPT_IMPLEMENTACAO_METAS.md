# PROMPT DE IMPLEMENTAÇÃO — MÓDULO COMPLETO DE METAS NO `Coliseu-Dash`

> **Como usar este arquivo:** salve/copie este arquivo para a raiz de `/Users/kleber/Documents/GitHub/Coliseu-Dash` (ex.: `PROMPT_IMPLEMENTACAO_METAS.md`) e peça ao agente dentro do workspace `Coliseu-Dash`: *"Leia `PROMPT_IMPLEMENTACAO_METAS.md` e execute o plano completo passo a passo."*

---

## 0. CONTEXTO E DIAGNÓSTICO REAL DO REPOSITÓRIO `Coliseu-Dash`

Atue como Arquiteto Full-Stack Sênior (PostgreSQL + Node.js/Express + React/TypeScript + Tailwind CSS) trabalhando no repositório **`/Users/kleber/Documents/GitHub/Coliseu-Dash`**.

### O que JÁ existe hoje no `Coliseu-Dash` (não recriar do zero — evoluir/integrar):
- **Rotas já registradas em `frontend/src/App.tsx`:**
  - `/bi/goals` → `frontend/src/pages/bi/GoalsPerformanceDashboard.tsx` (permissão `bi_goals`)
  - `/bi/goals/manage` → `frontend/src/components/GerenciadorMetas.tsx` (permissão `cadastro_metas`)
  - `/bi/parametros` → `frontend/src/pages/bi/ParametrosBi.tsx` (permissão `config_parametros`)
- **Componentes de UI já presentes em `frontend/src/components/`:**
  - `GerenciadorMetas.tsx`, `GerenciadorMetas.css`, `ModalMetasMarca.tsx`, `BulkReplicateModal.tsx`, `ModalCadastroGrupo.tsx`
- **Infraestrutura backend já existente:**
  - `middleware/src/app.js` (JWT web + `bindDbContext` + multi-tenant)
  - `middleware/src/utils/tenantSettings.js` e `middleware/src/routes/configuracoes.js` (`/api/configuracoes/parametros`)
  - `middleware/src/utils/cfop.js`, `middleware/src/utils/period.js`, `middleware/src/utils/rbac.js`
  - Última migration existente: `middleware/src/db/migrations/011_fiscal_and_tenant_settings.sql`

### Lacunas críticas que PRECISAM ser implementadas neste trabalho:
1. **Banco de dados:** não existem ainda as tabelas de metas (`dash_metas_dashboard`, `dash_metas_vendedor_marca`, `dash_metas_promotora`, `dash_metas_grupos_produtos`, `dash_metas_grupos_produtos_itens`, `dash_usuario_marcas`) nem a coluna `is_promotora` em `dash_usuarios`.
2. **Backend CRUD ausente:** não existe `middleware/src/routes/goals.js` nem montagem `app.use('/api/goals', goalsRouter)` em `middleware/src/app.js`.
3. **Backend BI mockado em `middleware/src/routes/bi.js`:**
   - `GET /api/bi/goals/summary` (aprox. linha 2475) está retornando **mock fixo (`meta_total: 500000.00` e arrays vazios)**;
   - `GET /api/bi/seller/summary` (aprox. linha 3654) usa **`meta_vendedor: 50000.00` fixo**;
   - Faltam os endpoints reais `GET /api/bi/goals/seller-details` e `GET /api/bi/goals/promotora-details`.
4. **Regras de Marcas & Metas ausentes:** faltam os endpoints `GET/PUT /api/configuracoes/marcas-metas` em `middleware/src/routes/configuracoes.js` e a aba/componente `ConfiguracaoMarcasMetasTab.tsx` dentro de `ParametrosBi.tsx`.
5. **Visão Estratégica (`VisaoEstrategicaV3.tsx` / `SalesIntelligenceDashboard.tsx`):** hoje usa `metaFaturamento = ov.data?.meta_total || faturamentoAtual * 1.2` (mock); deve consumir `GET /api/bi/goals/summary` real sincronizado com todos os filtros e exibir o **Modo Metas com Velocímetro SVG (0% → 120%+)**.

---

## 1. BANCO DE DADOS — MIGRATION `012_metas_e_marcas.sql`

Crie `middleware/src/db/migrations/012_metas_e_marcas.sql` (e garanta execução idempotente no boot em `middleware/src/db/init.js` / `postgres.js`):

```sql
-- 1. Suporte a perfil Promotora em dash_usuarios
ALTER TABLE dash_usuarios ADD COLUMN IF NOT EXISTS is_promotora BOOLEAN DEFAULT FALSE;

-- 2. Metas principais (Loja, Vendedor, Marca) por competência mensal
CREATE TABLE IF NOT EXISTS dash_metas_dashboard (
    id              SERIAL PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    id_firebird     INTEGER,
    tipo            VARCHAR(100) NOT NULL, -- 'loja_fat'|'loja_ped'|'loja_tkt'|'vendedor_fat'|'vendedor_ped'|'vendedor_tkt'|'marca_fat'|'marca_ped'|'marca_tkt'
    referencia_id   INTEGER NOT NULL,      -- id_firebird da loja/vendedor/marca
    data_referencia TIMESTAMPTZ NOT NULL,  -- sempre YYYY-MM-01
    valor_meta      DECIMAL(15,2) NOT NULL DEFAULT 0,
    periodo         VARCHAR(20) DEFAULT 'mensal',
    sincronizado_em TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, tipo, referencia_id, data_referencia)
);
CREATE INDEX IF NOT EXISTS idx_metas_dash_tenant_tipo_ref
    ON dash_metas_dashboard (tenant_id, tipo, referencia_id, data_referencia);

-- 3. Desdobramento da meta do vendedor por marca
CREATE TABLE IF NOT EXISTS dash_metas_vendedor_marca (
    id               SERIAL PRIMARY KEY,
    tenant_id        UUID NOT NULL,
    id_firebird      INTEGER,
    meta_vendedor_id INTEGER NOT NULL,     -- vincula a dash_metas_dashboard.id (ou id_firebird legado)
    marca_id         INTEGER NOT NULL,     -- dash_marcas.id_firebird
    valor_meta       DECIMAL(15,2) NOT NULL DEFAULT 0,
    mes              INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
    ano              INTEGER NOT NULL,
    sincronizado_em  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, meta_vendedor_id, marca_id, mes, ano)
);
CREATE INDEX IF NOT EXISTS idx_metas_vm_tenant_ano_mes
    ON dash_metas_vendedor_marca (tenant_id, ano, mes, marca_id);

-- 4. Grupos customizados de produtos/marcas (para metas de Promotoras ou campanhas)
CREATE TABLE IF NOT EXISTS dash_metas_grupos_produtos (
    id        SERIAL PRIMARY KEY,
    tenant_id UUID NOT NULL,
    nome      VARCHAR(255) NOT NULL,
    criado_em TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dash_metas_grupos_produtos_itens (
    id                  SERIAL PRIMARY KEY,
    tenant_id           UUID NOT NULL,
    grupo_id            INTEGER NOT NULL REFERENCES dash_metas_grupos_produtos(id) ON DELETE CASCADE,
    marca_id            INTEGER,
    produto_id_firebird VARCHAR(64)
);
CREATE INDEX IF NOT EXISTS idx_metas_gp_itens_grupo
    ON dash_metas_grupos_produtos_itens (tenant_id, grupo_id);

-- 5. Metas de Promotora (por marca individual OU por grupo de produtos)
CREATE TABLE IF NOT EXISTS dash_metas_promotora (
    id              SERIAL PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    id_firebird     INTEGER,
    promotora_id    INTEGER NOT NULL,      -- dash_usuarios.id (is_promotora = true)
    marca_id        INTEGER DEFAULT 0,
    grupo_id        INTEGER REFERENCES dash_metas_grupos_produtos(id) ON DELETE CASCADE,
    valor_meta      DECIMAL(15,2) NOT NULL DEFAULT 0,
    mes             INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
    ano             INTEGER NOT NULL,
    sincronizado_em TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_metas_prom_tenant_ano_mes
    ON dash_metas_promotora (tenant_id, promotora_id, ano, mes);

-- 6. Vínculo direto Usuário ↔ Marcas (Isolamento RLS de Promotora)
CREATE TABLE IF NOT EXISTS dash_usuario_marcas (
    id         SERIAL PRIMARY KEY,
    usuario_id INTEGER NOT NULL REFERENCES dash_usuarios(id) ON DELETE CASCADE,
    marca_id   INTEGER NOT NULL,
    tenant_id  UUID NOT NULL,
    criado_em  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (usuario_id, marca_id)
);
CREATE INDEX IF NOT EXISTS idx_usuario_marcas_tenant_user
    ON dash_usuario_marcas (tenant_id, usuario_id);
```

---

## 2. REGRAS DE NEGÓCIO — MARCAS, PARIDADE FISCAL E HIERARQUIA DE METAS

### 2.1. Parâmetros em `tenantSettings.js` (`regras_marcas_metas`)
Estenda as configurações da empresa (`tenantSettings.js` + `routes/configuracoes.js`) para persistir o bloco `regras_marcas_metas`:
```json
{
  "deduzir_devolucoes_meta": true,
  "descontar_bonificacoes_meta": true,
  "consolidar_meta_por_marca": true,
  "linhas_marcas": {
    "MARCA EXEMPLO A": "Linha Principal",
    "MARCA EXEMPLO B": "Linha Secundária"
  },
  "marcas_excluidas_meta": ["BRINDES", "USO INTERNO"]
}
```
Implemente em `middleware/src/routes/configuracoes.js`:
- `GET /api/configuracoes/marcas-metas`: lista todas as marcas do tenant (agregadas de `dash_produtos` / `dash_marcas` com `qtd_produtos`, `produtos_ativos`, `categoria_predominante`, `linha_comercial` e `entra_meta = !marcas_excluidas_meta.includes(marca)`) + `regras_metas` + `linhas_disponiveis`.
- `PUT /api/configuracoes/marcas-metas`: valida permissão administrativa e salva os 5 campos no JSON de configuração do tenant.

### 2.2. Tratamento e Deduplicação de Marcas (`GET /api/goals/brands`)
A questão de marcas é crítica porque o ERP pode ter marcas duplicadas (acentuação/caixa diferente) ou marcas inativas sem venda. Implemente exatamente:
1. **Normalização Unicode:** `str.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase()` em JS e `TRANSLATE(UPPER(TRIM(col)), 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'AAAAAEEEEIIIIOOOOOUUUUC')` no PostgreSQL.
2. **Apenas marcas relevantes:** retornar marcas que tenham movimentação em `dash_vendas_itens` ou `dash_entradas_itens` **OU** que já possuam meta/associação (`dash_metas_vendedor_marca`, `dash_metas_promotora`, `dash_metas_grupos_produtos_itens`, `dash_usuario_marcas`).
3. **Deduplicação por chave normalizada:** agrupar múltiplos `id_firebird` sob a mesma marca normalizada `{ id, nome, normalized, ids: [...] }`:
   - Priorizar como `id` principal aquele que já tem `has_meta = true`;
   - Priorizar o `nome` com acentuação correta em português para exibição na interface.
4. **Respeito a `marcas_excluidas_meta`:** omitir marcas excluídas, **exceto** quando `include_excluded=true` ou quando já houver meta gravada no período (`has_meta = true`), evitando perda de histórico.
5. **Isolamento RLS de Promotora:** se o contexto do usuário possuir `allowedBrands` (e não for tela de associação administrativa `for_association=true`), filtrar o array retornado apenas para `allowedBrands`.

### 2.3. Consolidação da Meta do Vendedor e Hierarquia Global
- **Ao salvar vendedor (`POST /api/goals/seller`):**
  - Se `metas_por_marca` tiver itens e `consolidar_meta_por_marca` estiver ativo: `valor_calculado = SUM(metas_por_marca.valor_meta)` é gravado em `dash_metas_dashboard.valor_meta`.
  - Caso contrário, grava o `valor_meta_total` informado manualmente.
  - Sempre atualizar `dash_metas_vendedor_marca` dentro da mesma operação (limpar detalhes antigos do `meta_vendedor_id` e inserir os novos com `mes` e `ano`).
- **Ao apurar `meta_total` em `GET /api/bi/goals/summary`:**
  - Determinar `useStoreGoal = true` **somente** quando NÃO houver filtro de `vendedor_id`, NÃO houver `allowedSellers` (RLS), NÃO houver filtro de `marca` e NÃO houver `allowedBrands` (Promotora).
  - Se `useStoreGoal = true` e existir meta de loja (`tipo IN ('loja_fat', 'loja')`) > 0 no período, `meta_total = meta_loja`.
  - Caso contrário, para visão sem filtro de marca, somar por vendedor/mês: `CASE WHEN MAX(m.valor_meta) > 0 THEN MAX(m.valor_meta) ELSE COALESCE(SUM(mvm.valor_meta), 0) END`.
  - Quando houver filtro de marca ou `allowedBrands`, somar diretamente `SUM(mvm.valor_meta)` filtrado pelas marcas e vendedores permitidos.
  - Quando o período selecionado for multi-mês (`spanDays > 45`, ex.: `Este Ano` / `Ano Completo`), somar todos os meses do intervalo/ano ao invés de apenas o primeiro mês.

### 2.4. Apuração do Realizado (100% Paridade com o ERP)
- Usar exatamente os filtros fiscais de `utils/cfop.js` e `utils/tenantSettings.js` (mesmos CFOPs válidos e `status_permitidos` da Visão Estratégica).
- **Rateio de descontos/acréscimos por item:** quando calcular o realizado por marca ou produto, ratear o valor líquido da nota (`v.valor_total`) proporcionalmente sobre os itens (`vi.valor_total / SUM(vi.valor_total da nota) * v.valor_total`) para que `SUM(marcas) === faturamento_global` sem diferença de centavos.
- **Dedução de devoluções:** se `deduzir_devolucoes_meta = true`, abater as devoluções válidas do período por data da devolução, vendedor e marca/produto.
- **Dias úteis e projeção:** calcular `dias_uteis` (seg–sex no intervalo), `dias_passados_uteis`, `dias_restantes`, `media_diaria = realizado / dias_passados_uteis`, `meta_diaria = meta_total / dias_uteis`, `projecao = media_diaria * dias_uteis` e `projecao_atingimento_pct = (projecao / meta_total) * 100`.

### 2.5. RBAC e Isolamento RLS (Fail-Closed)
- Permissões: `cadastro_metas`, `bi_goals`, `bi_goals_seller`, `bi_goals_promoter`.
- **Vendedor (`allowedSellers`):** no backend (`GET /api/bi/goals/summary`, `/seller-details`, `/goals/seller-brand-products`), se solicitar `vendedor_id` fora de `allowedSellers`, retornar `HTTP 403` imediatamente.
- **Promotora (`is_promotora` / `allowedBrands`):** restringir `/promotora-details` ao próprio `user.id` e filtrar marcas/grupos exclusivamente às marcas associadas.

---

## 3. IMPLEMENTAÇÃO BACKEND (`middleware/src/`)

### 3.1. Criar `middleware/src/routes/goals.js` e registrar em `middleware/src/app.js`
Registrar `app.use('/api/goals', goalsRouter)` após `requireWebJwt` e `bindDbContext`. Implementar todas as rotas:
- `GET /api/goals/list` (`tipo_entidade`, `metric`, `month`, `year`) → retorna `{ meta_total_empresa, metas: [{ id, tipo, referencia_id, data_referencia, valor_meta, periodo, nome_referencia, detalhado_por_marca }] }`.
- `POST /api/goals/seller` → salva meta do vendedor + detalhamento `metas_por_marca`.
- `POST /api/goals/promotora` → salva metas de promotora (`metas_por_marca` e/ou `metas_por_grupo`) e sincroniza `dash_usuario_marcas`.
- `POST /api/goals/batch` → salva metas em lote para a grade.
- `POST /api/goals/replicate` e `POST /api/goals/bulk-replicate` → replica metas entre competências aplicando `percentual_ajuste` (inclusive `dash_metas_vendedor_marca` e `dash_metas_promotora`).
- `POST /api/goals/copy-brands-next-month` → copia o desdobramento por marca de um vendedor para o mês seguinte.
- `POST /api/goals/zero` → zera metas em lote para os meses/entidades informados.
- `DELETE /api/goals/:id` → remove meta e seus detalhes de marca.
- `GET /api/goals/seller-brands/:vendedor_id` (`mes`, `ano`, `tipo_meta`).
- `GET /api/goals/promotora-brands/:promotora_id` (`mes`, `ano`) → retorna `{ metas_por_marca, seller_totals_by_brand }` (somatório das metas dos vendedores por marca no mês como referência para a promotora!).
- `GET /api/goals/promotora-groups/:promotora_id` (`mes`, `ano`).
- `GET /api/goals/brands`, `GET /api/goals/sellers`, `GET /api/goals/promoters`, `GET /api/goals/lojas`.
- `GET /api/goals/groups`, `POST /api/goals/groups`, `DELETE /api/goals/groups/:id`.
- `GET /api/goals/products-by-brand/:marca_id`.
- `GET /api/goals/seller-brand-products` (`vendedor_id`, `brand`, `mes`, `ano`) → lista `{ codigo, nome, quantidade, total_vendido }` vendidos pelo vendedor naquela marca no mês.

### 3.2. Substituir Mocks em `middleware/src/routes/bi.js`
1. **Substituir `GET /api/bi/goals/summary` (mock atual na linha ~2475):** implementar a query real descrita na Seção 2.3 e 2.4 retornando:
   ```json
   {
     "meta_geral": {
       "meta_total": 0, "realizado": 0, "qtd_itens": 0,
       "atingimento_pct": 0, "diferenca": 0,
       "projecao": 0, "projecao_atingimento_pct": 0,
       "dias_uteis": 22, "media_diaria": 0, "meta_diaria": 0, "dias_restantes": 10
     },
     "metas_por_vendedor": [],
     "metas_por_marca": [],
     "metas_por_grupo": []
   }
   ```
2. **Adicionar `GET /api/bi/goals/seller-details` (`vendedor_id`, `ano`, `depto_id`):** retorna os 12 meses do ano com `{ mes, meta, realizado, atingimento_pct, marcas: [{ marca, meta, realizado, atingimento_pct }] }` (com RLS check `403` para vendedores).
3. **Adicionar `GET /api/bi/goals/promotora-details` (`promotora_id`, `ano`, `vendedor_id`, `marca_nome`):** retorna os 12 meses consolidando metas de marcas diretas + grupos de produtos (somando produtos das marcas e SKUs do grupo sem duplicar vendas!) com suporte a filtro cruzado por vendedor e marca.
4. **Atualizar `GET /api/bi/seller/summary` (mock atual na linha ~3654):** buscar a meta real do vendedor em `dash_metas_dashboard` / `dash_metas_vendedor_marca` no lugar do valor fixo `50000.00`.

---

## 4. IMPLEMENTAÇÃO FRONTEND (`frontend/src/`)

### 4.1. Serviço de API (`frontend/src/services/biApi.ts`)
Garantir que todos os métodos estejam tipados e apontando para os endpoints reais:
- `getGoals`, `getSellerGoalsDetails`, `getPromotoraGoalsDetails`
- `getGoalsList`, `saveSellerGoal`, `savePromotoraGoal`, `batchUpsertGoals`, `replicateGoal`, `bulkReplicateGoals`, `zeroGoals`, `deleteGoal`
- `getSellerBrandGoals`, `getPromotoraBrandGoals`, `getPromotoraGroupGoals`
- `getBrandsList`, `getSellersList`, `getLojasList`, `getGroupsList`, `saveGroup`, `deleteGroup`, `getProductsByBrand`, `getSellerBrandProducts`

### 4.2. Aba `Marcas & Metas` em `ParametrosBi.tsx`
Criar `frontend/src/components/admin/ConfiguracaoMarcasMetasTab.tsx` e integrá-la como aba dentro de `frontend/src/pages/bi/ParametrosBi.tsx`:
- 3 checkboxes de regras gerais (`Deduzir Devoluções nas Metas`, `Alinhar Bonificações ao Faturamento`, `Consolidar Meta por Marca`);
- Criação de novas **Linhas Comerciais**;
- Tabela filtrável de marcas com busca (nome/código/categoria), filtro `Entra na Meta / Fora da Meta`, filtro por Linha, select inline de Linha Comercial e toggle `Entra na Meta`;
- Botão `Salvar Marcas & Metas` (`PUT /api/configuracoes/marcas-metas`).

### 4.3. Revisar e Conectar `GerenciadorMetas.tsx` + Modais (`/bi/goals/manage`)
Garantir que `GerenciadorMetas.tsx`, `ModalMetasMarca.tsx`, `BulkReplicateModal.tsx` e `ModalCadastroGrupo.tsx` operem 100% contra os endpoints criados em `/api/goals/*`:
- 4 abas condicionadas por RBAC: `Vendedores`, `Promotoras`, `Marcas`, `Grupos de Produtos`;
- Seletor de competência (Mês/Ano) + Métrica (`Faturamento`, `Pedidos`, `Ticket Médio`) + card **Meta Total da Empresa**;
- Edição em lote (`Salvar Lote`), Replicação em massa com `%` de ajuste, Cópia de marcas para o próximo mês e Zeramento em lote;
- Em `ModalMetasMarca.tsx`:
  - Vendedor: busca de marcas, filtro `Somente com meta`, soma automática em tempo real;
  - Promotora: alternância `Por Marcas | Por Grupos`, referência `seller_totals_by_brand` ao lado de cada marca para orientar a definição da meta da promotora.

### 4.4. Evoluir a Guia Metas (`frontend/src/pages/bi/GoalsPerformanceDashboard.tsx` — `/bi/goals`)
1. **Barra de Filtros (Desktop + Drawer Mobile):**
   - **Visão:** `Vendedores` | `Promotoras` (ocultar seletor se o usuário só tiver permissão em uma visão);
   - **Buscar Vendedor / Selecionar Promotora** (travado com badge `Isolado RLS` quando `allowedSellers` ativo);
   - **Filtros extras na Visão Promotoras:** `Filtrar por Vendedor` e `Filtrar por Marca` (deduplicada A–Z);
   - **Ano Base**, **Período** (`Mês Atual`, `Últimos 3 Meses`, `Últimos 6 Meses`, `Ano Completo`) e checkbox **`Antigos Primeiro`**.
2. **Cards por Vendedor / Promotora:**
   - Grade de cards mensais (1/2/3 colunas): cabeçalho `MÊS + ANO`, box **Realizado** (borda verde esmeralda), box **Meta** (borda azul), badge + barra de **Atingimento (%)** com semântica de cores (`>= 80%` verde, `50–79,9%` âmbar, `< 50%` vermelho).
   - Botão expansível **`Ver Marcas` / `Ocultar Marcas`**: exibe cada marca/grupo com meta no mês, barra de progresso, `Real` vs `Meta` e botão lupa **`🔍`** que abre o **Modal `Produtos da Marca`** (`Código | Produto | Qtd | Total Vendido`, fechável por `Esc` ou botão `X`).
   - Rodapé consolidado do bloco: `Realizado Total`, `Meta Total` e `Atingimento %` dos meses visíveis.

### 4.5. Integrar Metas na Visão Estratégica (`VisaoEstrategicaV3.tsx` e `SalesIntelligenceDashboard.tsx`)
Conectar `BIService.getGoals` na Visão Estratégica (reagindo automaticamente a qualquer mudança de Período, Filial, Vendedor, Cidade e Marca) e adicionar no **Card Principal de Faturamento**:
1. **Botão Toggle `🎯 Metas` (`showMetasMode`)** ao lado dos modos comparativos (MoM / YoY / YTD).
2. **Quando `showMetasMode = true`:**
   - **Esquerda:** Faturamento Realizado no período filtrado.
   - **Centro — Velocímetro Semicircular SVG (`0%` → `120%+`):**
     - Badge superior: `🏆 META BATIDA!` (se `>= 100%`) ou `Falta X,X% para a meta` (se `< 100%`).
     - 4 zonas de arco coloridas (`1`: `0–28%` `#ef4444`, `2`: `30–56%` `#f97316`, `3`: `58–84%` `#eab308`, `4`: `86–120%` `#16a34a`), marcações `0%`, `50%`, `100%`, `120%+` e ponteiro animado (`cubic-bezier(0.34,1.56,0.64,1)`).
     - Valor central grande: `{atingimentoPct.toFixed(1)}% da meta`.
     - 2 mini-cards inferiores: **`Realizado`** e **`Restante`** (vermelho) ou **`Superado`** (`+R$` em fundo verde esmeralda quando `>= 100%`).
   - **Direita:** Bloco **`Valor da Meta`** com ícone `Target`, valor `formatBRL(metaTotal)` e legenda `Meta de vendas para o período` (substituindo o bloco do período anterior enquanto `showMetasMode` estiver ativo).
3. **Paleta visual obrigatória:** usar tokens existentes do design system (`emerald`, `blue`/`sky`, `amber`, `red`/`danger`, `slate`) — **não usar roxo/violeta**.

---

## 5. CHECKLIST DE VERIFICAÇÃO ANTES DE CONCLUIR

1. Rodar a migration `012_metas_e_marcas.sql` e confirmar criação limpa de todas as 6 tabelas + `is_promotora`.
2. Validar no backend (`node --check` + teste de boot do `app.js`):
   - `GET /api/configuracoes/marcas-metas` e `PUT /api/configuracoes/marcas-metas`;
   - `GET /api/goals/brands` sem marcas duplicadas e respeitando `marcas_excluidas_meta`;
   - `POST /api/goals/seller` somando marcas automaticamente em `dash_metas_dashboard`;
   - `POST /api/goals/bulk-replicate` replicando metas e marcas sem violar constraints `UNIQUE`;
   - `GET /api/bi/goals/summary` batendo **R$ 0,00 de diferença** com o faturamento líquido da Visão Estratégica para o mesmo período/filtros;
   - Isolamento RLS retornando `HTTP 403` se vendedor tentar consultar outro `vendedor_id`.
3. Validar build de produção do frontend (`cd frontend && npm run build`) sem erros TypeScript/Vite.
4. Testar visualmente em modo Claro e Escuro, Desktop e Mobile:
   - Aba `Marcas & Metas` em `/bi/parametros`;
   - Cadastro em lote, modal de marcas/grupos e replicação em `/bi/goals/manage`;
   - Cards mensais, expansão `Ver Marcas` e modal `Produtos da Marca` em `/bi/goals`;
   - Toggle `🎯 Metas` + Velocímetro SVG (`0%`, `50%`, `85%`, `100%`, `125%`) na Visão Estratégica.
