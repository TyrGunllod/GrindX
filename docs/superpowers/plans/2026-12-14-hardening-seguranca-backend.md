# Hardening de Segurança — Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Corrigir os achados críticos e médios de segurança do backend (tokens, revogação, PII, autorização, rate limit, event loop, transações, config) identificados em `docs/Revisions/REVISAO-SEGURANCA-2026-12.md`.

**Architecture:** Tokens JWT ganham claim de tipo e `jti` ligado à tabela `Sessao` (revogação server-side sem nova infraestrutura); PII sai da resposta comum de usuários para um endpoint admin-only; rate limit do login com proxy confiável explícito; rotas `async def` com I/O síncrono viram `def`; transações quebradas (histórico de tema, deleção de módulo) ficam atômicas na sessão da request.

**Tech Stack:** Python 3.13, FastAPI, SQLAlchemy 2.x síncrono, psycopg3, python-jose, bcrypt, Alembic, pytest (SQLite in-memory com `schema_translate_map`).

**Spec:** `docs/superpowers/specs/2026-12-14-hardening-seguranca-design.md` (decisões D1-D7)

## Global Constraints

- Todo comando manual dentro de `apps/api-postgres` usa `set PYTHONPATH=..\..\packages` (o pacote `shared` não é instalado via pip).
- Erros sempre via `ErrorCode.CONSTANT` / exceções de `shared.exceptions` — nunca strings literais novas de erro.
- Migration nova (`024_*`), nunca editar migrations já mergeadas. `alembic heads` deve continuar com um head único.
- `apps/api-sqlserver` permanece somente leitura (`allow_methods=["GET"]`).
- Commits: título em inglês (conventional commits), corpo em português; branch `fix/*` → `Develop` (nunca `main` direto).
- Antes de push: `make test-all` → `ruff format packages/ apps/` → `ruff check --fix . && ruff check .`.
- Cobertura mínima 70% (`--cov-fail-under=70`).
- Docs Sync (AGENTS.md): todo task que muda contrato público atualiza `docs/API.md` / `docs/DATABASE.md` / `docs/SECURITY.md` / `AGENTS.md` no próprio commit.

## Review Focus

1. **Tokens legados sem `type`** — após o deploy, todo token emitido antes deve ser rejeitado (fail-closed). Teste: Task 1, `test_token_without_type_rejected_everywhere`.
2. **Multi-login do mesmo usuário** — dois logins geram duas `Sessao`; o refresh de cada uma é independente; logout manual fecha só a mais recente (limite conhecido, `shortcut:` no código). Teste: Task 2, `test_two_logins_refresh_independently`.
3. **Operador não pode apagar PII existente** — o PUT de um não-admin que envia `cpf: ""` deve deixar o valor do banco intacto, não zerá-lo. Teste: Task 3, `test_put_non_admin_cannot_clear_pii`.
4. **Rate limit não pode travar o login legítimo atrás do nginx** — `TRUST_PROXY_HEADERS=True` honra o `X-Forwarded-For`; sem a var, o limite conta por IP do proxy. Teste: Task 5, `test_rate_limit_uses_xff_only_when_trusted`.
5. **Migration 024 em banco com sessões existentes** — coluna nullable sem default não quebra rows antigas. Verificação: Task 2, upgrade em banco com `Sessao` pré-existente (fixture do teste de integração).

---

### Task B1: Claim de tipo access/refresh no JWT

**Files:**
- Modify: `packages/shared/schemas/auth.py:48-54` (`TokenPayload`)
- Modify: `apps/api-postgres/app/auth/service.py:362-391` (`_gerar_tokens`) e `:113-133` (`refresh_token`)
- Modify: `apps/api-postgres/app/auth/dependencies.py:24-44` (`get_current_user`)
- Test: `apps/api-postgres/tests/test_auth_security.py`

**Interfaces:**
- Produces: `TokenPayload` com campos `type: str | None = None` e `jti: str | None = None` (Task B2 depende do `jti`); payload dos tokens emitidos contém `"type": "access"|"refresh"` e `"jti": "<uuid4.hex>"`.

- [ ] **Step 1: Write the failing tests**

Em `tests/test_auth_security.py`, adicionar à classe existente de autenticação:

```python
def test_access_and_refresh_have_distinct_type(auth_service, usuario_ativo):
    result = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    access = verificar_jwt(result.access_token, settings.SECRET_KEY)
    refresh = verificar_jwt(result.refresh_token, settings.SECRET_KEY)
    assert access.type == "access"
    assert refresh.type == "refresh"

def test_refresh_rejects_access_token(auth_service, usuario_ativo):
    result = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    with pytest.raises(TokenInvalidoError):
        auth_service.refresh_token(result.access_token)

def test_get_current_user_rejects_refresh_token(auth_service, usuario_ativo):
    from shared.security.jwt import criar_jwt
    result = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    refresh = verificar_jwt(result.refresh_token, settings.SECRET_KEY)
    # get_current_user valida type == "access" após verificar_jwt
    with pytest.raises(TokenInvalidoError):
        assert_refresh_type_is_rejected(refresh)  # helper local: mesma checagem da dependency

def test_token_without_type_rejected_everywhere(auth_service, usuario_ativo):
    from shared.security.jwt import criar_jwt
    from datetime import timedelta
    legacy = criar_jwt(
        payload={"sub": str(usuario_ativo.id), "role": usuario_ativo.role, "company_id": None},
        secret_key=settings.SECRET_KEY,
        expira_em=timedelta(minutes=30),
    )
    with pytest.raises(TokenInvalidoError):
        auth_service.refresh_token(legacy)  # sem type -> rejeitado
```

Usar o padrão de fixtures do arquivo (usuário ativo + service com db de teste). O helper `assert_refresh_type_is_rejected` replica a checagem `if payload.type != "access": raise TokenInvalidoError()` que a Task adiciona à dependency — testar a checagem, não o objeto HTTPBearer.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_auth_security.py -k type -v`
Expected: FAIL — `TokenPayload` não tem `type`; `_gerar_tokens` não emite o claim.

- [ ] **Step 3: Implementar**

1. `packages/shared/schemas/auth.py` — `TokenPayload` ganha:
   ```python
   type: str | None = Field(default=None, description="Tipo do token: access ou refresh")
   jti: str | None = Field(default=None, description="Identificador único do token")
   ```
2. `apps/api-postgres/app/auth/service.py` — em `_gerar_tokens`, cada `criar_jwt` recebe payload com `"type": "access"` / `"type": "refresh"` e `"jti": uuid.uuid4().hex` (`import uuid` no topo).
3. `refresh_token()` — logo após `verificar_jwt`: `if payload.type != "refresh": raise TokenInvalidoError()`.
4. `apps/api-postgres/app/auth/dependencies.py` — em `get_current_user`, após `verificar_jwt`: `if payload.type != "access": raise TokenInvalidoError()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_auth_security.py -v`
Expected: PASS — novos testes verdes, existentes verdes.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/schemas/auth.py apps/api-postgres/app/auth/service.py apps/api-postgres/app/auth/dependencies.py apps/api-postgres/tests/test_auth_security.py
git commit -m "fix: separate access and refresh JWT types

Adiciona claim de tipo aos tokens; /auth/refresh rejeita access token
e get_current_user rejeita refresh token. Tokens legados sem type sao
rejeitados (re-login forçado no deploy)."
```

---

### Task B2: Revogação server-side — `jti` na `Sessao`

Depende de: Task B1 (`jti` já existe no payload).

**Files:**
- Create: `apps/api-postgres/alembic/versions/024_add_sessao_token_jti.py`
- Modify: `apps/api-postgres/app/audit/models.py:39-59` (`Sessao`)
- Modify: `apps/api-postgres/app/audit/service.py` (`abrir_sessao`; novo `fechar_sessoes_usuario`)
- Modify: `packages/shared/schemas/auth.py` (`TokenResponse` ganha `refresh_jti`)
- Modify: `apps/api-postgres/app/auth/service.py` (`_gerar_tokens`, `refresh_token`, `alterar_senha`/equivalente do change-password)
- Modify: `apps/api-postgres/app/auth/router.py:62-66` (login grava `token_jti`), `:236-251` (logout) — confirmar nomes lendo o arquivo
- Modify: `docs/DATABASE.md`, `docs/SECURITY.md`, `AGENTS.md` (seção Auditoria/auth)
- Test: `apps/api-postgres/tests/test_auth_security.py`

**Interfaces:**
- Consumes: `TokenPayload.jti` (Task B1); `Sessao` existente.
- Produces: `Sessao.token_jti: str | None` (indexado); `abrir_sessao(user_id, ip=None, token_jti=None)`; `fechar_sessoes_usuario(user_id, motivo)`; `TokenResponse.refresh_jti: str`. O `/v1/auth/refresh` passa a exigir sessão aberta com `token_jti == payload.jti`.

- [ ] **Step 1: Write the failing tests**

```python
def test_refresh_rejected_after_logout(db, auth_service, audit_service, usuario_ativo):
    result = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    audit_service.abrir_sessao(usuario_ativo.id, ip="127.0.0.1", token_jti=result.refresh_jti)
    audit_service.fechar_sessao(usuario_ativo.id)  # logout fecha a mais recente
    with pytest.raises(TokenInvalidoError):
        auth_service.refresh_token(result.refresh_token)

def test_refresh_rejected_after_password_change(db, auth_service, audit_service, usuario_ativo):
    result = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    audit_service.abrir_sessao(usuario_ativo.id, ip="127.0.0.1", token_jti=result.refresh_jti)
    auth_service.alterar_senha(usuario_ativo.id, "senha_valida", "nova_senha_valida")  # nome real: ler service.py:180-197
    with pytest.raises(TokenInvalidoError):
        auth_service.refresh_token(result.refresh_token)

def test_refresh_rotates_jti(db, auth_service, audit_service, usuario_ativo):
    result = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    audit_service.abrir_sessao(usuario_ativo.id, token_jti=result.refresh_jti)
    novos = auth_service.refresh_token(result.refresh_token)
    with pytest.raises(TokenInvalidoError):
        auth_service.refresh_token(result.refresh_token)  # jti antigo não vale mais
    assert auth_service.refresh_token(novos.refresh_token) is not None  # o novo vale

def test_two_logins_refresh_independently(db, auth_service, audit_service, usuario_ativo):
    r1 = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    r2 = auth_service.autenticar(usuario_ativo.username, "senha_valida")
    audit_service.abrir_sessao(usuario_ativo.id, token_jti=r1.refresh_jti)
    audit_service.abrir_sessao(usuario_ativo.id, token_jti=r2.refresh_jti)
    audit_service.fechar_sessao(usuario_ativo.id)  # fecha só a mais recente (r2)
    with pytest.raises(TokenInvalidoError):
        auth_service.refresh_token(r2.refresh_token)
    # shortcut: logout manual fecha só a sessão mais recente; o refresh do outro login segue válido até expirar
    assert auth_service.refresh_token(r1.refresh_token) is not None
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_auth_security.py -k "logout or password_change or rotates or independently" -v`
Expected: FAIL — `abrir_sessao` não aceita `token_jti`; `refresh_token` não valida sessão.

- [ ] **Step 3: Implementar**

1. `audit/models.py` — `Sessao` ganha `token_jti: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)`.
2. Migration `024_add_sessao_token_jti.py` (copiar o padrão de `022_add_audit_tables.py`): `op.add_column("sessoes", sa.Column("token_jti", sa.String(32), nullable=True), schema="org")` + `op.create_index("ix_sessoes_token_jti", "sessoes", ["token_jti"], schema="org")`; downgrade reverso. Downcast: verificar em `alembic/versions/` que 024 está livre (última hoje é `023_add_mensagens.py`).
3. `audit/service.py` — `abrir_sessao(user_id, ip=None, token_jti=None)` grava a coluna; novo método `fechar_sessoes_usuario(user_id, motivo="password_change")` que fecha **todas** as sessões abertas (`logout_at is None`) do usuário.
4. `TokenResponse` ganha `refresh_jti: str = Field(..., description="jti do refresh token emitido")`; `_gerar_tokens` popula.
5. `auth/service.py refresh_token()` — após o check de type (Task B1): buscar `Sessao` com `token_jti == payload.jti` e `logout_at.is_(None)`; se não existir → `TokenInvalidoError`; após `_gerar_tokens`, atualizar a linha da sessão com o novo `refresh_jti` (rotação).
6. `auth/service.py` alterar senha (bloco `:180-197`) — após atualizar o hash, chamar `fechar_sessoes_usuario` do `AuditService` (verificar nome real do método no arquivo; a rota do change-password está em `auth/router.py:218`).
7. `auth/router.py:65` — `abrir_sessao(usuario.id, ip=client_ip, token_jti=result.refresh_jti)`.
8. Marcar no `refresh_token` (comentário de 1 linha): `# shortcut: logout manual fecha só a sessão mais recente, o outro login expira naturalmente; fechar todas quando houver multi-device real`.
9. `docs/DATABASE.md` (coluna nova + migration 024), `docs/SECURITY.md` (ciclo de vida do token/revogação), `AGENTS.md` (nota de que `Sessao` agora valida refresh).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_auth_security.py tests/test_config_security.py -v && alembic heads`
Expected: PASS; `alembic heads` mostra um head único (`024_...`).

- [ ] **Step 5: Commit**

```bash
git add apps/api-postgres/alembic/versions/024_add_sessao_token_jti.py apps/api-postgres/app/audit/models.py apps/api-postgres/app/audit/service.py apps/api-postgres/app/auth/service.py apps/api-postgres/app/auth/router.py packages/shared/schemas/auth.py apps/api-postgres/tests/test_auth_security.py docs/DATABASE.md docs/SECURITY.md AGENTS.md
git commit -m "feat: server-side refresh token revocation via session jti

Refresh token ganha jti ligado a org.sessoes; /auth/refresh exige
sessao aberta, rotaciona o jti, logout fecha a sessao atual e troca
de senha fecha todas. Migration 024 adiciona token_jti."
```

---

### Task B3: PII gated por role (sem PII na resposta comum)

**Files:**
- Modify: `apps/api-postgres/app/schemas/usuario.py:63-89` (`UsuarioResponse`; criar `UsuarioCompletoResponse`)
- Modify: `apps/api-postgres/app/routers/usuario_router.py:27-46` (list), `:72-127` (detail/update), novo endpoint `/completo`
- Test: `apps/api-postgres/tests/test_usuarios_pii.py` (create)
- Docs: `docs/API.md`

**Interfaces:**
- Consumes: `require_role("admin")` de `app/auth/dependencies.py`.
- Produces: `UsuarioCompletoResponse(UsuarioResponse)` com `cpf, rg, salario, endereco, numero, cep, bairro, cidade, uf, telefone, celular`; `GET /v1/usuarios/{id}/completo` (admin) devolve esse schema. O plan frontend (Task F-edição em `modules/users|admins/script.js`) consome esse endpoint — usar exatamente esse path.

- [ ] **Step 1: Write the failing tests**

`tests/test_usuarios_pii.py` (usar o padrão de client/db de `conftest.py`):

```python
def test_operador_list_has_no_pii(client, token_operador):
    r = client.get("/v1/usuarios", headers=token_operador)
    body = r.json()
    assert r.status_code == 200
    for item in body["items"]:
        assert "cpf" not in item and "salario" not in item and "telefone" not in item

def test_operador_detail_has_no_pii(client, token_operador, usuario_com_pii):
    r = client.get(f"/v1/usuarios/{usuario_com_pii.id}", headers=token_operador)
    assert "cpf" not in r.json()

def test_admin_completo_has_pii(client, token_admin, usuario_com_pii):
    r = client.get(f"/v1/usuarios/{usuario_com_pii.id}/completo", headers=token_admin)
    assert r.json()["cpf"] == usuario_com_pii.cpf

def test_operador_completo_forbidden(client, token_operador, usuario_com_pii):
    r = client.get(f"/v1/usuarios/{usuario_com_pii.id}/completo", headers=token_operador)
    assert r.status_code == 403

def test_put_non_admin_cannot_clear_pii(client, token_operador, usuario_com_pii, db):
    r = client.put(f"/v1/usuarios/{usuario_com_pii.id}",
                   headers=token_operador,
                   json={"cpf": "", "rg": "", "salario": 0, "nome_completo": "Novo Nome"})
    assert r.status_code == 200
    db.refresh(usuario_com_pii)
    assert usuario_com_pii.cpf == cpf_original  # guardado no setup do fixture
    assert usuario_com_pii.nome_completo == "Novo Nome"  # campo comum foi atualizado
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_usuarios_pii.py -v`
Expected: FAIL — resposta atual inclui `cpf`; endpoint `/completo` não existe (404).

- [ ] **Step 3: Implementar**

1. `schemas/usuario.py` — mover `cpf, rg, salario, endereco, numero, cep, bairro, cidade, uf, telefone, celular` de `UsuarioResponse` para novo `UsuarioCompletoResponse(UsuarioResponse)`; manter `codigo, cbo, departamento, cargo, classificacao` em `UsuarioResponse`.
2. `usuario_router.py` — novo `GET /v1/usuarios/{id}/completo` com `response_model=UsuarioCompletoResponse` e `Depends(require_role("admin"))`, retornando o mesmo objeto que o detail devolve hoje.
3. `PUT /v1/usuarios/{id}` — injetar `current_user` (já disponível via dependency); se `current_user.role != Role.ADMIN.value`, descartar do payload os campos sensíveis antes de passar ao service (setar `None` nos campos do `UsuarioUpdate`, preservando o que está no banco — o service só aplica campos presentes).
4. `docs/API.md` — documentar o endpoint novo e a mudança de campos de `UsuarioResponse`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_usuarios_pii.py tests/ -k usuario -v`
Expected: PASS sem quebrar os testes de usuário existentes.

- [ ] **Step 5: Commit**

```bash
git add apps/api-postgres/app/schemas/usuario.py apps/api-postgres/app/routers/usuario_router.py apps/api-postgres/tests/test_usuarios_pii.py docs/API.md
git commit -m "feat: restrict PII to admin-only endpoint

CPF/RG/salario/endereco/telefone saem de UsuarioResponse; novo
GET /v1/usuarios/{id}/completo admin-only; PUT de nao-admin descarta
campos sensíveis do payload."
```

---

### Task B4: `delete_theme` com filtro de empresa

**Files:**
- Modify: `apps/api-postgres/app/routers/theme_router.py:344-356`
- Modify: `apps/api-postgres/app/services/theme_service.py:151-167` (`delete_theme`) e `repositories/theme_repository.py` se o delete passar por lá
- Test: `apps/api-postgres/tests/test_theme_security.py` (create)

**Interfaces:**
- Consumes: `current_user.company_id` (padrão já usado em `update`/`activate` — `theme_router.py:272-274, 309-311`).
- Produces: `delete_theme(theme_id: int, company_id: int)` levantando `NotFoundError` quando o tema não pertence à empresa.

- [ ] **Step 1: Write the failing test**

```python
def test_delete_theme_from_other_company_raises_404(db, theme_service, tema_empresa_b, admin_empresa_a):
    with pytest.raises(NotFoundError):
        theme_service.delete_theme(tema_empresa_b.id, company_id=admin_empresa_a.empresa_id)

def test_delete_own_theme_works(db, theme_service, tema_empresa_a, admin_empresa_a):
    theme_service.delete_theme(tema_empresa_a.id, company_id=admin_empresa_a.empresa_id)
    assert db.query(CompanyTheme).filter_by(id=tema_empresa_a.id).count() == 0
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_theme_security.py -v`
Expected: FAIL — `delete_theme` não aceita `company_id` (TypeError).

- [ ] **Step 3: Implementar**

`theme_service.delete_theme(theme_id, company_id)`: buscar o tema; se `theme.company_id != company_id` → `NotFoundError("Theme", theme_id)`; seguir com o fluxo atual (Task B7 ajusta a ordem do histórico no mesmo método). Router `:344-356` passa `company_id=current_user.company_id` — copiar a forma exata como o `update` (`:272-274`) extrai o `company_id` do current_user.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_theme_security.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api-postgres/app/routers/theme_router.py apps/api-postgres/app/services/theme_service.py apps/api-postgres/tests/test_theme_security.py
git commit -m "fix: scope theme deletion to the caller company

delete_theme exige company_id igual aos demais endpoints de tema;
admin de outra empresa recebe 404 em vez de deletar o tema."
```

---

### Task B5: Rate limit do login + proxy confiável

**Files:**
- Modify: `apps/api-postgres/app/core/config.py` (3 settings novas)
- Modify: `apps/api-postgres/app/core/network.py:16-18` (`get_client_ip`)
- Modify: `apps/api-postgres/app/middleware/rate_limit.py` (limite específico do login)
- Modify: `.env.example` (3 vars novas)
- Test: `apps/api-postgres/tests/test_rate_limit.py` (existe — estender)

**Interfaces:**
- Produces: settings `LOGIN_RATE_LIMIT_REQUESTS: int = 5`, `LOGIN_RATE_LIMIT_WINDOW_SECONDS: int = 60`, `TRUST_PROXY_HEADERS: bool = False`. `.env.example` documenta as três.

- [ ] **Step 1: Write the failing tests**

Em `tests/test_rate_limit.py` (seguir o padrão de fixtures existente):

```python
def test_login_rate_limited_after_5_attempts(client, usuario_ativo):
    for _ in range(5):
        r = client.post("/v1/auth/token", json={"username": usuario_ativo.username, "password": "errada"})
        assert r.status_code == 401
    r = client.post("/v1/auth/token", json={"username": usuario_ativo.username, "password": "errada"})
    assert r.status_code == 429

def test_login_limit_resets_across_ips(client, usuario_ativo):
    # sem TRUST_PROXY_HEADERS, o X-Forwarded-For é ignorado: IPs forjados não escapam do limite
    for _ in range(5):
        client.post("/v1/auth/token", headers={"X-Forwarded-For": "1.2.3.4"},
                    json={"username": usuario_ativo.username, "password": "errada"})
    r = client.post("/v1/auth/token", headers={"X-Forwarded-For": "5.6.7.8"},
                    json={"username": usuario_ativo.username, "password": "errada"})
    assert r.status_code == 429  # mesmo contador: header ignorado

def test_login_limit_allows_normal_pace(client, usuario_ativo):
    # 2 tentativas não batam no limite de 5
    for _ in range(2):
        r = client.post("/v1/auth/token", json={"username": usuario_ativo.username, "password": "errada"})
        assert r.status_code == 401
```

Nota: os testes precisam de storage de rate limit limpo entre casos — usar o reset/fixture que o arquivo já tem.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_rate_limit.py -v`
Expected: FAIL — a 6ª tentativa devolve 401 (limite global de 100 não aplicado); XFF forjado muda a chave.

- [ ] **Step 3: Implementar**

1. `config.py`: as 3 settings novas (defaults acima).
2. `network.py get_client_ip(request)`: só ler `X-Forwarded-For` quando `settings.TRUST_PROXY_HEADERS`; senão `request.client.host`.
3. `rate_limit.py`: se `request.url.path == "/v1/auth/token"` → usar `LOGIN_RATE_LIMIT_REQUESTS`/`LOGIN_RATE_LIMIT_WINDOW_SECONDS` (mesma storage, chave própria de login por IP); senão o limite global atual. Manter as chaves duplas IP/user_id existentes.
4. `.env.example`: adicionar as 3 vars com comentário de que `TRUST_PROXY_HEADERS=true` é obrigatório atrás do nginx em produção.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_rate_limit.py tests/test_auth_security.py -v`
Expected: PASS (login legitimo 2 tentativas continua 401, não 429; demais testes de rate intactos).

- [ ] **Step 5: Commit**

```bash
git add apps/api-postgres/app/core/config.py apps/api-postgres/app/core/network.py apps/api-postgres/app/middleware/rate_limit.py apps/api-postgres/tests/test_rate_limit.py .env.example
git commit -m "feat: dedicated login rate limit and explicit proxy trust

POST /v1/auth/token ganha limite proprio (5/min por IP);
X-Forwarded-For so e honrado com TRUST_PROXY_HEADERS=true."
```

---

### Task B6: Rotas `async def` → `def`

**Files:**
- Modify: `apps/api-postgres/app/mensagens/router.py:225-259` (`anexar_arquivo`)
- Modify: `apps/api-postgres/app/routers/theme_router.py:421` (`upload_font_or_icon`) e `:497` (`upload_logo`)
- Test: suíte existente (`tests/test_upload_security.py`, `test_auth_security.py`) — sem teste novo; mudança é de tipo de rota, comportamento igual.

**Interfaces:**
- Consumes: nada novo.
- Produces: `UploadFile.file.read()` síncrono (o `SpooledTemporaryFile` do Starlette) no lugar de `await file.read()`.

- [ ] **Step 1: Confirmar que não há mais `async def` com I/O síncrono**

Run: `cd apps/api-postgres && findstr /s /n "async def" app\*.py`
Expected: listar as 3 rotas (e eventuais handlers internos legítimos). Documentar a lista antes de mudar.

- [ ] **Step 2: Trocar as 3 rotas**

1. `mensagens/router.py:225` — `async def anexar_arquivo` → `def anexar_arquivo`; linha 244 `content = await file.read()` → `content = file.file.read()`.
2. `theme_router.py:497` — `async def upload_logo` → `def upload_logo`; se houver `await file.read()`, mesmo swap (verificar no corpo real).
3. `theme_router.py:421` — `async def upload_font_or_icon` → `def upload_font_or_icon` (o `open().write()` já é síncrono).

- [ ] **Step 3: Rodar a suíte de uploads/auth**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_upload_security.py tests/test_auth_security.py -v && findstr /s /n "async def" app\*.py`
Expected: PASS; `findstr` não retorna mais as 3 rotas.

- [ ] **Step 4: Commit**

```bash
git add apps/api-postgres/app/mensagens/router.py apps/api-postgres/app/routers/theme_router.py
git commit -m "perf: remove blocking sync IO from async routes

anexar_arquivo, upload_logo e upload_font_or_icon viram def;
FastAPI roda em threadpool e o event loop para de congelar
durante commits e escrita de arquivo."
```

---

### Task B7: Transações atômicas (histórico de tema + deleção de módulo)

**Files:**
- Modify: `apps/api-postgres/app/services/theme_service.py:151-167` (`delete_theme`) e `:237-277` (`_log_history`) e `:283-312` (`get_theme_history`)
- Modify: `apps/api-postgres/app/routers/portal_router.py:347-356` (`deletar_modulo`)
- Test: `apps/api-postgres/tests/test_theme_security.py` (Task B4 — estender)

**Interfaces:**
- Consumes: `self.db` (sessão da request, injetada no service).
- Produces: `_log_history` sem `SessionLocal()` própria e sem swallow; `delete_theme` loga após o delete; `deletar_modulo` remove arquivos só após commit.

- [ ] **Step 1: Write the failing tests**

```python
def test_delete_failure_leaves_no_history(db, theme_service, tema_empresa_a):
    original_delete = theme_service.theme_repo.delete  # nome real: ler theme_repository
    def broken_delete(*a, **kw):
        raise RuntimeError("boom")
    theme_service.theme_repo.delete = broken_delete
    with pytest.raises(RuntimeError):
        theme_service.delete_theme(tema_empresa_a.id, company_id=tema_empresa_a.company_id)
    assert db.query(ThemeHistory).filter_by(entidade_id=tema_empresa_a.id).count() == 0

def test_theme_history_uses_request_session(theme_service, tema_empresa_a):
    # _log_history não abre SessionLocal nova: o registro aparece na MESMA sessão da request
    theme_service.update_theme(tema_empresa_a.id, {"is_active": False}, company_id=tema_empresa_a.company_id)
    assert db.query(ThemeHistory).filter_by(entidade_id=tema_empresa_a.id).count() == 1
```

E em `tests/` (ou arquivo de testes de portal existente):

```python
def test_delete_module_keeps_files_when_commit_fails(client, token_admin, modulo_instalado, monkeypatch, tmp_path):
    def broken_commit(self):
        raise RuntimeError("boom")
    monkeypatch.setattr("app.database.Session.commit", broken_commit)
    r = client.delete(f"/v1/portal/modulos/{modulo_instalado.slug}", headers=token_admin)
    assert r.status_code == 500
    assert (frontend_dir_of(modulo_instalado)).exists()  # arquivos intactos
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_theme_security.py -v`
Expected: FAIL — hoje o histórico de delete é commitado antes do delete e em sessão separada.

- [ ] **Step 3: Implementar**

1. `_log_history` (`theme_service.py:237-277`): trocar `SessionLocal()` por `self.db`; remover o `try/except` que engole a exceção (erro no histórico agora derruba o write inteiro — desejado); commit quando o caller já não comita (o service atual comita o write principal — o histórico entra na mesma transação).
2. `delete_theme` (`:151-167`): mover a chamada de `_log_history` para **após** o delete, antes do commit único.
3. `get_theme_history` (`:283-312`): usar `self.db`.
4. `portal_router.py:347-356`: mover `shutil.rmtree(frontend_dir)` (hoje linha 353) para depois do `db.commit()` (356). Em falha do commit → 500 e arquivos intactos.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_theme_security.py tests/ -k "theme or modulo" -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api-postgres/app/services/theme_service.py apps/api-postgres/app/routers/portal_router.py apps/api-postgres/tests/test_theme_security.py
git commit -m "fix: make theme history and module deletion atomic

_log_history usa a sessao da request e nao engole erro; historico de
delete vem depois do delete; arquivos do modulo so sao removidos
apos o commit do banco."
```

---

### Task B8: Config fail-closed + SECRET_KEY obrigatória no sqlserver + SVG rejeitado

**Files:**
- Modify: `apps/api-postgres/app/core/config.py:119-121` (`is_production`)
- Modify: `apps/api-sqlserver/app/core/config.py:42-63` (SECRET_KEY sem default)
- Modify: `apps/api-postgres/app/routers/theme_router.py:507` (`CONTENT_TYPES_PERMITIDOS`)
- Test: `apps/api-postgres/tests/test_config_security.py` (existe — estender), `apps/api-postgres/tests/test_upload_security.py` (existe — estender)

**Interfaces:**
- Consumes: validador de entropia existente (`config.py:40-59`).
- Produces: `is_production` true para qualquer ambiente não-dev; sqlserver sem `SECRET_KEY` derruba na inicialização; logos não aceitam `image/svg+xml`.

- [ ] **Step 1: Write the failing tests**

Em `test_config_security.py`:

```python
def test_is_production_true_for_non_dev_names():
    for env in ("production", "prod", "staging", "homolog"):
        assert make_settings(ENVIRONMENT=env).is_production is True

def test_is_production_false_for_dev_names():
    for env in ("development", "dev", "test", "testing"):
        assert make_settings(ENVIRONMENT=env).is_production is False
```

Em `test_upload_security.py` (padrão existente de upload de logo):

```python
def test_upload_logo_rejects_svg(client, token_admin):
    files = {"file": ("logo.svg", b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>", "image/svg+xml")}
    r = client.post("/v1/themes/upload-logo", headers=token_admin, files=files)  # path real: conferir theme_router
    assert r.status_code == 400
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/test_config_security.py tests/test_upload_security.py -v`
Expected: FAIL — `prod`/`staging` hoje são tratados como dev; SVG é aceito.

- [ ] **Step 3: Implementar**

1. `apps/api-postgres/app/core/config.py` — `is_production` vira: `self.ENVIRONMENT.strip().lower() not in ("development", "dev", "test", "testing")` (ou property equivalente; manter os usos em `:127-134, 146-159` funcionando).
2. `apps/api-sqlserver/app/core/config.py` — remover o default de `SECRET_KEY`; adicionar `validate_default=True` no `field_validator` existente. Confirmar que o workflow `.github/workflows/release.yml` e o `.env.example` fornecem `SECRET_KEY` ao sqlserver nos testes (release.yml:63 já seta) — se algum job não seta, setar lá.
3. `theme_router.py:507` — remover `"image/svg+xml"` de `CONTENT_TYPES_PERMITIDOS` dos logos.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api-postgres && set PYTHONPATH=..\..\packages&& python -m pytest tests/ -v` (suíte completa do app)
Expected: PASS — inclusive a suíte do sqlserver via `make test-all` (Step 5).

- [ ] **Step 5: Rodar tudo e commit**

Run: `make test-all && ruff format packages/ apps/ && ruff check --fix . && ruff check .`
Expected: tudo verde, ruff limpo.

```bash
git add apps/api-postgres/app/core/config.py apps/api-sqlserver/app/core/config.py apps/api-postgres/app/routers/theme_router.py apps/api-postgres/tests/test_config_security.py apps/api-postgres/tests/test_upload_security.py
git commit -m "fix: fail-closed environment detection and mandatory sqlserver secret

is_production trata qualquer ambiente nao-dev como producao;
SECRET_KEY do api-sqlserver deixa de ter default fraco;
upload de logo rejeita SVG (stored XSS)."
```
