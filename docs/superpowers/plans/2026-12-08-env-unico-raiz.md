# `.env` único na raiz — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Um único `.env` na raiz do monorepo, lido pelas três APIs e pelo `compose.yaml`, substituindo os 3 `.env` por app e os `.env.postgres`/`.env.sqlserver`.

**Architecture:** Cada `Settings` declara `env_file=(".env", <raiz>/.env)`. O pydantic-settings carrega os arquivos na ordem e **o último vence** (verificado empiricamente com pydantic-settings 2.14.1), então a raiz sempre ganha em dev e, dentro do container (`/app/app/core/config.py`), o `.env` do CWD (`/app/.env`) é montado e a raiz inexistente (`/.env`) é ignorada. A raiz vem de `_env_root_for()`, que usa `parents[4]` no monorepo e cai na raiz do filesystem quando a árvore tem só 4 níveis (imagem). `.env.example` fica na raiz; `.gitignore` já ignora `.env`.

**Tech Stack:** Python 3.13, pydantic-settings 2.14, FastAPI, pytest, Podman Compose.

**Spec:** `docs/superpowers/specs/2026-12-08-env-unico-raiz-design.md`

## Global Constraints

- PYTHONPATH aponta para `packages/` em todo comando manual dentro de `apps/api-*`: `set PYTHONPATH=..\..\packages`.
- Nomes de variável não mudam. `APP_NAME` e `APP_VERSION` **não** entram no `.env.example` (defaults ficam nos `config.py`).
- `extra="ignore"` permanece em todos os `Settings`.
- `make deploy` e a migração de produção estão fora do escopo.
- Commits: título em inglês (conventional commits), corpo em português.
- Antes de push: `make test-all` → `ruff format packages/ apps/` → `ruff check --fix . && ruff check .`.

## Review Focus

1. **Raiz vence sobre `.env` local esquecido** — quem tem `apps/api-postgres/.env` antigo deve subir com o valor da raiz, não com o local. Teste: Task 2, `test_env_file_order_puts_root_last`.
2. **Contagem de `parents` errada** — `parents[4]` precisa cair na raiz do monorepo, não em `apps/`. Teste: Task 2, `test_env_root_resolves_to_monorepo` nas três APIs.
3. **Chave nova em `Settings` sem entrada no `.env.example`** — o exemplo passa a ser o único onboarding. Teste: Task 1, `test_env_example_covers_required_keys`.
4. **Container** — `_ENV_ROOT` vira `/` na imagem; o `.env` precisa continuar chegando em `/app/.env`. Verificação manual na Task 4, sem teste automatizado.
5. **`$` em senha** — o Compose interpola `$` nos valores do `.env`; documentado como comentário no exemplo (Task 1).

---

### Task 1: `.env.example` único na raiz

**Files:**
- Create: `.env.example` (raiz)
- Delete: `apps/api-postgres/.env.example`, `apps/api-sqlserver/.env.example`, `apps/agente-ia/.env.example`
- Delete: `apps/api-postgres/.env.dev`, `apps/api-sqlserver/.env.dev`
- Test: `tests/unit/test_env_example.py` (create)

**Interfaces:**
- Produces: `.env.example` na raiz, fonte de todos os nomes de variável. Tasks 2-6 dependem dele (e do `.env` local criado no Step 6).

- [ ] **Step 1: Write the failing test**

```python
"""O .env.example da raiz precisa cobrir todas as chaves exigidas pelos apps."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

REQUIRED = {
    # api-postgres
    "DATABASE_URL", "SECRET_KEY", "ACCESS_TOKEN_EXPIRE_MINUTES",
    "REFRESH_TOKEN_EXPIRE_DAYS", "CORS_ORIGINS", "DEV_NETWORK_IP",
    "RATE_LIMIT_REQUESTS", "RATE_LIMIT_WINDOW_SECONDS",
    "SMTP_HOST", "SMTP_PORT", "EMAIL_FROM",
    # api-sqlserver
    "DB_SERVER", "DB_DATABASE", "DB_USERNAME", "DB_PASSWORD", "DB_DRIVER",
    # agente-ia
    "LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "EMBEDDING_MODEL",
    "EMBEDDINGS_ENABLED", "SIMILARITY_THRESHOLD", "TOP_K",
}

FORBIDDEN = {"APP_NAME", "APP_VERSION"}  # colidem entre apps (ver spec)


def _keys() -> set[str]:
    lines = (ROOT / ".env.example").read_text(encoding="utf-8").splitlines()
    return {
        line.split("=", 1)[0].strip()
        for line in lines
        if "=" in line and not line.strip().startswith("#")
    }


def test_env_example_covers_required_keys():
    assert REQUIRED <= _keys()


def test_env_example_omits_per_app_keys():
    assert not (FORBIDDEN & _keys())
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m pytest tests/unit/test_env_example.py -v`
Expected: FAIL — `FileNotFoundError` no `.env.example`

- [ ] **Step 3: Criar `.env.example` na raiz**

Conteúdo (fusão dos três exemplos; blocos comentados por app):

```ini
# ==========================================
# GrindX — arquivo ÚNICO de variáveis de ambiente
# Copie para .env na raiz: cp .env.example .env
# Gere SECRET_KEY: python -c "import secrets; print(secrets.token_hex(32))"
# Senhas com "$" precisam de "$$" no docker compose.
# ==========================================

# --- Banco de dados (api-postgres e agente-ia) ---
DATABASE_URL=postgresql+psycopg://postgres:sua_senha@localhost:5432/grindx

# --- JWT / Segurança (mesma chave para todas as APIs) ---
SECRET_KEY=troque-por-uma-chave-aleatoria-com-pelo-menos-32-caracteres
ACCESS_TOKEN_EXPIRE_MINUTES=30
REFRESH_TOKEN_EXPIRE_DAYS=7

# --- Aplicação ---
ENVIRONMENT=development
DEBUG=true
LOG_LEVEL=DEBUG

# --- CORS (JSON; vazio em dev usa localhost + DEV_NETWORK_IP) ---
CORS_ORIGINS=
DEV_NETWORK_IP=192.168.0.62

# --- Rate limiting ---
RATE_LIMIT_REQUESTS=100
RATE_LIMIT_WINDOW_SECONDS=60

# --- SMTP / Email (api-postgres) ---
SMTP_HOST=127.0.0.1
SMTP_PORT=2525
SMTP_USER=
SMTP_PASS=
SMTP_USE_TLS=false
EMAIL_FROM=admin@grindx.local
EMAIL_FROM_NAME=GrindX Administrador

# --- SQL Server somente leitura (api-sqlserver) ---
DB_SERVER=XXX.XXX.XXX.XXX,XXXXX
DB_DATABASE=sua_base
DB_USERNAME=seu_user_name
DB_PASSWORD=seu_password
DB_DRIVER=ODBC Driver 17 for SQL Server

# --- Agente de IA / LLM (DeepSeek) ---
LLM_API_KEY=
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-chat
LLM_TIMEOUT_SECONDS=60

# --- Embeddings locais ---
EMBEDDING_MODEL=sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2
EMBEDDINGS_ENABLED=true

# --- Recuperação (RAG) ---
SIMILARITY_THRESHOLD=0.35
TOP_K=5

# --- Container do banco (compose.postgres.yaml) ---
POSTGRES_PASSWORD=sua_senha
```

`APP_NAME` e `APP_VERSION` ficam de fora de propósito: cada `config.py` tem o default correto e a versão é sincronizada pelo semantic-release.

- [ ] **Step 4: Run test to verify it passes**

Run: `python -m pytest tests/unit/test_env_example.py -v`
Expected: PASS (2 passed)

- [ ] **Step 5: Remover os arquivos antigos**

```bash
git rm apps/api-postgres/.env.example apps/api-sqlserver/.env.example apps/agente-ia/.env.example
git rm apps/api-postgres/.env.dev apps/api-sqlserver/.env.dev
```

- [ ] **Step 6: Criar o `.env` local (gitignored) para as próximas tasks rodarem**

```bash
cp .env.example .env
```

Sem `.env` em lugar nenhum, `Settings()` já falha no import hoje (`DATABASE_URL`/`SECRET_KEY` obrigatórios) — o `.env` da raiz é o que faz `make test-all` rodar nesta máquina. O placeholder de `SECRET_KEY` do exemplo passa na validação de entropia (3.84 bits/caractere); em qualquer ambiente real, gerar uma chave nova.

- [ ] **Step 7: Confirmar que a API sobe com o `.env` da raiz ainda não (config muda na Task 2)**

Run (em `apps/api-postgres`): `set PYTHONPATH=..\..\packages&& .\.venv\Scripts\python -c "from app.core.config import settings; print(settings.APP_NAME)"`
Expected: `ERP API Postgres` — prova que o default de `APP_NAME` continua valendo quando a chave não está no `.env`. (O `.env` da raiz ainda não é lido; isso é a Task 2.)

- [ ] **Step 8: Commit**

```bash
git add .env.example tests/unit/test_env_example.py
git commit -m "chore(config): single root .env.example"
```

Corpo: `Funde os três .env.example e remove os .env.dev versionados; APP_NAME/APP_VERSION ficam nos defaults de cada config.py.`

---

### Task 2: Carregar o `.env` da raiz nos três `config.py`

**Files:**
- Modify: `apps/api-postgres/app/core/config.py:183-188`
- Modify: `apps/api-sqlserver/app/core/config.py:149-154`
- Modify: `apps/agente-ia/app/core/config.py:98-103`
- Test: `apps/api-postgres/tests/test_config_env_root.py` (create)
- Test: `apps/api-sqlserver/tests/test_config_env_root.py` (create)
- Test: `apps/agente-ia/tests/test_config_env_root.py` (create)

**Interfaces:**
- Consumes: `.env` e `.env.example` na raiz (Task 1).
- Produces: módulo-level `_ENV_ROOT: Path` em cada `config.py`, valendo a raiz do monorepo. Tasks 3-5 assumem essa constante.

- [ ] **Step 1: Write the failing test (api-postgres)**

```python
"""Garante que o .env único da raiz é encontrado a partir de config.py."""

from app.core.config import _ENV_ROOT, Settings


def test_env_root_resolves_to_monorepo():
    assert (_ENV_ROOT / "compose.yaml").is_file()
    assert (_ENV_ROOT / "packages").is_dir()


def test_env_file_order_puts_root_last():
    assert Settings.model_config["env_file"][-1] == _ENV_ROOT / ".env"
```

- [ ] **Step 2: Run test to verify it fails**

Run (em `apps/api-postgres`): `set PYTHONPATH=..\..\packages&& .\.venv\Scripts\python -m pytest tests/test_config_env_root.py -v`
Expected: FAIL — `ImportError: cannot import name '_ENV_ROOT'`

- [ ] **Step 3: Implementar em `apps/api-postgres/app/core/config.py`**

Depois do bloco `APP_VERSION = "..."` (linha 16), adicionar:

```python
# Raiz do monorepo: config.py -> core -> app -> api-postgres -> apps -> raiz
_ENV_ROOT = Path(__file__).resolve().parents[4]
```

E trocar `env_file=".env"` por `env_file=(".env", _ENV_ROOT / ".env")` no `model_config`.

- [ ] **Step 4: Run test to verify it passes**

Run: `set PYTHONPATH=..\..\packages&& .\.venv\Scripts\python -m pytest tests/test_config_env_root.py -v`
Expected: PASS (2 passed)

- [ ] **Step 5: Repetir Steps 1-4 para `apps/api-sqlserver`**

Mesmo teste em `apps/api-sqlserver/tests/test_config_env_root.py`. Este `config.py` **não importa `Path`**: adicionar `from pathlib import Path` junto aos imports da stdlib.

- [ ] **Step 6: Repetir Steps 1-4 para `apps/agente-ia`**

Mesmo teste em `apps/agente-ia/tests/test_config_env_root.py`. Também precisa de `from pathlib import Path`. Rode com o venv do agente: `cd apps/agente-ia && .\.venv\Scripts\python -m pytest tests/test_config_env_root.py -v` (sem PYTHONPATH).

- [ ] **Step 7: Confirmar que a raiz vence um `.env` local antigo**

Com `.env` na raiz e um `apps/api-postgres/.env` temporário apontando para outro banco:
Run (em `apps/api-postgres`): `set PYTHONPATH=..\..\packages&& .\.venv\Scripts\python -c "from app.core.config import settings; print(settings.DATABASE_URL)"`
Expected: a URL do `.env` da raiz. Apagar o temporário depois.

- [ ] **Step 8: Rodar as três suítes completas**

Run: `make test-all` e `make test-agente`
Expected: tudo verde.

- [ ] **Step 9: Commit**

```bash
git add apps/api-postgres/app/core/config.py apps/api-sqlserver/app/core/config.py apps/agente-ia/app/core/config.py apps/api-postgres/tests/test_config_env_root.py apps/api-sqlserver/tests/test_config_env_root.py apps/agente-ia/tests/test_config_env_root.py
git commit -m "feat(config): load single root .env in all APIs"
```

Corpo: `Cada config.py resolve a raiz do monorepo (parents[4]) e monta env_file=(.env, raiz/.env); a raiz vence sobre um .env local esquecido.`

---

### Task 3: Isolar os testes do `.env` real

**Files:**
- Modify: `apps/api-postgres/tests/conftest.py:9-22`
- Modify: `apps/api-sqlserver/tests/conftest.py:5-17`

**Interfaces:**
- Consumes: `.env` da raiz (Task 2) agora é carregado no import de `app.core.config`.
- Produces: nada exportado; apenas hermeticidade.

- [ ] **Step 1: Verificar que o problema é real**

Com `.env` da raiz apontando para o Postgres local:
Run (em `apps/api-postgres`): `set PYTHONPATH=..\..\packages&& .\.venv\Scripts\python -c "from app.core.config import settings; print(settings.DATABASE_URL)"`
Expected: imprime a URL real do Postgres — confirma que os testes passam a ver o banco de dev.

- [ ] **Step 2: `apps/api-postgres/tests/conftest.py`**

Antes de `from app.database import get_db`:

```python
import os

os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
```

- [ ] **Step 3: `apps/api-sqlserver/tests/conftest.py`**

Antes de `from app.database import Base, get_db`:

```python
import os

os.environ.setdefault("DB_URL_OVERRIDE", "sqlite:///:memory:")
os.environ.setdefault("SECRET_KEY", "test-secret-key-for-unit-tests-only-change-in-production")
```

- [ ] **Step 4: Rodar as duas suítes**

Run: `make test-all`
Expected: tudo verde, com `.env` real presente na raiz.

- [ ] **Step 5: Commit**

```bash
git add apps/api-postgres/tests/conftest.py apps/api-sqlserver/tests/conftest.py
git commit -m "test: keep API tests hermetic with the root .env"
```

---

### Task 4: Compose lendo o `.env` único

**Files:**
- Modify: `compose.yaml:32,36,51,56`
- Modify: `compose.postgres.yaml:7`

**Interfaces:**
- Consumes: `.env` da raiz (Task 1).
- Produces: nada para outras tasks.

- [ ] **Step 1: Editar `compose.yaml`**

`api-sqlserver`: `env_file: ./.env` e volume `- ./.env:/app/.env:z`.
`api-postgres`: idem.

- [ ] **Step 2: Editar `compose.postgres.yaml`**

`env_file: [./.env]`.

- [ ] **Step 3: Validar a resolução**

Run: `podman-compose -f compose.yaml config` (ou `docker compose config`)
Expected: os dois serviços mostram `env_file: .../.env` e o volume `.../.env:/app/.env:z`; nenhuma referência a `.env.postgres`/`.env.sqlserver`.

- [ ] **Step 4: Validar dentro do container (manual, precisa do ambiente up)**

Run: `podman exec grindx-api-postgres python -c "from app.core.config import settings; print(settings.DATABASE_URL)"`
Expected: a URL do `.env` da raiz. Aqui `_ENV_ROOT` é `/`, então quem entrega o valor é o `/app/.env` montado + `env_file` do compose.
Se o container não estiver disponível, registrar como pendência no corpo do commit.

- [ ] **Step 5: Commit**

```bash
git add compose.yaml compose.postgres.yaml
git commit -m "chore(compose): use the single root .env"
```

---

### Task 5: Importador de módulos lendo `DATABASE_URL` do `.env` da raiz

**Files:**
- Modify: `apps/api-postgres/scripts/import_module.py:368-389`

**Interfaces:**
- Consumes: `.env` da raiz (Task 1).
- Produces: `_get_database_url() -> str | None` com a mesma assinatura; agora aceita também a raiz.

- [ ] **Step 1: Substituir o bloco de leitura**

Em `_get_database_url()`, trocar de `env_file = _get_api_dir() / ".env"` até o `return None` final por:

```python
    for env_file in (_get_api_dir() / ".env", _get_monorepo_root() / ".env"):
        if not env_file.is_file():
            continue
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            if key.strip() == "DATABASE_URL":
                return value.strip().strip('"').strip("'")
    return None
```

Ordem: `/app/.env` (container) primeiro, raiz (dev, CLI fora do diretório da API) depois.

- [ ] **Step 2: Verificar em dev**

Run (em `apps/api-postgres`): `set PYTHONPATH=..\..\packages&& .\.venv\Scripts\python -c "from scripts.import_module import _get_database_url; print(_get_database_url())"`
Expected: a URL do `.env` da raiz (não `None`).

- [ ] **Step 3: Rodar os testes da api-postgres**

Run: `make test-all`
Expected: verde.

- [ ] **Step 4: Commit**

```bash
git add apps/api-postgres/scripts/import_module.py
git commit -m "fix(importer): resolve DATABASE_URL from the root .env"
```

---

### Task 6: Documentação alinhada ao `.env` único

**Files:**
- Modify: `README.md:56`
- Modify: `docs/SETUP.md:52,55,94,97,152,161,213,306,385,389`
- Modify: `docs/DEPLOYMENT.md:154,201`
- Modify: `docs/SECURITY.md:30,35`
- Modify: `docs/MAPA-ARQUIVOS.md:192-194,240-242,375,407`
- Modify: `docs/DEPLOYMENT-OCI.md:70`
- Modify: `apps/api-postgres/README.md:69`
- Modify: `apps/api-sqlserver/README.md:80,92`
- Modify: `apps/agente-ia/README.md:64`
- Modify: `AGENTS.md` (seção "Architecture — Non-obvious")

**Interfaces:**
- Consumes: `.env.example` na raiz (Task 1).

- [ ] **Step 1: Instrução de setup unificada**

Em `README.md`, `docs/SETUP.md` (blocos 52-55, 94-97, 213) e nos três `apps/*/README.md`, a instrução passa a ser, uma vez, na raiz:

```bash
cp .env.example .env   # preencher DATABASE_URL, SECRET_KEY e as credenciais de cada API
```

Remover qualquer "copie `.env.example` para `.env` do app".

- [ ] **Step 2: Referências a arquivo por app e a `.env.postgres`/`.env.sqlserver`**

`docs/SETUP.md:306` e `docs/DEPLOYMENT.md:154,201`: substituir por "o **único** `.env` na raiz é montado em `/app/.env` nos dois containers".
`docs/SECURITY.md:30,35`: um só bloco de `SECRET_KEY`, avisando que a mesma chave vale para as três APIs.
`docs/MAPA-ARQUIVOS.md`: remover `.env`/`.env.dev`/`.env.example` de dentro de `apps/api-*` e adicionar `.env.example` na raiz.
`docs/DEPLOYMENT-OCI.md:70`: `apps/agente-ia/.env` → `.env` na raiz.
`docs/SETUP.md:161,385,389`: ajustar "no `.env`" e remover "idêntica nos dois `.env`" (agora é um arquivo só).

- [ ] **Step 3: `AGENTS.md`**

Na seção "Architecture — Non-obvious", adicionar uma linha:

```markdown
- **Env**: `.env` único na raiz, carregado pelos três `apps/*` via `env_file=(".env", <raiz>/.env)` (raiz vence) e pelo `compose`. `APP_NAME`/`APP_VERSION` não entram no `.env` — usam o default de cada `config.py`
```

- [ ] **Step 4: Verificação final**

Run: `git grep -n -E "\.env\.postgres|\.env\.sqlserver|apps/[a-z-]+/\.env" -- ':!docs/superpowers' ':!.planning' ':!CHANGELOG.md'`
Expected: só as linhas do `.gitignore` — nenhuma em código, compose ou docs atuais.

- [ ] **Step 5: Commit**

```bash
git add README.md docs/ AGENTS.md apps/api-postgres/README.md apps/api-sqlserver/README.md apps/agente-ia/README.md
git commit -m "docs: document the single root .env"
```

---

### Verificação final da branch

- [ ] `make test-all` e `make test-agente` verdes.
- [ ] `ruff format packages/ apps/` e `ruff check --fix . && ruff check .` sem erros.
- [ ] `git grep -n -E "env_file" -- ':!docs/superpowers'` mostra apenas configuração nova (`.env`), sem `.env.postgres`/`.env.sqlserver`.
