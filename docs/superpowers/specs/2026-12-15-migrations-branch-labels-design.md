# Design — Migrations de módulos separadas do core via `branch_labels` (issue #14)

**Data:** 2026-12-15
**Issue:** https://github.com/TyrGunllod/GrindX/issues/14
**Branch:** `feat/migrations-branch-labels` (a partir de `Develop`)
**Contexto:** incidente de 15/12/2026 — `alembic_version` apontando para revisions de módulo (101/111) cujos arquivos se perderam entre deploys/atualizações → `Can't locate revision` bloqueou o deploy. Recuperação manual: `DELETE FROM alembic_version WHERE version_num <> '023a4c5d6e7f'` + `make migrate`. Auditoria: `docs/Revisions/REVISAO-SEGURANCA-2026-12.md`.

---

## Intent e o porquê

Módulos instalados via import têm suas migrations copiadas para `apps/api-postgres/alembic/versions/` — a mesma pasta das migrations do sistema — e encadeadas linearmente no head nativo. O fluxo de atualização apaga/arquiva migrations antigas do módulo; se o `alembic_version` ainda aponta para uma delas (ou se arquivos se perdem entre deploys), todo comando alembic quebra com `Can't locate revision` e o deploy fica travado.

A correção usa **branch labels nativos do Alembic**: migrations de módulo vivem em pasta própria, formam branch independente com rótulo `mod_<nome>`, e o `alembic_version` passa a guardar uma linha por head (comportamento nativo com múltiplos heads). Nada de infra nova — apenas o Alembic usado do jeito que ele foi feito para isso.

## Goals

1. Migrations de módulo gravadas em `apps/api-postgres/alembic/modulos/<nome>/versions/` com `branch_labels = "mod_<nome>"`, não mais em `versions/`.
2. `version_locations` do `alembic.ini` atualizado dinamicamente pelo import (e limpo pela remoção).
3. Atualização de módulo **nunca apaga migration aplicada** — revisões antigas permanecem encontráveis; nada de revision órfã ao trocar de versão.
4. `make migrate` / `manage_db.py upgrade heads` / import aplica sistema + módulos numa passada (`upgrade heads`).
5. `alembic heads` / `alembic history` distinguem sistema de módulos (nativo com branch labels).
6. Re-import sobre banco com tabelas de módulo já existentes (estado atual de prod/dev) adota o estado via `alembic stamp` em vez de falhar no `CREATE TABLE`.
7. Revision não resolvida → mensagem de erro clara com instrução de recuperação (em vez de `Can't locate revision` cru).
8. Desinstalação remove a linha da branch em `alembic_version` (SQL direto) — senão recriaria o incidente.
9. Docs: `DATABASE.md`, `IMPORTACAO.md`, `AGENTS.md` + procedimento de emergência registrado.
10. Testes unitários do novo layout + cenário de atualização com migrations encadeadas.

## Non-goals

- `version_table` separada por módulo (issue lista como fora de escopo).
- **Persistência em container**: hoje o projeto roda da raiz do repo (dev), onde os arquivos mutados pelo import (`alembic.ini`, `alembic/modulos/`, `main.py`) vivem na árvore do git e persistem. Quando a conteinerização voltar a ser testada, a montagem de volumes para esses caminhos (`compose.yaml`) deve ser reavaliada — fora do escopo agora. A mensagem de recuperação de revision órfã (§5) é a rede de segurança para perda de arquivos.
- **Módulos já exportados** (pop_docs etc.): cada um carrega a cópia antiga do `export.py` no próprio repositório, fora do alcance daqui. O usuário repassa os módulos individualmente contra a skill atualizada e faz o re-import após atualizar o prod.
- Migrations do sistema rotuladas; core continua sem branch label (branch "raiz").
- Dependência entre módulos (migration do módulo B dependendo de tabelas do módulo A): todos os módulos forka do head nativo do sistema. Se um módulo precisar de tabela de outro, o import falha com erro claro do PostgreSQL e o caso fica documentado como limitação. `shortcut:` dependência inter-módulo, se um dia existir, encadear manualmente o `down_revision` no zip.
- Downgrade automático na desinstalação (tabelas ficam; quem quiser remover, remove manualmente).

## Constraints (AGENTS.md / repo)

- Migration nova nunca edita migration já mergeada em `main`.
- `PYTHONPATH=packages` em todo comando manual (o import já faz isso em `_alembic_env()`).
- Pre-push: `make test-all` + `ruff format packages/ apps/` + `ruff check --fix . && ruff check .`.
- `main` só recebe merge de `Develop`; branch `feat/*` → `Develop`.
- Ruff select E, F, I (ignore E501).

## Estado do banco que o código encontra

- Prod (192.168.25.39) e dev (gxdev): `alembic_version` com **uma única linha** `025b1c2d3e4f` (head nativo); tabelas de módulos existem, órfãs de chain por decisão. Módulos serão re-importados atualizados — o import precisa lidar com isso (adoção via stamp).
- Deploys novos: banco limpo; `upgrade heads` aplica sistema + módulos, ordenado por dependência (module branch depende do head nativo no momento da criação).

---

## Approaches considerados

### A1 — `version_locations` dinâmico via `alembic.ini` editado no import (escolhido)

O import (e a remoção) mantém duas linhas no `apps/api-postgres/alembic.ini`:

```ini
version_path_separator = os
version_locations = %(here)s/alembic/versions %(here)s/alembic/modulos/<nome>/versions
```

**Por quê:** o Alembic cria o `ScriptDirectory` **antes** de rodar `env.py` — configurar `version_locations` dentro do `env.py` não afeta `history`/`heads` (que nem rodam `env.py`). O `alembic.ini` não aceita glob. Editar o ini no import segue o padrão da casa (o import já edita `main.py`, `dependencies.py` e `alembic/env.py`), funciona igual para o CLI puro do operador, para `manage_db.py`, para o subprocess do import e para o runner em background do `import_router`. Na remoção, se a lista volta a ter só o core, as duas linhas saem do ini.

Trade-off: arquivo versionado ganha entradas por módulo importado (diff visível no git) — aceitável; é o mesmo modelo mental de `main.py` hoje.

### A2 — `version_locations` injetado programaticamente (descartado)

`manage_db.py` e `_alembic_env()` escaneariam `alembic/modulos/*/versions` e setariam a opção via `Config.set_main_option`. Rejeitado: `alembic history`/`heads` do operador (CLI puro) ignoraria os diretórios de módulo, e o comportamento dependeria de qual entrypoint chamou.

### B1 — Branches independentes forking do head nativo (escolhido)

Primeira migration do módulo: `down_revision = <head nativo>` + `branch_labels = "mod_<nome>"`. Demais migrations do mesmo zip: `down_revision = <revision anterior do módulo>`, mesmo label. Módulos novos sempre forka do **head nativo do sistema**, nunca do head de outro módulo.

**Por quê:** branches independentes podem ser aplicadas/destampadas/desinstaladas sem afetar vizinhos; `upgrade heads` resolve a ordem por dependência (todas dependem do core). Encadear no head "atual" (que pode ser head de outro módulo) recriaria o acoplamento que causou o incidente.

Trade-off: módulo que precisa de tabela de outro módulo não é suportado (non-goal, documentado).

### B2 — Cadeia linear única com label só no fim (descartada)

Manteria o acoplamento entre módulos e não permitiria `upgrade mod_<nome>@head` nem separação em `history`.

### C1 — Adoção de tabelas órfãs via `stamp` no re-import (escolhida)

No import, quando o `alembic_version` não tem nenhuma linha da branch do módulo:

- verifica em `information_schema.tables` as tabelas do `module.json` (`tables`):
  - **nenhuma existe** → instalação normal: grava migrations, `upgrade heads` aplica;
  - **todas existem** → adoção: grava migrations e roda `alembic stamp mod_<nome>@head` — o Alembic passa a rastrear a branch como aplicada sem rodar `CREATE TABLE` sobre tabela existente. Log/step explícito avisando: mudanças de schema da nova versão além das já aplicadas ficam pendentes para revisão manual;
  - **parcial** → falha com instrução (estado inconsistente; nem stamp nem create é seguro).
- **`tables` ausente/vazio no manifest** → recusa com instrução ("adicione `tables` ao module.json") — sem a lista não há como decidir entre stamp e create de forma segura, e adivinhar recriaria o incidente (fail-safe do builder check).

### C2 — Refazer migrations idempotentes (descartada)

Exigiria reescrever os templates da skill e confiar em `CREATE TABLE IF NOT EXISTS` + guardas em tudo — frágil e esconde drift.

### C3 — Recusar re-import com instrução manual (descartada)

Obrigaria SQL manual a cada re-import em prod — é exatamente o que a issue quer eliminar.

---

## O design

### 1. Layout de gravação (`copy_migration` reescrito)

```
apps/api-postgres/alembic/
├── versions/                      # só migrations do sistema (nunca de módulo)
└── modulos/<module_name>/versions/  # migrations do módulo, com branch_labels
```

Casos decididos por comparação entre `alembic_version` (todas as linhas) e as revisions conhecidas:

- **Branch do módulo aplicada** (alguma linha ∈ revisions do módulo): a maior revision do módulo presente no banco é o head aplicado. Migrations além dela no disco são arquivadas (não aplicadas). Novas migrations do zip encadeiam a partir desse head aplicado.
- **Branch não aplicada, banco só tem revisions conhecidas**: encadeia nova cadeia a partir do head nativo; migrations antigas do módulo no disco são arquivadas em `import/.backup/unapplied_migrations/`.
- **Banco tem revision desconhecida** (não está em `versions/` nem no dir do módulo): `RuntimeError` com instrução de recuperação (ver §5). Este é o caso "incidente" — agora com mensagem clara.
- **Banco sem `alembic_version`/vazio**: instalação do zero, encadeia no head nativo.

O `_rewrite_migration` passa a escrever também:

```python
revision: str = "101"
down_revision: str | None = "025b1c2d3e4f"
branch_labels: str | list[str] = "mod_custo"
```

**Numeração global única** (decisão do builder check): todos os módulos defaultam `migration_start_number=100`, e o Alembic (verificado em 1.18/1.20) **sobrescreve silenciosamente** revision IDs duplicados entre `version_locations` — o primeiro módulo "sumiria" do mapa. O guard de numeração (`_highest_numbered`) passa a escanear o core `versions/` **e todos** `alembic/modulos/*/versions`, garantindo que cada nova revision seja globalmente única. O número inicial do manifest continua sendo o piso (`max(start_num + applied_count, maior_número_global + 1)`). Migrations legadas do layout antigo que sobreviverem em `versions/` são arquivadas no import (não recriadas). A transição do layout legado é **lazy, por módulo** (na re-importação); nenhum passo único de conversão em prod — arquivos legados em `versions/` coexistem até o módulo ser re-importado.

### 2. `alembic.ini` dinâmico

Funções novas em `import_module.py`:

- `_register_version_location(module_name)` — no import: garante `version_path_separator = os` e adiciona `%(here)s/alembic/modulos/<nome>/versions` a `version_locations` (cria a linha se for o primeiro módulo; o core `%(here)s/alembic/versions` fica sempre presente).
- `_unregister_version_location(module_name)` — na remoção: tira a entrada; se sobra só o core, remove as duas linhas.

Idempotentes (re-executar não duplica). Editadas via configparser? **Não** — configparser reescreve o arquivo inteiro e destruiria comentários/formato. Manipulação por linha, como o código já faz em `_clean_requirements_txt`/`_clean_registrations`.

### 3. Execução das migrations

A decisão **stamp vs upgrade vive num único lugar** (decisão do builder check): `run_migrations(module_name, tables)` lê o estado do banco — se não há linha da branch do módulo e as tabelas do manifest já existem todas, roda `alembic stamp mod_<nome>@head`; senão, `alembic upgrade heads`. As duas rotas de execução chamam esse mesmo caminho:

- `run_migrations()` (import, CLI e in-process): idem.
- `import_router._run_migrations_background`: idem (+ `_alembic_env()` no subprocess, que hoje falta).
- `Makefile migrate` e `manage_db.py`: já usam `upgrade heads` — intocados (docstring do `manage_db.py` atualizada de exemplo).

Requisito de versão: `alembic>=1.13.1` (já fixado no `requirements.txt`; venv em 1.20.1) suporta branch labels, `version_path_separator`, `version_locations` múltiplo e `alembic_version` multi-linha. Sem bump.

### 4. Atualização de módulo (critério 2)

Com o layout novo, a atualização **nunca apaga migration aplicada**: o dir do módulo acumula as migrations; a branch no banco continua resolvendo. O caso "zip mais novo com migrations renumeradas" é coberto pelo caso "branch não aplicada" (arquiva antigas) ou "branch aplicada" (acrescenta as novas). O `rollback` e `_remove_new_migrations` passam a operar sobre `alembic/modulos/<nome>/versions/`.

### 5. Erro de revision não resolvida (critério 5)

Mensagem única reutilizada em três pontos (subprocess do import, background runner, `copy_migration`):

```
O banco referencia a revision '<rev>', que não existe nos arquivos de migração.
Recuperação de emergência (identifique antes as revisions órfãs com `alembic history --verbose` ou
compare `SELECT version_num FROM alembic_version` com `alembic heads`):
  DELETE FROM alembic_version WHERE version_num IN ('<órfãs>');
  make migrate
```

No `run_migrations`/background runner: se o stderr do subprocess contém `Can't locate revision`, a mensagem acima é anexada ao erro.

### 6. Desinstalação (`remove_module`)

- Lê as revisions do módulo (do dir do módulo **e** do scan legado em `versions/`) **antes** de apagar arquivos.
- Apaga dir `alembic/modulos/<nome>/`, migrations legadas em `versions/`, entrada do ini.
- `DELETE FROM alembic_version WHERE version_num IN (<revisions do módulo>)` — SQL direto (padrão já usado em `_get_db_current_revision`). Seguro: branches são independentes, nenhuma outra branch depende delas.
- Se o banco estiver inalcançável: a remoção dos arquivos é abortada antes (ordem: primeiro limpa o registro, depois os arquivos) — nunca sai com revision órfã no banco.

### 7. Env.py

Nenhuma mudança: `env.py` só precisa dos models para autogenerate, e o `ScriptDirectory` vem do ini.

### 8. Skill create-standalone-module — um único caminho de instalação

Impacto verificado: `templates/postgres/migration.py` já tem linha `branch_labels = None` (o `_rewrite_migration` a reescreve) e `templates/postgres/module.json` já tem `tables` (exigido pelo fail-safe do §C1) — **sem mudanças**. O problema é o `templates/shared/export.py`: a ação default (`export`) instala direto no monorepo, gravando migration em `alembic/versions/` **sem branch label** — um bypass vivo que recriaria o incidente, e em contradição com o SKILL.md da própria skill ("o script só empacota"). Decisão: **remover** do template as ações de instalação direta (`export`/`uninstall` e funções auxiliares), restando `package` + `--dry-run`; o único caminho de instalação vira o `import_module.py`. Atualizar SKILL.md (§4 e parâmetro 12) e o AGENTS.md do template (referência a `make export`). Módulos já exportados ficam fora do escopo (repassados individualmente pelo usuário no re-import).

---

## Arquivos tocados

| Arquivo | Mudança |
|---|---|
| `apps/api-postgres/scripts/import_module.py` | `copy_migration` reescrito (per-module dir + branch_labels + numeração global única + casos de banco), `_get_db_revisions` (todas as linhas), `_register/_unregister_version_location`, `_module_tables_state`, `run_migrations(module_name, tables)` decidindo stamp vs upgrade, tratamento de erro de revision órfã, `remove_module` atualizado (limpa row + dir + ini), rollback/`_remove_new_migrations` no dir novo |
| `apps/api-postgres/app/routers/import_router.py` | `_run_migrations_background` → `upgrade heads` + anexo de instrução de recuperação no stderr |
| `apps/api-postgres/alembic.ini` | recebe `version_path_separator`/`version_locations` **pelo import** (nada manual no repo) |
| `apps/api-postgres/manage_db.py` | docstring (exemplo `upgrade head` → `heads`) |
| `.opencode/skills/create-standalone-module/templates/shared/export.py` | **remover as ações de instalação direta** (`export` default, `uninstall` e as funções `copy_*`/`register_*`/`unregister_*`/`remove_*`/`run_migrations`) — o código passa a obedecer o SKILL.md ("só empacota"); resta `package` + `--dry-run`. Elimina o bypass que gravaria migration em `alembic/versions` sem branch label |
| `.opencode/skills/create-standalone-module/SKILL.md` | §4: dev não gera/ajusta revision ID (o import renumera, encadeia e rotula); parâmetro 12 (`migration_start_number` = piso, numeração global evita colisão); §7: nota do novo layout no import (`alembic/modulos/<nome>/versions/` + `branch_labels = "mod_<nome>"`) |
| `.opencode/skills/create-standalone-module/templates/shared/AGENTS.md` | correção da referência ao `make export` (não existe mais; instalação é via import) |
| `apps/api-postgres/tests/test_import_migrations_branches.py` | **novo** — testes unitários (tmp dirs, monkeypatch de env/DATABASE_URL) |
| `docs/DATABASE.md` | seção branches: layout, comandos por módulo, adoção via stamp, **procedimento de emergência** |
| `docs/IMPORTACAO.md` | novo fluxo de gravação/atualização/desinstalação |
| `AGENTS.md` | bullet de arquitetura (layout de migrations de módulo + `upgrade heads`) |
| `README.md` | linha do `make migrate` (comportamento com módulos) |

## O que fica para o builder

- Nomes exatos das helpers e ordem de funções dentro de `import_module.py` (seguir o estilo do arquivo).
- Formato exato das asserções dos testes (unit, sem banco real; SQLite/simulação de `alembic_version` via monkeypatch das funções de leitura de revisão).
- Um teste pequeno para o `_register/_unregister_version_location` (idempotência) e para a mensagem de recuperação.
- Registro do `make test-all` + ruff no final, e atualização dos 4 docs listados.

## Verificação (critérios de aceite da issue)

1. ✅ Import novo grava em `alembic/modulos/<nome>/versions/` com `branch_label` (teste unitário).
2. ✅ Atualização mantém migrations antigas encontráveis (teste do cenário encadeado + nunca-apagar).
3. ✅ `make migrate` / `manage_db.py upgrade heads` aplica tudo numa passada (comportamento preservado — Makefile já usa `heads`; subprocesss migrados).
4. ✅ `alembic heads`/`history` distinguem sistema de módulos (nativo — verificado com o alembic no dir do módulo de teste).
5. ✅ Revision não resolvida → mensagem com instrução de recuperação (teste).
6. ✅ Docs atualizados.
7. ✅ Testes unitários do layout + atualização com migrations encadeadas.
