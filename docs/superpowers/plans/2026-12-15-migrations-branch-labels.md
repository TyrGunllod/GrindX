# Migrations de Módulos via branch_labels — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Migrations de módulos importados passam a viver em `alembic/modulos/<nome>/versions/` com `branch_labels = "mod_<nome>"` (branches Alembic independentes), com adoção via `stamp` para tabelas já existentes e erro claro para revision órfã.

**Architecture:** O importador (`scripts/import_module.py`) é o único ponto que grava/executa migrations de módulo: reescreve `revision`/`down_revision`/`branch_labels` nos arquivos do zip, mantém `version_locations` do `alembic.ini`, decide `upgrade heads` vs `stamp mod_<nome>@head` e limpa a linha da branch na desinstalação. Migrations aplicadas nunca são apagadas — não aplicadas são arquivadas.

**Tech Stack:** Python 3.12, Alembic >= 1.13.1 (branch labels, `version_path_separator`, `alembic_version` multi-linha), SQLAlchemy 2.0, pytest.

**Spec:** `docs/superpowers/specs/2026-12-15-migrations-branch-labels-design.md`

## Global Constraints

- Branch label: `mod_{module_name}`; dir do módulo: `apps/api-postgres/alembic/modulos/{module_name}/versions/`.
- `alembic.ini`: `version_path_separator = os` + `version_locations` com paths `%(here)s/...` unidos por `os.pathsep`.
- Comandos alembic: `upgrade heads` (nunca `upgrade head`) e `stamp mod_{module_name}@head`.
- Migrations aplicadas **nunca** são apagadas; não aplicadas são arquivadas em `{IMPORT_DIR}/.backup/unapplied_migrations/`.
- Migration já mergeada em `main` nunca é editada; migrations do core ficam intactas em `alembic/versions/`.
- TODO comando manual com `PYTHONPATH` apontando para `packages/` (o alembic subprocess já recebe via `_alembic_env()`).
- Ruff: select E, F, I — ignore E501. Pre-push: `make test-all` → `ruff format packages/ apps/` → `ruff check --fix . && ruff check .`.
- Conventional commits: título em inglês, descrição em português. Branch `feat/migrations-branch-labels` a partir de `Develop`; `main` só recebe de `Develop`.
- Comando de teste por tarefa (pwsh, a partir de `apps/api-postgres/`):
  `..\.venv\Scripts\python.exe -m pytest tests\test_import_migrations_branches.py -v` com `$env:PYTHONPATH="..\..\packages"` (o `conftest.py` já força `DATABASE_URL=sqlite:///:memory:`).

## Review Focus

1. **Banco referencia revision inexistente nos arquivos** (o incidente) → `copy_migration` recusa com `RuntimeError` trazendo a revision + dica de recuperação; subprocess com stderr `Can't locate revision` anexa a mesma dica. Testes: `test_copy_migration_recusa_revision_orfa` (Task 1), `test_run_migrations_anexa_dica_quando_revision_orfa` (Task 3).
2. **Dois módulos gerarem o mesmo número de revision** (ambos defaultam `migration_start_number=100`; alembic sobrescreve duplicado em silêncio) → numeração global única. Teste: `test_copy_migration_numeracao_global_unica` (Task 1).
3. **Manifest sem `tables` + branch não aplicada** → recusar, nunca adivinhar stamp/create. Teste: `test_run_migrations_recusa_manifest_sem_tables` (Task 3).
4. **Tabelas parcialmente existentes** (metade criada) → recusar com instrução. Teste: `test_run_migrations_recusa_tabelas_parciais` + `test_module_tables_state_sqlite` (Task 3).
5. **Desinstalação deixa linha da branch em `alembic_version`** (recriaria o incidente) → remover a linha ANTES de apagar arquivos; banco inacessível aborta. Testes: `test_remove_module_limpa_linha_da_branch`, `test_remove_module_aborta_quando_banco_inacessivel` (Task 4).

---

### Task 0: Branch e setup

- [ ] **Step 1: Criar branch a partir de Develop**

```powershell
git fetch origin
git checkout Develop
git pull
git checkout -b feat/migrations-branch-labels
```

Expected: branch ativa `feat/migrations-branch-labels`.

---

### Task 1: `copy_migration` — dir por módulo, branch labels, numeração global, guarda de órfã

**Files:**
- Modify: `apps/api-postgres/scripts/import_module.py` (funções `copy_migration`, `_rewrite_migration`, `_all_revisions`, `_highest_numbered`, `_remove_new_migrations`; novas helpers)
- Create: `apps/api-postgres/tests/test_import_migrations_branches.py`

**Interfaces:**
- Consumes: `_revision_of`, `_archive_unapplied_migration`, `_get_last_native_revision`, `_get_import_dir`, `_get_api_dir` (já existem).
- Produces (usadas pelas Tasks 2-4):
  - `_get_db_revisions() -> set[str]` — todas as linhas de `alembic_version` (substitui `_get_db_current_revision` no fluxo de copy; a leitura SQL direta sem CLI permanece).
  - `_module_versions_dir(module_name: str) -> Path` — `{api_dir}/alembic/modulos/{module_name}/versions`.
  - `_branch_label(module_name: str) -> str` — `f"mod_{module_name}"`.
  - `_all_revisions() -> set[str]` — core `versions/` **+ todos** `alembic/modulos/*/versions`.
  - `_highest_module_number() -> int` — maior prefixo `>= 100` nos mesmos locais (default `99`).
  - `_rewrite_migration(content: str, revision: str, down_revision: str, branch_label: str) -> str`.
  - `_ORPHAN_RECOVERY_HINT: str` — constante com a dica (texto abaixo).
  - `copy_migration(import_dir: Path) -> None` — nova lógica.
- Dica de recuperação (texto fixo, reutilizada na Task 3):

```
O banco referencia a revision '{rev}', que não existe mais nos arquivos de migração.
Recuperação de emergência: compare `SELECT version_num FROM alembic_version` com
`alembic heads`, remova as linhas órfãs e reaplique:
    DELETE FROM alembic_version WHERE version_num IN ('<revision órfã>');
    make migrate
```

- Lógica de `copy_migration` (tabela de decisão — o implementador escreve o corpo):

| Estado do banco (`_get_db_revisions()`) | Ação |
|---|---|
| Alguma linha ∈ revisions do módulo (dir do módulo) | Branch aplicada: head aplicado = maior revision do módulo presente no banco. Arquivar migrations do módulo além dela; novas encadeiam a partir dela (`down_revision = head aplicado`). Arquivar legados do módulo em `versions/`. |
| Todas as linhas ∈ `_all_revisions()`, nenhuma do módulo | Branch não aplicada: arquivar TODAS as migrations antigas do módulo (dir + legados em `versions/`); primeira nova encadeia no head nativo (`_get_last_native_revision(versions)`). |
| Alguma linha ∉ `_all_revisions()` | `RuntimeError` com a revision + `_ORPHAN_RECOVERY_HINT`. |
| Banco sem `alembic_version`/sem linhas | Igual ao caso "não aplicada". |

  - Numeração: `next_num = max(migration_start_number + applied_count, _highest_module_number() + 1)` (applied_count = migrations mantidas do módulo no caso "branch aplicada", senão 0).
  - `_rewrite_migration` reescreve também a linha `branch_labels` (regex análogo aos existentes: `^branch_labels(?:\s*:\s*[^=]+)?\s*=\s*[^#\n]+`); se o arquivo-fonte não tiver a linha, insere logo após o `down_revision`. Valor escrito: `branch_labels: str | list[str] = "mod_{module_name}"`.
  - `_remove_new_migrations` passa a receber o snapshot `before: set[Path]` cobrindo **core + dir do módulo** e remove os novos arquivos que mencionam o módulo (usado no rollback de `import_module()`).

- [ ] **Step 1: Escrever os testes falhando** em `apps/api-postgres/tests/test_import_migrations_branches.py` — fixtures de setup comum:

```python
# Setup comum (fixture `api_env`): cria tmp dir; define MONOREPO_ROOT/GRINDX_API_DIR/IMPORT_DIR
# via monkeypatch.setenv; cria {api}/alembic/versions/025_theme.py com
# revision "025b1c2d3e4f"; cria {import_dir}/module.json
# ({"module_name": "custo", "tables": ["custos"]}) e {import_dir}/migration/<arquivos>;
# monkeypatch de scripts.import_module._get_db_revisions conforme o caso.
# Migration-fonte modelo: revision "100", down_revision None,
# branch_labels: str | Sequence[str] | None = None, upgrade() criando "custos".
```

Testes (nomes e asserções essenciais):

1. `test_copy_migration_grava_em_dir_do_modulo_com_branch_label` — db `{"025b1c2d3e4f"}`; após `copy_migration`: existe `alembic/modulos/custo/versions/100_*.py` com `revision: str = "100"`, `down_revision: str | None = "025b1c2d3e4f"`, `branch_labels: str | list[str] = "mod_custo"`; **nenhum** novo `.py` em `alembic/versions/`.
2. `test_copy_migration_cadeia_multiplas_migrations` — 2 arquivos-fonte → revisions `100`/`101`, o segundo com `down_revision "100"`.
3. `test_copy_migration_numeracao_global_unica` — pré-cria `alembic/modulos/outro/versions/100_a.py` e `101_a.py`; import de `custo` começa em `102`.
4. `test_copy_migration_atualizacao_branch_aplicada` — dir do módulo já tem `100_custo.py` (revision "100", aplicada — db contém "100") e `101_custo.py` (não aplicada); após import com 2 migrations novas: `100_custo.py` **mantido**; `101_custo.py` **arquivado** em `{IMPORT_DIR}/.backup/unapplied_migrations/`; primeira nova com `down_revision "100"`.
5. `test_copy_migration_recusa_revision_orfa` — db `{"999orfa"}` → `RuntimeError`; `str(exc)` contém `"999orfa"` e `"DELETE FROM alembic_version"`.
6. `test_copy_migration_arquiva_legado_em_versions` — `alembic/versions/101_custo_old.py` (conteúdo menciona "custo") → após import: arquivo movido para o backup, não presente em `versions/`.
7. `test_remove_new_migrations_limpa_dir_do_modulo` — após `copy_migration`, `_remove_new_migrations(module_name, before)` remove os novos arquivos do dir do módulo (snapshot `before` vazio).

- [ ] **Step 2: Rodar e verificar que falha**

Run: `cd apps\api-postgres; $env:PYTHONPATH="..\..\packages"; ..\.venv\Scripts\python.exe -m pytest tests\test_import_migrations_branches.py -v`
Expected: FAIL (arquivos gravados em `alembic/versions/`, sem branch labels, ou `AttributeError` nas novas helpers).

- [ ] **Step 3: Implementar** em `scripts/import_module.py` conforme Interfaces/tabela de decisão acima.

- [ ] **Step 4: Rodar e verificar que passa**

Run: idem Step 2. Expected: 7 PASS.

- [ ] **Step 5: Commit**

```powershell
git add apps/api-postgres/scripts/import_module.py apps/api-postgres/tests/test_import_migrations_branches.py
git commit -m "feat: module migrations in per-module dirs with alembic branch labels" -m "Import grava migrations de modulo em alembic/modulos/<nome>/versions com branch_labels mod_<nome>, numeracao global unica, guarda de revision orfa com dica de recuperacao e arquivo de migrations nao aplicadas/legadas."
```

---

### Task 2: `alembic.ini` — `version_locations` dinâmico + backup/rollback

**Files:**
- Modify: `apps/api-postgres/scripts/import_module.py` (`backup_existing`, `rollback`, nova `_register_version_location`/`_unregister_version_location`, chamada em `import_module()`/`remove_module`)
- Test: `apps/api-postgres/tests/test_import_migrations_branches.py`

**Interfaces:**
- Consumes: Task 1 (`_module_versions_dir`).
- Produces:
  - `_register_version_location(module_name: str) -> None` — garante em `alembic.ini` (manipulação por linha, **sem** configparser, para preservar comentários):
    - `version_path_separator = os` (se ainda não existir);
    - `version_locations = {paths}` com paths `%(here)s/alembic/versions` + `%(here)s/alembic/modulos/{module_name}/versions`, unidos por `os.pathsep`; linha criada após `prepend_sys_path = .` quando for o primeiro módulo, senão token adicionado à linha existente. Idempotente (token já presente → no-op).
  - `_unregister_version_location(module_name: str) -> None` — remove o token; se sobrar só o core, remove as linhas `version_locations` e `version_path_separator`.
  - `backup_existing` inclui `api_dir/alembic.ini` em `files_to_backup`; `rollback` mapeia `alembic.ini` → `api_dir/alembic.ini` (além de main/dependencies/env.py).
- `copy_migration` chama `_register_version_location(module_name)` ao gravar migrations (só quando escreve arquivos).

- [ ] **Step 1: Testes falhando**

1. `test_register_version_location_primeiro_modulo` — `alembic.ini` sem as linhas → após `_register_version_location("custo")`: contém `version_path_separator = os` e `version_locations` com os dois paths (`os.pathsep` entre eles).
2. `test_register_version_location_idempotente` — chamar 2× → uma única linha `version_locations`, token único.
3. `test_register_version_location_segundo_modulo` — já registrado `custo` → registrar `projetos` mantém o token de `custo` e adiciona o de `projetos`.
4. `test_unregister_version_location_remove_ultimo_deixa_ini_limpo` — só `custo` registrado → após unregister, `alembic.ini` **sem** `version_locations` nem `version_path_separator`.
5. `test_unregister_version_location_mantem_outros_modulos` — `custo` + `projetos` → unregister `custo` mantém o path de `projetos`.
6. `test_backup_existing_inclui_alembic_ini` — após `backup_existing`, existe `alembic.ini` no dir de backup.
7. `test_copy_migration_registra_version_location` — após `copy_migration`, `alembic.ini` contém o path do módulo.

- [ ] **Step 2: Rodar e verificar que falha** — Run idem Task 1. Expected: FAIL nos 7.

- [ ] **Step 3: Implementar** conforme Interfaces. Nota: inserir as linhas novas ainda dentro da seção `[alembic]` (após `prepend_sys_path = .`).

- [ ] **Step 4: Rodar e verificar que passa** — Run idem. Expected: todos PASS (Tasks 1+2).

- [ ] **Step 5: Commit**

```powershell
git add apps/api-postgres/scripts/import_module.py apps/api-postgres/tests/test_import_migrations_branches.py
git commit -m "feat: dynamic alembic version_locations for module migration dirs" -m "Import mantem version_locations/version_path_separator no alembic.ini por modulo instalado, com idempotencia, limpeza na desinstalacao e alembic.ini no backup/rollback do import."
```

---

### Task 3: `run_migrations` — `upgrade heads` vs `stamp` + dica de recuperação no subprocess

**Files:**
- Modify: `apps/api-postgres/scripts/import_module.py` (`run_migrations`, nova `_module_tables_state`, `import_module()`: chamada e step log; remover `_get_db_current_revision` se órfã)
- Modify: `apps/api-postgres/app/routers/import_router.py:34-60` (`_run_migrations_background`)
- Modify: `apps/api-postgres/manage_db.py:6` (docstring: `upgrade head` → `upgrade heads`)
- Test: `apps/api-postgres/tests/test_import_migrations_branches.py`

**Interfaces:**
- Consumes: Task 1 (`_get_db_revisions`, `_module_versions_dir`, `_branch_label`, `_ORPHAN_RECOVERY_HINT`, `_revision_of`), `_alembic_env()`, `_get_database_url()`.
- Produces:
  - `_module_tables_state(db_url: str, tables: list[str], schema: str | None) -> str` — retorna `"all"` | `"none"` | `"partial"`; usa `sqlalchemy.inspect(create_engine(db_url))`; para dialeto sqlite ignora `schema` (tabelas sem qualificar); para os demais, `get_table_names(schema=schema)`.
  - `run_migrations(module_name: str) -> None` — lê `app/modules/{module_name}/module.json` (cópia de backend feita pelo import); decide:
    | Condição | Comando subprocess |
    |---|---|
    | `_get_db_revisions()` ∩ revisions do módulo ≠ ∅ | `alembic upgrade heads` |
    | manifest sem `tables` (ou ausente) | `RuntimeError` com instrução (fail-safe) |
    | tables state = `"all"` | `alembic stamp mod_{module_name}@head` + `logger.warning` sobre adoção |
    | tables state = `"none"` | `alembic upgrade heads` |
    | tables state = `"partial"` | `RuntimeError` com instrução (estado inconsistente) |
    Em todo subprocess: `env=_alembic_env()`, `cwd=_get_api_dir()`, timeout 120s; stderr contendo `Can't locate revision` → `RuntimeError` com `_ORPHAN_RECOVERY_HINT` anexado.
  - `import_router._run_migrations_background(module_name)` → delega a `scripts.import_module.run_migrations(module_name)` em try/except com `logger.warning`/`logger.error` (sem subprocess próprio; a mensagem de timeout muda para "Execute manualmente: make migrate").
- `import_module()` (a função, não o módulo): substitui a chamada `run_migrations()` + `_get_db_current_revision()` por `run_migrations(module_name)`; step: `f"Schema nas revisões: {', '.join(sorted(_get_db_revisions()))}"`.

- [ ] **Step 1: Testes falhando** (monkeypatch de `subprocess.run` capturando `cmd`, retornando `CompletedProcess(returncode=0)`; monkeypatch de `_get_db_revisions` e, nos casos de adoção, de `_module_tables_state`):

1. `test_run_migrations_upgrade_heads_quando_branch_aplicada` — db contém revision do módulo → cmd termina com `["upgrade", "heads"]`.
2. `test_run_migrations_stamp_quando_tabelas_existentes` — db só no head nativo + state `"all"` → cmd == `[..., "stamp", "mod_custo@head"]`.
3. `test_run_migrations_upgrade_heads_quando_tabelas_ausentes` — state `"none"` → `upgrade heads`.
4. `test_run_migrations_recusa_tabelas_parciais` — state `"partial"` → `RuntimeError` mencionando inconsistência.
5. `test_run_migrations_recusa_manifest_sem_tables` — module.json sem `tables` → `RuntimeError` instruindo preencher.
6. `test_run_migrations_anexa_dica_quando_revision_orfa` — subprocess falso com stderr `Can't locate revision identified by '999'` → `RuntimeError` cuja mensagem contém `DELETE FROM alembic_version`.
7. `test_module_tables_state_sqlite` — sqlite em arquivo tmp: sem tabelas → `"none"`; cria 1 de 2 → `"partial"`; cria as 2 → `"all"`.

- [ ] **Step 2: Rodar e verificar que falha** — Run idem. Expected: FAIL (`run_migrations` ainda sem argumento/decisão).

- [ ] **Step 3: Implementar** conforme Interfaces; ajustar `_run_migrations_background` e docstring do `manage_db.py`.

- [ ] **Step 4: Rodar suíte da API e verificar que passa**

Run: `make test-postgres`
Expected: PASS total (inclui `test_import_migrations_branches.py` — nada regrediu no router).

- [ ] **Step 5: Commit**

```powershell
git add apps/api-postgres/scripts/import_module.py apps/api-postgres/app/routers/import_router.py apps/api-postgres/manage_db.py apps/api-postgres/tests/test_import_migrations_branches.py
git commit -m "feat: import adopts existing module tables via alembic stamp" -m "run_migrations decide entre upgrade heads e stamp mod_<nome>@head conforme o estado do banco (tabelas existentes = adocao com aviso), recusa manifest sem tables e estados parciais, e anexa a dica de recuperacao quando o alembic alega revision inexistente."
```

---

### Task 4: `remove_module` — limpa linha da branch, dir do módulo e ini (ordem segura)

**Files:**
- Modify: `apps/api-postgres/scripts/import_module.py` (`remove_module`, nova `_delete_module_db_rows`)
- Test: `apps/api-postgres/tests/test_import_migrations_branches.py`

**Interfaces:**
- Consumes: Task 1 (`_revision_of`, `_module_versions_dir`), Task 2 (`_unregister_version_location`), `_get_database_url()`.
- Produces:
  - `_delete_module_db_rows(revisions: list[str]) -> None` — `DELETE FROM alembic_version WHERE version_num IN (:...)` via SQLAlchemy (bind params, nunca f-string); conexão falha → exceção propaga.
  - `remove_module(module_name)` nova ordem: (1) coletar revisions do módulo (dir do módulo + scan legado em `versions/`) **antes** de apagar qualquer arquivo; (2) se `_get_database_url()` disponível → `_delete_module_db_rows`; falha → retorna `{"success": False, ...}` com erro, **sem apagar nada**; (3) sem `DATABASE_URL` → `logger.warning` com o SQL de emergência e continua; (4) apagar `alembic/modulos/{module_name}/`, legados em `versions/`, `_unregister_version_location`, registros existentes (main/dependencies/env/requirements/frontend).
  - Migrations do módulo continuam não sendo downgradeadas (tabelas ficam).

- [ ] **Step 1: Testes falhando** (sqlite em arquivo tmp como `DATABASE_URL`, tabela `alembic_version` com linhas `{"025b1c2d3e4f", "100"}`):

1. `test_remove_module_limpa_linha_da_branch` — módulo com revision `100` → após `remove_module("custo")`: linha `100` sumiu do banco, `025b1c2d3e4f` permanece; resultado `success: True`.
2. `test_remove_module_remove_dir_e_ini` — dir `alembic/modulos/custo/` apagado; `alembic.ini` sem o path do módulo; nenhum migration do módulo em `versions/`.
3. `test_remove_module_aborta_quando_banco_inacessivel` — `DATABASE_URL` inválida (ex.: `postgresql+psycopg://invalido`) → `success: False` com erro mencionando banco; arquivos do módulo **permanecem** no disco.
4. `test_remove_module_sem_database_url_continua_com_aviso` — sem URL: `success: True`, arquivos removidos (caminho files-only documentado no log).

- [ ] **Step 2: Rodar e verificar que falha** — Run idem. Expected: FAIL (remove_module não limpa banco/ini).

- [ ] **Step 3: Implementar** conforme Interfaces.

- [ ] **Step 4: Rodar e verificar que passa** — Run idem Task 1. Expected: todos PASS (Tasks 1-4).

- [ ] **Step 5: Commit**

```powershell
git add apps/api-postgres/scripts/import_module.py apps/api-postgres/tests/test_import_migrations_branches.py
git commit -m "feat: uninstall removes module branch row from alembic_version" -m "remove_module le as revisions antes de apagar arquivos, remove a linha da branch do banco primeiro (abortando se o banco esta inacessivel), apaga alembic/modulos/<nome>/ e limpa o version_locations do alembic.ini."
```

---

### Task 5: Skill create-standalone-module — remover instalação direta do `export.py` + docs da skill

**Files:**
- Modify: `.opencode/skills/create-standalone-module/templates/shared/export.py` (remover `copy_backend`, `copy_frontend`, `copy_migration`, `register_routes`, `register_dependency`, `register_alembic_import`, `run_migrations`, `unregister_*`, `remove_*`, `clean_requirements_txt`, `uninstall`, ações `export`/`uninstall` do argparse e `--grindx-root`; manter `package`/`--dry-run` e os paths que `package()` usa)
- Modify: `.opencode/skills/create-standalone-module/SKILL.md` (§4, parâmetro 12, §7)
- Modify: `.opencode/skills/create-standalone-module/templates/shared/AGENTS.md` (referência a `make export`)

**Interfaces:** Nenhum código do monorepo consome estes templates (skill gera módulos externos).

- [ ] **Step 1: Editar `export.py`** — `main()` fica com `action` positional único, `choices=["package"]`, `default="package"` (ações `export`/`uninstall` e `--grindx-root` removidos); help/description atualizados ("Empacota o módulo standalone em zip para import no GrindX").

- [ ] **Step 2: Editar `SKILL.md`**
  - §4 Migration: substituir "Gere revision ID único... Ajuste `down_revision` conforme o histórico do Alembic" por: o dev só mantém `upgrade()`/`downgrade()` corretos — o **import** renumera, encadeia no head do sistema e grava `branch_labels = "mod_<nome>"`.
  - Parâmetro 12 (`migration_start_number`): "Número inicial da migration (3 dígitos, evita colisão)" → "Piso da numeração; o import garante numeração globalmente única entre módulos".
  - §7: acrescentar linha: no import, migrations vão para `alembic/modulos/<nome>/versions/` com branch label (nunca mais em `alembic/versions/`); `export.py` apenas empacota (package/release).
- [ ] **Step 3: Editar `AGENTS.md` do template** — "a fonte da verdade é a migration, aplicada pelo `make export`" → "...aplicada pelo import no GrindX (`import_module.py` / `POST /v1/import`)".

- [ ] **Step 4: Verificar**

Run (a partir da raiz do repo): `.venv\Scripts\python.exe -m py_compile .opencode\skills\create-standalone-module\templates\shared\export.py` e `rg -n "copy_migration|uninstall|upgrade" .opencode\skills\create-standalone-module\templates\shared\export.py`
Expected: py_compile OK; nenhuma ocorrência (restam só `package`/`--dry-run`).

- [ ] **Step 5: Commit**

```powershell
git add .opencode/skills/create-standalone-module
git commit -m "feat: standalone module template packages only" -m "Remove do export.py da skill as acoes de instalacao direta no monorepo (bypass que gravava migration sem branch label); resta package/dry-run. SKILL.md e AGENTS.md do template alinhados ao layout de branch labels do import."
```

---

### Task 6: Docs — branches, importação e procedimento de emergência

**Files:**
- Modify: `docs/DATABASE.md`, `docs/IMPORTACAO.md`, `AGENTS.md`, `README.md`, `apps/api-postgres/README.md`, `apps/api-postgres/MIGRATIONS_GUIDE.py`

- [ ] **Step 1: `docs/DATABASE.md`** — nova seção "Migrations de módulos (branch labels)" cobrindo: layout (`versions/` = só sistema; `modulos/<nome>/versions/` = por módulo, `branch_labels = "mod_<nome>"`), `alembic_version` com uma linha por head, comandos (`alembic heads`, `alembic history`, `alembic upgrade heads`, `alembic upgrade mod_<nome>@head`), casos do import (instalação/adoção via stamp/recusas), desinstalação (linha da branch removida, tabelas ficam) e o **procedimento de emergência** com o relato do incidente 15/12/2026: identificar órfãs comparando `SELECT version_num FROM alembic_version` com `alembic heads` → `DELETE FROM alembic_version WHERE version_num IN ('<órfãs>')` → `make migrate` (a recuperação real usou `DELETE FROM alembic_version WHERE version_num <> '023a4c5d6e7f'`).
- [ ] **Step 2: `docs/IMPORTACAO.md`** — atualizar o passo da migration: grava em `alembic/modulos/<nome>/versions/` com branch label; atualização nunca apaga migration aplicada (arquiva não aplicadas); adoção via `stamp` quando as tabelas já existem (recusa se `tables` ausente/parcial); migrações agendadas usam `upgrade heads`; desinstalação limpa a linha da branch.
- [ ] **Step 3: `AGENTS.md`** — bullet em "Architecture — Non-obvious" (layout de migrations de módulo, um único caminho de instalação = `import_module.py`, `upgrade heads`, adoção via stamp) e linha do `make migrate` em Developer Commands (`upgrade heads`).
- [ ] **Step 4: `README.md` (raiz) e `apps/api-postgres/README.md`** — exemplos `upgrade head` → `upgrade heads` (com menção a módulos).
- [ ] **Step 5: `MIGRATIONS_GUIDE.py`** — substituir ocorrências de `upgrade head` por `upgrade heads` (replaceAll) + nota curta sobre branches de módulos.
- [ ] **Step 6: Verificar**

Run: `rg -n "upgrade head($|[^s])" README.md docs apps AGENTS.md`
Expected: nenhuma ocorrência.

- [ ] **Step 7: Commit**

```powershell
git add docs AGENTS.md README.md apps/api-postgres/README.md apps/api-postgres/MIGRATIONS_GUIDE.py
git commit -m "docs: module migration branches and emergency recovery" -m "Documenta layout de migrations por modulo com branch labels, casos do import (adocao via stamp, recusas), desinstalacao e o procedimento de emergencia do incidente de 15/12/2026; exemplos upgrade head -> upgrade heads."
```

---

### Task 7: Portão final (pre-push)

- [ ] **Step 1: `make test-all`**

Run: `make test-all`
Expected: todas as suítes PASS, sem regressão.

- [ ] **Step 2: Formatar e lintar**

Run: `make format` depois `make lint`
Expected: ruff format aplica; `ruff check .` sem erros.

- [ ] **Step 3: Corrigir o que o portão acusar (se houver) e re-commitar** — formato/lint podem exigir retoques: `git add -A && git commit -m "style: ruff fixes" -m "Ajustes de formato e imports apontados pelo ruff."`

- [ ] **Step 4: Push e PR**

```powershell
git push -u origin feat/migrations-branch-labels
```

PR para `Develop` (nunca direto em `main`).
