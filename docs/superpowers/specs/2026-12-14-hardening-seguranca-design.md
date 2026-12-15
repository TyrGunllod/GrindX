# Hardening de Segurança — Design Spec

**Data:** 14/12/2026
**Evidência:** `docs/Revisions/REVISAO-SEGURANCA-2026-12.md` (achados C-01 a C-03, M-04 a M-14)
**Escopo:** correção dos 3 críticos + 7 médios priorizados. M-08, M-09, M-15 e os baixos ficam no backlog.

---

## Decisões de design

### D1 — Claim de tipo no JWT (corrige C-01)

`TokenPayload` (`packages/shared/schemas/auth.py`) ganha `type: str | None = None`. `_gerar_tokens` (`auth/service.py`) emite `"type": "access"` e `"type": "refresh"`. `refresh_token()` rejeita `type != "refresh"`; `get_current_user` (`auth/dependencies.py`) rejeita `type != "access"`.

Falha fechada: tokens sem `type` (legados, emitidos antes do deploy) são rejeitados nos dois caminhos — **deploy força um re-login de todos os usuários logados**. Aceito.

### D2 — Revogação server-side via `jti` na `Sessao` (corrige C-02)

- Migration nova: coluna `token_jti String(32), nullable=True` + índice em `org.sessoes` (a tabela `Sessao` que o login já abre em `auth/router.py:65`).
- `_gerar_tokens` gera `jti` (uuid4 hex) para cada token e devolve o `refresh_jti` no `TokenResponse`.
- Login grava `token_jti` na sessão aberta. `/v1/auth/refresh` exige: `type == "refresh"` **e** sessão aberta com `token_jti == payload.jti`. Refresh rotaciona o `jti` (atualiza a linha da sessão).
- Logout: `fechar_sessao` (já fecha a sessão mais recente) → refresh morre. Troca de senha: fecha **todas** as sessões abertas do usuário.

Limite conhecido (`shortcut:` no código): dois logins simultâneos do mesmo usuário geram duas sessões; o logout manual fecha só a mais recente — o refresh do outro login continua válido até expirar. Mesmo comportamento de hoje; upgrade = fechar todas no logout.

### D3 — PII gated por role (corrige M-05)

- `UsuarioResponse` perde os campos sensíveis: `cpf`, `rg`, `salario`, `endereco`, `numero`, `cep`, `bairro`, `cidade`, `uf`, `telefone`, `celular`. Mantém `codigo`, `cbo`, `departamento`, `cargo`, `classificacao` (dados funcionais usados pela tabela).
- Novo `UsuarioCompletoResponse(UsuarioResponse)` com os campos sensíveis de volta.
- Novo endpoint `GET /v1/usuarios/{id}/completo` — `require_role("admin")`.
- `PUT /v1/usuarios/{id}`: chamador não-admin tem os campos sensíveis descartados do payload antes de aplicar (operador não lê nem escreve PII).
- Frontend (plans frontend): o modal de edição de `users`/`admins` busca `/completo`; em 403, campos sensíveis ficam vazios e desabilitados.

### D4 — Rate limit do login + proxy confiável (corrige M-07)

- Novas settings: `LOGIN_RATE_LIMIT_REQUESTS=5`, `LOGIN_RATE_LIMIT_WINDOW_SECONDS=60`, `TRUST_PROXY_HEADERS=False`.
- Middleware aplica o limite específico quando o path é `/v1/auth/token`.
- `_get_client_ip` só honra `X-Forwarded-For` quando `TRUST_PROXY_HEADERS=True` (produção atrás do nginx). Default False = IP real do socket.
- `.env.example` documenta as três vars; `TRUST_PROXY_HEADERS=true` é exigência do deploy com nginx.

### D5 — Rotas async → def (corrige M-04)

`anexar_arquivo` (`mensagens/router.py:225`), `upload_logo` e `upload_font_or_icon` (`theme_router.py:497, 421`) viram `def` síncronas (threadpool do FastAPI). `await file.read()` → `file.file.read()`.

### D6 — Transações atômicas (corrige M-12)

- `ThemeService._log_history` usa `self.db` (sessão da request) e não engole exceção — histórico entra na mesma transação do write. `delete_theme` loga **após** o delete.
- `deletar_modulo` (`portal_router.py:347-356`): `shutil.rmtree` só depois do `db.commit()`.

### D7 — Config fail-closed + SVG (corrige M-13/M-14)

- `is_production` (ambas as APIs): `environment not in ("development", "dev", "test", "testing")` — qualquer nome não-dev/staging herda o modo prod.
- api-sqlserver: `SECRET_KEY` sem default — ausência derruba a API na inicialização (o validador passa a valer).
- Logos: `image/svg+xml` sai de `CONTENT_TYPES_PERMITIDOS` (`theme_router.py:507`).

### D8 — `escapeHtml` compartilhado (corrige C-03)

Vive em `shared/apiService.js` (já incluído em toda página, já requireável/testável em Node): função pura que escapa `& < > " '`, exposta como `window.grindx.escapeHtml` e no `module.exports`. Copiar a lógica do `widget/widget.js:61-67` (que já faz certo). Aplicada nos ~15 sinks listados em C-03. Migrar o token para cookie `HttpOnly` fica no backlog.

### D9 — apiService: 422 legível, `rawBody`/`parse` (corrige M-10/M-11)

- `parseResponse`: `detail` array → `detail.map(d => d?.msg).join('; ')`.
- Erro de rede/500 no refresh: **preserva a sessão** (comportamento já estabelecido e testado no repo — decisão deliberada que venceu a versão inicial desta spec; problema transitório não deve deslogar).
- `request()` aceita `rawBody: true` (body passa cru — FormData) e `parse: 'json' | 'blob' | 'text'`. Os 16 fetches crus migram para `window.grindx.api`.

### D10 — Higiene de eventos (corrige B-16/B-17)

Listener de `document` do topbar com binding único (guard); submits com `btn.disabled = true` + `finally`.

---

## Impacto de deploy

1. **Re-login forçado** (D1): tokens legados sem `type` são rejeitados uma única vez.
2. **Migration 024** (`token_jti`): coluna nullable, sem default — inócua para sessões existentes.
3. **`TRUST_PROXY_HEADERS=true`** precisa ser setado no `.env` de produção atrás do nginx; sem isso o rate limit conta por IP do container nginx.
4. **sw.js**: qualquer alteração em arquivo do precache (apiService.js, skinLoader.js) exige bump de `CACHE` — incluído como step nos tasks que mexem neles.
5. **API.md / DATABASE.md / SECURITY.md / AGENTS.md** atualizados nos tasks que mudam contrato público (Docs Sync do AGENTS.md).

## Não-escopo (backlog)

M-08 (caches ORM detached), M-09 (recuperação de senha), M-15 (sw cache-first), B-18 (política de senha/iss/aud), B-19 (health check/headers), B-20 (CSS morto/showToast), cookie HttpOnly, Fernet separado do JWT.
