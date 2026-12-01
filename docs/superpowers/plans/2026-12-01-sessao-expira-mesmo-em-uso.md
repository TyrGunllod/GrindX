# Renovação de Sessão (issue #8) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Renovar o access token JWT automaticamente no frontend, de modo que usuário ativo nunca seja expulso aos 30 min, mantendo o logout por inatividade intacto.

**Architecture:** `shared/apiService.js` vira uma factory (`createApiService(win)`) para ser testável no Node. Nele, todo `401` de endpoint autenticado dispara uma única tentativa de `POST /v1/auth/refresh` (promise compartilhada entre requisições concorrentes), regrava o par de tokens e repete a requisição original uma vez. Só `401` do próprio refresh (ou ausência de refresh token) limpa a sessão e redireciona, como hoje.

**Tech Stack:** JavaScript vanilla (sem build), `node:test` + `node:assert/strict` (Node 24), `localStorage` via `StorageManager`.

**Spec:** `docs/superpowers/specs/2026-12-01-sessao-expira-mesmo-em-uso-design.md`

## Global Constraints

- Nenhuma alteração em backend, migration, `shared/inactivity.js` ou módulos.
- `ACCESS_TOKEN_EXPIRE_MINUTES=30` e `REFRESH_TOKEN_EXPIRE_DAYS=7` não mudam.
- Logout por inatividade continua em 30 min e continua sendo responsabilidade exclusiva de `shared/inactivity.js`.
- Chaves de storage permanecem `access_token` e `refresh_token` (`StorageManager`).
- Testes: `cd apps/frontend-webapp && node --test tests/` (todos os arquivos `*.test.js`).
- Commits convencionais, título em inglês, descrição em português. Branch: `fix/sessao-expira-mesmo-em-uso`.

## Review Focus

- Login com senha errada (`401` em `POST /auth/token`): deve continuar mostrando a mensagem da API, sem tentar refresh e sem redirecionar.
- API offline durante o refresh: sessão deve ser preservada; apenas a requisição falha.
- Rajada de `401`s simultâneos: apenas um `POST /auth/refresh`; todos os retries usam o token novo.
- Retry de `POST`/`PUT` deve reenviar o body (header `Authorization` reconstruído a cada tentativa).
- Refresh token vencido/removido: limpar sessão e redirecionar **uma** vez, sem loop de refresh.

---

### Task 1: Factory testável + `getRefreshToken()` (comportamento preservado)

**Files:**
- Modify: `apps/frontend-webapp/shared/app.js:83-85` (adicionar getter)
- Modify: `apps/frontend-webapp/shared/apiService.js` (refatorar para factory)
- Test: `apps/frontend-webapp/tests/apiService.test.js` (criar)

**Interfaces:**
- Consumes: `window.grindx.session.getToken()`, `setTokens({accessToken, refreshToken})`, `clear()` (já existem).
- Produces: `module.exports = { createApiService }` em `shared/apiService.js`; `createApiService(win) -> { buildApiUrl, request, get, post, put, patch, delete }`; `win.grindx.session.getRefreshToken() -> string|null`.

- [ ] **Step 1: Write the failing test**

```js
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createApiService } = require('../shared/apiService.js');

function jsonResponse(status, body) {
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: () => 'application/json' },
        json: async () => body,
        text: async () => JSON.stringify(body),
    };
}

function makeDoc() {
    return {
        createElement: () => ({ className: '', textContent: '', style: {} }),
        body: { appendChild: () => {} },
    };
}

function makeWin({ responses = [], tokens = { access: 'a1', refresh: 'r1' } } = {}) {
    const state = {
        access: tokens.access,
        refresh: tokens.refresh,
        cleared: false,
    };
    const calls = [];
    const win = {
        location: { origin: 'http://localhost:8101', hostname: 'localhost', href: '' },
        top: { document: makeDoc(), location: { href: '' } },
        fetch: async (url, opts) => {
            calls.push({ url, opts });
            return typeof responses[0] === 'function' ? responses[0](url, opts) : responses.shift();
        },
        grindx: {
            config: {},
            session: {
                getToken: () => state.access,
                getRefreshToken: () => state.refresh,
                setTokens: ({ accessToken, refreshToken }) => {
                    state.access = accessToken;
                    state.refresh = refreshToken;
                },
                clear: () => {
                    state.cleared = true;
                    state.access = null;
                    state.refresh = null;
                },
            },
        },
    };
    return { win, state, calls };
}

test('createApiService envia Authorization e devolve o JSON', async () => {
    const { win, calls } = makeWin({ responses: [jsonResponse(200, { ok: true })] });
    const api = createApiService(win);

    const result = await api.get('/usuarios');

    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://localhost:8002/v1/usuarios');
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer a1');
});

test('401 ainda limpa a sessão e redireciona', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { win, state } = makeWin({ responses: [jsonResponse(401, { message: 'nope' })] });
    const api = createApiService(win);

    await assert.rejects(api.get('/usuarios'), /Sessão expirada/);
    assert.equal(state.cleared, true);

    t.mock.timers.tick(2000);
    assert.equal(win.top.location.href, 'index.html');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/frontend-webapp && node --test tests/apiService.test.js`
Expected: FAIL — `createApiService is not a function`.

- [ ] **Step 3: Add `getRefreshToken()` to `SessionManager` in `shared/app.js`**

Symmetric with `getToken()`, reading `refresh_token` from storage.

- [ ] **Step 4: Refactor `shared/apiService.js` into a factory**

Wrap the whole IIFE body in `function createApiService(win)`, replacing every `window` with `win` (in `resolveUrl`, `getBaseUrl`, `buildApiUrl`, `authHeaders`, `parseResponse`, `request`). Keep `parseResponse`'s current 401 branch byte-equivalent for now. End of file:

```js
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createApiService };
}

const root = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
if (root && root.document) {
    root.grindx = root.grindx || {};
    root.grindx.api = createApiService(root);
    root.grindx.ApiService = root.grindx.api;
}
```

Signature of the factory's `parseResponse`/`request` does not change.

- [ ] **Step 5: Run test to verify it passes**

Run: `cd apps/frontend-webapp && node --test tests/apiService.test.js`
Expected: PASS (2 testes).

- [ ] **Step 6: Commit**

```bash
git add apps/frontend-webapp/shared/app.js apps/frontend-webapp/shared/apiService.js apps/frontend-webapp/tests/apiService.test.js
git commit -m "refactor: extrai factory do apiService e getter de refresh token"
```

---

### Task 2: Refresh + retry único no `401`

**Files:**
- Modify: `apps/frontend-webapp/shared/apiService.js` (`request`, novo `refreshTokens`, novo `handleAuthFailure`)
- Test: `apps/frontend-webapp/tests/apiService.test.js`

**Interfaces:**
- Consumes: `win.grindx.session.getToken()`, `getRefreshToken()`, `setTokens()`; `win.fetch`.
- Produces: comportamento — `request()` repete a requisição uma única vez após refresh bem-sucedido; `handleAuthFailure()` limpa sessão, toast, redirect e lança `Error('Sessão expirada. Faça login novamente.')`.

- [ ] **Step 1: Write the failing tests**

Adicionar ao `tests/apiService.test.js`:

```js
test('401 renova o token e repete a requisição com o token novo', async () => {
    const { win, calls, state } = makeWin({
        responses: [
            jsonResponse(401, { message: 'expirado' }),
            jsonResponse(200, { access_token: 'a2', refresh_token: 'r2' }),
            jsonResponse(200, { dados: 1 }),
        ],
    });
    const api = createApiService(win);

    const result = await api.get('/usuarios', { pagina: 2 });

    assert.deepEqual(result, { dados: 1 });
    assert.equal(calls.length, 3);
    assert.equal(calls[1].url, 'http://localhost:8002/v1/auth/refresh');
    assert.deepEqual(JSON.parse(calls[1].opts.body), { refresh_token: 'r1' });
    assert.equal(calls[2].opts.headers.Authorization, 'Bearer a2');
    assert.equal(calls[2].url, 'http://localhost:8002/v1/usuarios?pagina=2');
    assert.equal(state.access, 'a2');
    assert.equal(state.refresh, 'r2');
    assert.equal(state.cleared, false);
});

test('retry de POST reenvia o body', async () => {
    const { win, calls } = makeWin({
        responses: [
            jsonResponse(401, {}),
            jsonResponse(200, { access_token: 'a2', refresh_token: 'r2' }),
            jsonResponse(200, { ok: true }),
        ],
    });
    const api = createApiService(win);

    await api.post('/usuarios', { nome: 'Ana' });

    assert.equal(calls[2].opts.method, 'POST');
    assert.deepEqual(JSON.parse(calls[2].opts.body), { nome: 'Ana' });
});

test('401 em /auth/token não tenta refresh nem redireciona', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { win, calls, state } = makeWin({
        responses: [jsonResponse(401, { message: 'Credenciais inválidas' })],
    });
    const api = createApiService(win);

    await assert.rejects(api.post('/auth/token', { username: 'x' }, { auth: false }), /Credenciais inválidas/);
    assert.equal(calls.length, 1);
    assert.equal(state.cleared, false);
    assert.equal(win.top.location.href, '');
});

test('sem refresh token vai direto para falha terminal', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { win, calls, state } = makeWin({
        responses: [jsonResponse(401, {})],
        tokens: { access: 'a1', refresh: null },
    });
    const api = createApiService(win);

    await assert.rejects(api.get('/usuarios'), /Sessão expirada/);
    assert.equal(calls.length, 1);
    assert.equal(state.cleared, true);
});

test('retry que também dá 401 não tenta refresh de novo', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { win, calls, state } = makeWin({
        responses: [
            jsonResponse(401, {}),
            jsonResponse(200, { access_token: 'a2', refresh_token: 'r2' }),
            jsonResponse(401, {}),
        ],
    });
    const api = createApiService(win);

    await assert.rejects(api.get('/usuarios'), /Sessão expirada/);
    assert.equal(calls.length, 3);
    assert.equal(state.cleared, true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/frontend-webapp && node --test tests/apiService.test.js`
Expected: FAIL — o `401` atual limpa a sessão direto, sem chamar `/auth/refresh`.

- [ ] **Step 3: Implementar `refreshTokens`, `handleAuthFailure` e o retry**

Regras exatas:

1. Mover o bloco de 401 de `parseResponse` para `handleAuthFailure()` (mesmo toast, mesmo `setTimeout` de 2 s, mesmo `throw`), usando `win` em vez de `window`.
2. `refreshTokens()`: usa `win.grindx.session.getRefreshToken()`; sem token → retorna `false`. `POST` em `buildApiUrl('/auth/refresh')` com `{ refresh_token }`. Status `401`/`403` → `false`. `response.ok` → `setTokens({ accessToken: data.access_token, refreshToken: data.refresh_token })` e `true`. Demais status → `false`. Erro de rede (`fetch` rejeita) → propaga.
3. `parseResponse` deixa de tratar 401 (apenas o caminho genérico de erro permanece).
4. `request()`, depois do `fetch`:

```js
if (response.status === 401) {
    if (endpoint === '/auth/token' || endpoint === '/auth/refresh') {
        return parseResponse(response); // mantém o erro da API (ex.: Credenciais inválidas)
    }
    if (options._retried) {
        return handleAuthFailure();
    }
    if (!(await refreshTokens())) {
        return handleAuthFailure();
    }
    return request(endpoint, { ...options, _retried: true });
}
return parseResponse(response);
```

5. `request()` continua montando `requestHeaders` (portanto `Authorization`) a cada chamada, e `data` a cada `body`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/frontend-webapp && node --test tests/apiService.test.js`
Expected: PASS (7 testes).

- [ ] **Step 5: Commit**

```bash
git add apps/frontend-webapp/shared/apiService.js apps/frontend-webapp/tests/apiService.test.js
git commit -m "fix: renova access token e repete requisicao apos 401"
```

---

### Task 3: Deduplicação de refresh e erro de rede

**Files:**
- Modify: `apps/frontend-webapp/shared/apiService.js` (promise compartilhada)
- Test: `apps/frontend-webapp/tests/apiService.test.js`

**Interfaces:**
- Consumes: `refreshTokens()` da Task 2.
- Produces: nenhuma nova assinatura — `refreshTokens()` passa a reutilizar a promise em voo.

- [ ] **Step 1: Write the failing tests**

```js
test('401 concorrentes usam um único refresh', async () => {
    let refreshes = 0;
    let releaseRefresh;
    const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
    const { win } = makeWin();
    win.fetch = async (url, opts) => {
        if (url.endsWith('/auth/refresh')) {
            refreshes += 1;
            await refreshGate;
            return jsonResponse(200, { access_token: 'a2', refresh_token: 'r2' });
        }
        if (opts.headers.Authorization === 'Bearer a1') return jsonResponse(401, {});
        return jsonResponse(200, { ok: true });
    };
    const api = createApiService(win);

    const pending = Promise.all([api.get('/a'), api.get('/b'), api.get('/c')]);
    await new Promise((resolve) => setImmediate(resolve)); // deixa os 3 chegarem ao refresh
    releaseRefresh();
    const results = await pending;

    assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.equal(refreshes, 1);
});

test('erro de rede no refresh preserva a sessão', async () => {
    const { win, state } = makeWin({
        responses: [
            jsonResponse(401, {}),
            () => Promise.reject(new Error('offline')),
        ],
    });
    const api = createApiService(win);

    await assert.rejects(api.get('/usuarios'), /offline/);
    assert.equal(state.cleared, false);
    assert.equal(state.access, 'a1');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/frontend-webapp && node --test tests/apiService.test.js`
Expected: FAIL — 3 refreshes no primeiro teste; sessão limpa no segundo.

- [ ] **Step 3: Implementar**

- No escopo da factory: `let refreshPromise = null;`.
- `refreshTokens()`: se `refreshPromise` existe, retorna ela; senão `refreshPromise = doRefresh().finally(() => { refreshPromise = null; })`.
- `doRefresh()` contém a lógica da Task 2 (pode permanecer no mesmo corpo).
- No `request()`, envolver `refreshTokens()` em `try/catch`: se `fetch` do refresh rejeitar, `throw` o erro (sem `handleAuthFailure`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/frontend-webapp && node --test tests/apiService.test.js`
Expected: PASS (9 testes).

- [ ] **Step 5: Commit**

```bash
git add apps/frontend-webapp/shared/apiService.js apps/frontend-webapp/tests/apiService.test.js
git commit -m "fix: deduplica refresh concorrente e preserva sessao em falha de rede"
```

---

### Task 4: Docs sync + verificação final

**Files:**
- Modify: `docs/SECURITY.md:17`
- Modify: `README.md:31`
- Modify: `docs/API.md:40-47`

**Interfaces:**
- Consumes: comportamento da Task 2/3.
- Produces: documentação coerente.

- [ ] **Step 1: Atualizar a documentação**

- `docs/SECURITY.md:17`: acrescentar que o frontend (`shared/apiService.js`) renova automaticamente no primeiro `401` e repete a requisição; falha de rede não encerra a sessão.
- `README.md:31`: mesma frase de uma linha.
- `docs/API.md` (seção `POST /v1/auth/refresh`): registrar que é chamado automaticamente pelo `apiService`, uma vez por sessão expirada.

- [ ] **Step 2: Rodar a suíte frontend completa**

Run: `cd apps/frontend-webapp && node --test tests/`
Expected: PASS em `apiService.test.js`, `inactivity.test.js`, `mensagensWidget.test.js`, `notificationBridge.test.js`, `serverLogout.test.js`.

- [ ] **Step 3: Commit**

```bash
git add README.md docs/SECURITY.md docs/API.md
git commit -m "docs: renovacao automatica do access token"
```

---

## Self-Review

- **Cobertura da spec:** refresh reativo (Task 2), dedupe (Task 3), erro de rede (Task 3), endpoints de auth excluídos (Task 2), retry único (Task 2), docs (Task 4). Sem backend/migration — conforme não-objetivos.
- **Tipos/assinaturas:** `createApiService(win)` usado igualmente nas Tasks 1-3; `getRefreshToken()` definido na Task 1 e consumido na 2; `handleAuthFailure()` só na Task 2.
- **Review Focus:** cada linha virou teste nas Tasks 2 e 3.
- **Proporção:** 4 tarefas, 9 testes novos, nenhuma transcrição integral do arquivo.
