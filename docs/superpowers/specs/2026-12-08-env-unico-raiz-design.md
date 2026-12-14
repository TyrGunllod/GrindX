# Design — `.env` único na raiz do projeto

**Issue:** #11 `fix/.env-unico-na-raiz`

> "Alterar para o .env ficar na raiz do projeto, e ser único para todo o sistema."

**Status:** aguardando aprovação

---

## 1. Por que

Hoje a configuração está espalhada em 5 arquivos e 2 modelos mentais diferentes:

| Arquivo | Quem lê | Como |
|---|---|---|
| `apps/api-postgres/.env` | api-postgres (dev/manual) | `env_file=".env"` relativo ao CWD |
| `apps/api-sqlserver/.env` | api-sqlserver (dev/manual) | idem |
| `apps/agente-ia/.env` | agente-ia | idem |
| `.env.postgres` (raiz) | `compose.yaml` (prod) | montado em `/app/.env` |
| `.env.sqlserver` (raiz) | `compose.yaml` (prod) | idem |

Consequências reais:

- `SECRET_KEY` tem de ser **idêntica** em dois arquivos (token da api-postgres é validado na api-sqlserver). Divergir = 401 silencioso.
- `DATABASE_URL` do agente e do postgres apontam para o mesmo banco, mas são editadas em arquivos diferentes.
- Subir em container exige copiar `.env.example` para `.env.postgres`/`.env.sqlserver`; em dev, para 3 lugares.
- Quem roda a API de um diretório diferente do `cd apps/api-*` não tem `.env` carregado (dependência de CWD).

Objetivo: **um único `.env` na raiz**, lido por api-postgres, api-sqlserver, agente-ia e pelo `compose.yaml`.

---

## 2. Escopo

**Objetivos**
- Um `.env` (gitignored) e um `.env.example` (versionado) na raiz.
- Os três `config.py` carregam esse arquivo **independente do CWD**.
- `compose.yaml` e `compose.postgres.yaml` usam o mesmo `.env`.
- Remover os `.env.dev` versionados de `apps/api-postgres` e `apps/api-sqlserver` e os três `.env.example` de app.
- Docs/SETUP/README alinhados.

**Não-objetivos**
- **`make deploy` e a migração dos ambientes de produção** ficam de fora — ajuste posterior do Alex. O `compose.yaml` muda (é o núcleo do "único"), mas o target de export não é tocado.
- Módulos standalone (`create-standalone-module`) mantêm o próprio `.env` — são projetos separados.
- `compose.oci.yaml` + `.env.oci.example` já seguem o modelo de `.env` único na raiz; não mudam (só `.env.oci.example` recebe uma nota de que é o mesmo modelo).
- Planos/specs históricos em `docs/superpowers/` e `.planning/` não são reescritos.
- Nenhuma mudança de nome de variável, exceto remover `APP_NAME`/`APP_VERSION` do exemplo.

---

## 3. Abordagens consideradas

**A. Caminho absoluto só para a raiz** (`env_file=Path(__file__).resolve().parents[4] / ".env"`).
Em dev funciona. Em container o `config.py` mora em `/app/app/core/config.py` e `parents[4]` resolve para `/`, então o `.env` não é encontrado — quebra a imagem. Exigiria mexer no Dockerfile ou no mount. Descartada sozinha.

**B. Caminho duplo — CWD e raiz, raiz vence** (`env_file=(".env", _ROOT / ".env")`).
pydantic-settings carrega os arquivos na ordem e **o último vence**. Em dev: raiz sempre ganha; um `apps/api-*/​.env` esquecido é ignorado silenciosamente. Em container: `.env` = `/app/.env` (mount) existe, `/.env` não existe e é ignorado. Uma linha por `config.py`, sem tocar em Dockerfile. **Escolhida.**

**C. Módulo de bootstrap próprio** (`shared/env.py` com `load_dotenv()` antes de tudo).
Mesmo efeito, mais código, mais um ponto de import a manter em ordem, e o `pydantic-settings` continua precisando da mesma decisão. Descartada.

---

## 4. Mudanças por arquivo

### Camada Python

| Arquivo | Mudança |
|---|---|
| `apps/api-postgres/app/core/config.py` | `model_config.env_file = (".env", str(_ROOT / ".env"))` |
| `apps/api-sqlserver/app/core/config.py` | idem |
| `apps/agente-ia/app/core/config.py` | idem |
| `apps/api-postgres/scripts/import_module.py` | `_get_database_url()`: além de `_get_api_dir()/".env"`, tentar `_get_monorepo_root()/".env"` (CLI em dev não roda de dentro de `apps/api-postgres`; em container `/app/.env` continua funcionando) |

`_ROOT = _env_root_for(Path(__file__))` → `parents[4]` (`config.py` → `core`, `app`, `api-postgres`, `apps`, raiz). Na imagem a árvore é `/app/app/core/config.py` e só há 4 níveis, então a função cai em `parents[-1]` (`/`), onde `/.env` não existe e é ignorado.

### Configuração e containers

| Arquivo | Mudança |
|---|---|
| `.env.example` (novo, raiz) | superset documentado por blocos: Postgres (`DATABASE_URL`), SQL Server (`DB_*`), Agente (`LLM_*`, `EMBEDDINGS_*`), comuns (`SECRET_KEY`, `CORS_ORIGINS`, `DEV_NETWORK_IP`, rate limit, SMTP), e `POSTGRES_PASSWORD` para o container do banco |
| `apps/api-postgres/.env.example`, `apps/api-sqlserver/.env.example`, `apps/agente-ia/.env.example` | **removidos** |
| `apps/api-postgres/.env.dev`, `apps/api-sqlserver/.env.dev` | **removidos** (valores migram para o `.env.example`) |
| `compose.yaml` | `env_file: ./.env` e `- ./.env:/app/.env:z` nos dois serviços |
| `compose.postgres.yaml` | `env_file: [./.env]` (o container do banco lê `POSTGRES_PASSWORD` do mesmo arquivo) |
| `.gitignore` | **sem mudança**: `.env` e `.env.postgres`/`.env.sqlserver` já estão ignorados (linhas remanescentes são inofensivas) |

### Chaves removidas do exemplo (decisão)

`APP_NAME` e `APP_VERSION` **saem do `.env.example`**. Num arquivo único elas colidem:
`APP_NAME="GrindX API Postgres"` faria a api-sqlserver se apresentar como a api-postgres, e
`APP_VERSION=0.1.0` sobrescreveria a versão do semantic-release. Os três `config.py` já
têm default correto por app. `DEBUG`/`LOG_LEVEL` permanecem únicos (`true`/`DEBUG`) — em dev
a api-sqlserver fica verbosa, sem efeito funcional.

### Testes

`api-postgres` e `api-sqlserver` passam a enxergar o `.env` real no import. O CI não muda
(env vars do workflow têm prioridade sobre `env_file`). Para o dev não depender do banco real:

- `apps/api-postgres/tests/conftest.py` e `apps/api-sqlserver/tests/conftest.py`: `os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")` / `setdefault("DB_URL_OVERRIDE", "sqlite:///:memory:")` antes do import de `app`.
- `apps/agente-ia/tests/conftest.py` já faz `setdefault`.

### Documentação (obrigatório pelo AGENTS.md)

`README.md`, `docs/SETUP.md`, `docs/DEPLOYMENT.md`, `docs/SECURITY.md`, `docs/MAPA-ARQUIVOS.md`,
`apps/api-postgres/README.md`, `apps/api-sqlserver/README.md`, `apps/agente-ia/README.md`,
`docs/DEPLOYMENT-OCI.md` e `AGENTS.md` (seção de arquitetura) — trocar toda menção a
`.env` por app e a `.env.postgres`/`.env.sqlserver` pelo `.env` único.

---

## 5. Migração de quem já tem ambiente

```
# na raiz
cp .env.example .env
# colar conteúdo de apps/api-postgres/.env e apps/api-sqlserver/.env, agente-ia/.env
rm apps/api-postgres/.env apps/api-sqlserver/.env apps/agente-ia/.env .env.postgres .env.sqlserver
```

Os arquivos antigos pode ficar no lugar: a raiz vence e o compose não os referencia mais,
mas a limpeza evita confusão.

---

## 6. Riscos

1. **Vazamento de configuração entre apps**: a api-sqlserver passa a receber `SMTP_*`,
   `DATABASE_URL` etc. Todas as `Settings` usam `extra="ignore"` — sem efeito colateral.
2. **Docker Compose interpola `$`** no `.env` da raiz. Senhas com `$` no `DATABASE_URL`
   precisam de `$$` ou aspas. Documentar no `.env.example`.
3. **Colisão futura de nomes**: qualquer chave de mesmo nome para apps diferentes agora é
   uma só. Desde que `APP_NAME`/`APP_VERSION` saiam do exemplo, não há colisão hoje.
4. **`.env.postgres`/`.env.sqlserver` órfãos** em máquinas de produção: `compose.yaml` deixa
   de lê-los, então a atualização exige criar o `.env` novo. É uma quebra esperada e
   documentada em `docs/DEPLOYMENT.md`.

---

## 7. Verificação

- `make test-all` e `make test-agente` verdes (CI usa env vars; nada muda lá).
- `ruff format packages/ apps/` + `ruff check --fix . && ruff check .`.
- `python -c "from app.core.config import settings"` a partir da raiz e de `apps/api-postgres` → mesma `DATABASE_URL`.
- `podman-compose -f compose.yaml config` resolve os dois serviços com o mesmo `env_file`.
- No container: `docker exec grindx-api-postgres python -c "from app.core.config import settings; print(settings.DATABASE_URL)"`.
- Docs: `grep -rn "\.env\.postgres\|\.env\.sqlserver\|apps/.*/\.env"` não retorna mais nada fora de histórico.
