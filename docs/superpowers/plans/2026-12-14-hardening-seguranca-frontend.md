# Hardening de Segurança — Frontend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Matar a cadeia de XSS do frontend (tokens em `localStorage` + ~15 sinks de `innerHTML` sem escape) e corrigir a higiene de requisição (422 legível, 16 fetches crus sem refresh, double-submit, listener acumulado).

**Architecture:** Uma função `escapeHtml` compartilhada exposta em `window.grindx.escapeHtml` (vive em `shared/apiService.js`, que já roda em toda página e já é requireável/testável em Node) e aplicada em todos os sinks listados em C-03; o `apiService` ganha parser do 422, refresh fail-closed e suporte a `rawBody`/`parse` para absorver os fetches crus; botões de submit desabilitam durante o request.

**Tech Stack:** JavaScript vanilla (ES2020), `node:test` para os testes do `apiService` (padrão existente em `apps/frontend-webapp/tests/apiService.test.js`), service worker.

**Spec:** `docs/superpowers/specs/2026-12-14-hardening-seguranca-design.md` (decisões D8-D10)
**Dependência backend:** Task B3 do plan backend expõe `GET /v1/usuarios/{id}/completo` (admin) — o modal de edição consome esse endpoint aqui (Task F2).

## Global Constraints

- Sem frameworks, sem build step: vanilla JS puro, IIFE, `window.grindx`.
- Ordem de scripts nos módulos é fixa (AGENTS.md): `config.js` → `app.js` → `apiService.js` → `baseController.js` → `script.js`. Nenhum task adiciona arquivo novo a essa ordem — `escapeHtml` vai no `apiService.js` existente.
- Toda cor/fonte via `var(--...)` (não há mudança de estilo neste plan, mas vale para qualquer ajuste).
- `sw.js`: qualquer task que altere arquivo do precache (`shared/*.js`) bumpa `CACHE` (`grindx-v5` → `grindx-v6`, depois `v7` se precisar de novo bump no mesmo branch).
- Commits: título em inglês (conventional commits), corpo em português; branch `fix/*` → `Develop`.
- Testes Node: `cd apps/frontend-webapp && node --test tests/`.
- Não migrar o token para cookie neste plan (backlog da spec).

## Review Focus

1. **Atributos com aspas** — `data-url="${mod.url}"` e `onclick="...('${template.slug}')"` quebram o atributo com `'` ou `"` no valor; `escapeHtml` escapa os dois. Verificação: Task F1, teste unitário cobre `"` e `'`; Task F3 manual com slug `a'b`.
2. **Escape duplo** — valores que já vêm com `&amp;` do banco não são re-escapados (nenhum sink atual faz isso); não "normalizar" antes de escapar. Teste: Task F1, `escapeHtml('&lt;')` vira `&amp;lt;` (esperado, sem normalização).
3. **Anexos não podem quebrar** — upload (FormData) e download (blob) passam a usar o `apiService`; um `Content-Type` errado quebra o multipart. Teste: Task F4, `test_post_raw_body_sends_formdata_untouched`.
4. **401 no upload/download de anexo** — antes desses fetches não faziam nem logout; agora seguem o fluxo de refresh/retry do apiService. Teste: Task F4, `test_raw_request_retries_after_refresh` (se existir padrão equivalente no arquivo, replicar).
5. **sw.js bump esquecido** — JS velho servido por até sempre; cada task que mexe em `shared/*.js` tem step de bump verificado por grep do valor novo.

---

### Task F1: `escapeHtml` compartilhado + sinks do mensageiro

**Files:**
- Modify: `apps/frontend-webapp/shared/apiService.js` (função + export)
- Modify: `apps/frontend-webapp/modules/mensagens/script.js:65-67, 134, 234`
- Modify: `apps/frontend-webapp/sw.js:1` (CACHE bump)
- Test: `apps/frontend-webapp/tests/apiService.test.js`

**Interfaces:**
- Produces: `window.grindx.escapeHtml(value: string): string` — escapa `& < > " '`; também exportado como `module.exports.escapeHtml` (Tasks F2/F3 consomem `window.grindx.escapeHtml` dentro dos módulos).

- [ ] **Step 1: Write the failing test**

Em `tests/apiService.test.js`:

```js
const { escapeHtml } = require('../shared/apiService.js');

test('escapeHtml escapa os cinco caracteres perigosos', () => {
    assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    assert.equal(escapeHtml("a'b"), 'a&#39;b');
    assert.equal(escapeHtml('a&b'), 'a&amp;b');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(0), '0');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/frontend-webapp && node --test tests/`
Expected: FAIL — `escapeHtml` não é exportada.

- [ ] **Step 3: Implementar**

1. Em `shared/apiService.js`, função pura (copiada de `widget/widget.js:61-67`, que já faz certo):
   ```js
   function escapeHtml(value) {
       return String(value ?? '').replace(/[&<>"']/g, (c) => ({
           '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
       })[c]);
   }
   ```
2. No bloco de export do módulo: `module.exports = { createApiService, escapeHtml };`
3. No IIFE do rodapé: `globalScope.grindx.escapeHtml = escapeHtml;`
4. `modules/mensagens/script.js`:
   - `:65-67` — `<option value="${u.id}">${window.grindx.escapeHtml(u.nome_completo || u.username)}</option>`
   - `:134` e `:234` — `window.grindx.escapeHtml(m.remetente_nome || 'Sistema')`
5. `sw.js:1` — `CACHE = 'grindx-v6'` (apiService.js está no precache).

- [ ] **Step 4: Run test + verificação manual**

Run: `cd apps/frontend-webapp && node --test tests/`
Expected: PASS.

Manual (portal rodando, `make dev-all`): via módulo `users`, renomear um usuário de teste para `<img src=x onerror="window.__xss=1">`; como destinatário, abrir o mensageiro e ler uma mensagem dele. Esperado: nome aparece como texto literal (entidades visíveis só no DOM inspector), `window.__xss` undefined no console, nenhum request para URL estranha no Network. Restaurar o nome depois.

- [ ] **Step 5: Commit**

```bash
git add apps/frontend-webapp/shared/apiService.js apps/frontend-webapp/modules/mensagens/script.js apps/frontend-webapp/sw.js apps/frontend-webapp/tests/apiService.test.js
git commit -m "feat: shared escapeHtml and messenger XSS sinks

escapeHtml exposta em window.grindx.escapeHtml (apiService);
select de destinatarios e remetente_nome do mensageiro escapados.
sw CACHE bump v6."
```

---

### Task F2: Sinks das tabelas — users, admins, auditoria

Depende de: Task F1 (`window.grindx.escapeHtml`).

**Files:**
- Modify: `apps/frontend-webapp/modules/users/script.js:22, 26`
- Modify: `apps/frontend-webapp/modules/admins/script.js:19, 23`
- Modify: `apps/frontend-webapp/modules/auditoria/script.js:14, 33, 146`
- Modify: `apps/frontend-webapp/modules/users/script.js` e `admins/script.js` (modal de edição: consumir `GET /v1/usuarios/{id}/completo` do Task B3)

**Interfaces:**
- Consumes: `window.grindx.escapeHtml` (F1); `GET /v1/usuarios/{id}/completo` (backend Task B3, admin-only).
- Produces: modal de edição busca PII no endpoint admin; em 403, inputs de PII ficam vazios e `disabled`.

- [ ] **Step 1: Escapar as colunas**

1. `users/script.js:22` — `${window.grindx.escapeHtml(user.nome_completo)}`; `:26` — render de email com `window.grindx.escapeHtml(user.email)`.
2. `admins/script.js:19, 23` — idem (nomes e emails).
3. `auditoria/script.js:14, 33` — `window.grindx.escapeHtml(...)` em `usuario_nome_completo`/`usuario_username`; `:146` — `window.grindx.escapeHtml(c)` no badge de campo.

- [ ] **Step 2: Modal de edição sem PII da listagem**

No fluxo de edição (`users/script.js` `fillEditForm` em torno de `:321-349`, e o equivalente em `admins/script.js`): a linha da tabela não traz mais PII (Task B3 removeu do `GET /v1/usuarios`). Trocar para:

1. Ao abrir o modal, `await window.grindx.api.get(`/usuarios/${user.id}/completo)`; preencher os campos de PII (`userCpf`, `userRg`, `userSalario`, `userEndereco`, `userNumero`, `userCep`, `userBairro`, `userCidade`, `userUf`, `userTelefone`, `userCelular`) com essa resposta; campos comuns seguem da linha.
2. Em erro 403 (operador): deixar os inputs de PII vazios e `disabled`, e o submit não envia essas chaves (o backend já descarta, mas não enviar evita confusão).
3. `PUT` de admin continua enviando PII normalmente.

- [ ] **Step 3: Verificação manual**

1. Como admin: editar usuário — PII preenchida, salvar funciona (nome/CPF persistem).
2. Como operador: editar usuário — campos de PII vazios/desabilitados, salvar só campos comuns funciona; PII do banco intacta (conferir como admin depois).
3. Renomear usuário de teste para `<img src=x onerror="window.__xss=1">`: tabela de users/admins mostra texto literal, `window.__xss` undefined.

- [ ] **Step 4: Commit**

```bash
git add apps/frontend-webapp/modules/users/script.js apps/frontend-webapp/modules/admins/script.js apps/frontend-webapp/modules/auditoria/script.js
git commit -m "fix: escape table sinks and move PII edit to admin endpoint

Tabelas de users/admins e log de auditoria escapam valores da API;
modal de edicao busca PII em /usuarios/{id}/completo (403 para
operador deixa campos travados)."
```

---

### Task F3: Sinks do dashboard, structure e admin-skins

Depende de: Task F1 (`window.grindx.escapeHtml`).

**Files:**
- Modify: `apps/frontend-webapp/dashboard.js:247-248, 253-254, 262-263, 273-274, 382-383, 389-390, 398-399, 408-409`
- Modify: `apps/frontend-webapp/modules/structure/script.js:168, 181-182, 415, 430, 562-565`
- Modify: `apps/frontend-webapp/modules/admin-skins/script.js:327, 363`

**Interfaces:**
- Consumes: `window.grindx.escapeHtml` (F1).

- [ ] **Step 1: Escapar os sinks do dashboard**

Todo template com dado da API (`aba.nome`, `mod.nome`, `mod.url`, `mod.slug`, `mod.icone`) dentro de `innerHTML` (`dashboard.js:224, 286`) recebe `window.grindx.escapeHtml(...)` — inclusive nos atributos `data-module="${...}"` e `data-url="${...}"` (o escape de `"` fecha a quebra de atributo). São 8 blocos nas linhas listadas.

- [ ] **Step 2: Escapar os sinks do structure**

`structure/script.js:168` (`aba.nome`), `:181-182` (`item.nome`, `item.url`), `:415`, `:430`, `:562-565` (picker: `m.nome`, `m.url`, `m.aba_vinculada`) — mesmo tratamento.

- [ ] **Step 3: Escapar os sinks do admin-skins**

1. `admin-skins/script.js:327` — `window.grindx.escapeHtml(skin.name)`.
2. `:363` — o `template.slug` está dentro de `onclick="window.adminSkins.selectTemplate('...')"`: envolver o valor com `window.grindx.escapeHtml(template.slug)` cobre a quebra por `'`.

- [ ] **Step 4: Verificação manual**

1. No módulo `structure` (admin), criar uma aba chamada `<img src=x onerror="window.__xss=1">` e um módulo com nome `Teste" onmouseover="window.__xss=2`: dashboard, sidebar e structure renderizam texto literal; `window.__xss` undefined. Deletar a aba/módulo de teste depois.
2. No admin-skins, criar template com slug contendo `'` (via import ou seed): o card renderiza e o clique em selecionar funciona sem erro de sintaxe.
3. Recarregar com o service worker ativo (F5 duas vezes) — sem regressão visual no menu.

- [ ] **Step 5: Commit**

```bash
git add apps/frontend-webapp/dashboard.js apps/frontend-webapp/modules/structure/script.js apps/frontend-webapp/modules/admin-skins/script.js
git commit -m "fix: escape portal menu, structure and skins sinks

Nomes/URLs/slugs de abas, modulos e skins escapados antes de
innerHTML, inclusive em atributos data-* e onclick."
```

---

### Task F4: apiService — 422 legível, refresh fail-closed, `rawBody`/`parse`

**Files:**
- Modify: `apps/frontend-webapp/shared/apiService.js:94-113` (`parseResponse`), `:60-81` (`doRefresh`), `:115-147` (`request`)
- Modify: `apps/frontend-webapp/sw.js:1` (CACHE bump — apiService no precache)
- Test: `apps/frontend-webapp/tests/apiService.test.js`

**Interfaces:**
- Produces: `request(endpoint, { rawBody: boolean, parse: 'json' | 'blob' | 'text' })` (Task F5 consome); erro de 422 vira `Error` com mensagens legíveis; falha de rede no refresh chama `handleAuthFailure()`.

- [ ] **Step 1: Write the failing tests**

Em `tests/apiService.test.js` (usar `jsonResponse`/`makeWin` existentes):

```js
test('422 com detail de lista vira mensagem legível', async () => {
    const { win } = makeWin({ responses: [jsonResponse(422, { detail: [{ loc: ['body', 'password'], msg: 'String should have at least 6 characters' }] })] });
    const api = createApiService(win);
    await assert.rejects(api.post('/usuarios', {}), (err) =>
        err.message.includes('String should have at least 6 characters') && !err.message.includes('[object Object]'));
});

test('refresh com erro de rede faz logout', async () => {
    const { win, state } = makeWin({ responses: [] });
    win.fetch = async () => { throw new TypeError('fetch failed'); }; // derruba o request E o refresh
    const api = createApiService(win);
    await assert.rejects(api.get('/usuarios'), () => state.cleared === true);
});

test('post com rawBody envia FormData sem Content-Type de JSON', async () => {
    const { win, calls } = makeWin({ responses: [jsonResponse(201, { ok: true })] });
    const api = createApiService(win);
    const fd = new FormData();
    fd.append('file', 'x');
    await api.post('/mensagens/1/anexos', fd, { rawBody: true });
    assert.equal(calls[0].opts.body, fd);
    assert.equal((calls[0].opts.headers['Content-Type'] || '').includes('application/json'), false);
});

test('get com parse blob devolve a resposta crua', async () => {
    const blobRes = { status: 200, ok: true, headers: { get: () => 'application/octet-stream' }, blob: async () => 'BLOB' };
    const { win } = makeWin({ responses: [blobRes] });
    const api = createApiService(win);
    assert.equal(await api.get('/mensagens/1/anexos/9', {}, { parse: 'blob' }), 'BLOB');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/frontend-webapp && node --test tests/`
Expected: FAIL — 422 stringifica lista; erro de rede propaga sem logout; `rawBody`/`parse` não existem.

- [ ] **Step 3: Implementar**

1. `parseResponse` (com um parâmetro `parseMode = 'json'`):
   - `if (Array.isArray(payload?.detail))` → `message = payload.detail.map((d) => d?.msg).filter(Boolean).join('; ') || 'Erro de validação'`.
   - `parseMode === 'blob'` → `return response.blob()`; `parseMode === 'text'` → `return response.text()` (antes do parse de JSON).
2. `request()`: no bloco 401, envolver `await refreshTokens()` em `try/catch` — no catch, `return handleAuthFailure()` (rede caída = sessão limpa e redirect, sem erro genérico).
3. `request()` options: `rawBody` e `parse`; quando `rawBody`, `fetchOptions.body = data` **sem** setar `Content-Type` (o browser define o boundary do multipart); quando `parse`, repassar ao `parseResponse(response, parse)`.
4. `sw.js` — `CACHE = 'grindx-v7'`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/frontend-webapp && node --test tests/`
Expected: PASS — suíte inteira (os testes existentes de 401/refresh continuam verdes).

- [ ] **Step 5: Commit**

```bash
git add apps/frontend-webapp/shared/apiService.js apps/frontend-webapp/sw.js apps/frontend-webapp/tests/apiService.test.js
git commit -m "feat: readable 422 errors, fail-closed refresh and raw body support

parseResponse formata detail[] do FastAPI; erro de rede no refresh
faz logout limpo; request aceita rawBody (FormData) e parse blob/text.
sw CACHE bump v7."
```

---

### Task F5: Migrar os 16 fetches crus para o `apiService`

Depende de: Task F4 (`rawBody`/`parse`).

**Files:**
- Modify: `apps/frontend-webapp/modules/admin-skins/script.js:285, 298, 415, 514, 648, 707, 799, 847, 882, 1166, 1225` e a construção de baseUrl duplicada (`:19`)
- Modify: `apps/frontend-webapp/modules/mensagens/script.js:413` (uploadAnexos), `:424` (downloadAnexo)
- Modify: `apps/frontend-webapp/shared/skinLoader.js:153-158`
- Modify: `apps/frontend-webapp/dashboard.js:775-780` (preview de skin)
- Modify: `apps/frontend-webapp/sw.js:1` (CACHE bump se algum arquivo alterado estiver no precache — skinLoader.js está; conferir a lista `STATIC_ASSETS`)

**Interfaces:**
- Consumes: `window.grindx.api.get/post/put/delete` com `{ rawBody, parse }` (F4).
- Produces: zero `fetch(` com `Authorization` manual fora de `shared/serverLogout.js` (que é fire-and-forget deliberado e fica).

- [ ] **Step 1: Migrar admin-skins (11 fetches)**

Cada `fetch(this._buildUrl(...), { headers: { Authorization: Bearer ${this.token} } })` vira `window.grindx.api.get/post/put/delete(...)` (JSON normal — sem rawBody). Remover a baseUrl duplicada (`script.js:19`) e o uso de `this.token`. São chamadas JSON em CRUD de skins/templates — sem blob/FormData.

- [ ] **Step 2: Migrar mensagens (2 fetches)**

1. `uploadAnexos` (`:413`) — `await window.grindx.api.post(`/mensagens/${id}/anexos`, formData, { rawBody: true })`.
2. `downloadAnexo` (`:424`) — `const res = await window.grindx.api.get(url, {}, { parse: 'blob' })` → `URL.createObjectURL(res)` no lugar do `response.blob()` atual.

- [ ] **Step 3: Migrar skinLoader e dashboard preview**

1. `skinLoader.js:153-158` → `window.grindx.api.get(path)` (mantém o cache local que o arquivo já faz em volta).
2. `dashboard.js:775-780` → `window.grindx.api.get(url)` (mesma baseUrl que o apiService já resolve; remover o fallback duplicado `:777-778`).

- [ ] **Step 4: Verificar que sobrou zero fetch cru + smoke manual**

Run: `cd apps/frontend-webapp && findstr /s /n "Authorization" *.js`
Expected: só `shared/apiService.js` (authHeaders) e `shared/serverLogout.js` (fire-and-forget documentado).

Manual: upload de anexo numa mensagem, download do mesmo anexo, CRUD completo no admin-skins, troca de skin com preview no dashboard — tudo funciona logado; expirar o access token (esperar 30 min ou encurtar `ACCESS_TOKEN_EXPIRE_MINUTES` localmente) e repetir um upload: o refresh acontece sozinho e o request completa (antes falhava silenciosamente).

- [ ] **Step 5: Commit**

```bash
git add apps/frontend-webapp/modules/admin-skins/script.js apps/frontend-webapp/modules/mensagens/script.js apps/frontend-webapp/shared/skinLoader.js apps/frontend-webapp/dashboard.js apps/frontend-webapp/sw.js
git commit -m "refactor: migrate raw authorized fetches to apiService

16 fetches com Authorization manual migram para window.grindx.api
(herdam refresh/retry de 401); upload usa rawBody, download usa
parse blob; baseUrl duplicada removida."
```

---

### Task F6: Double-submit + listener único do topbar

**Files:**
- Modify: `apps/frontend-webapp/modules/users/script.js:352-410` (`saveUser`)
- Modify: `apps/frontend-webapp/modules/admins/script.js:323-382`
- Modify: `apps/frontend-webapp/modules/mensagens/script.js:339-385` (`enviarMensagem`)
- Modify: `apps/frontend-webapp/modules/structure/script.js:233-254, 326-374` (`saveAba`, `saveModulo`)
- Modify: `apps/frontend-webapp/modules/admin-skins/script.js:795-840` (`saveSkin`)
- Modify: `apps/frontend-webapp/dashboard.js:336-342` (listener do document)

**Interfaces:**
- Consumes: padrão existente de `modules/profile/script.js:149-156` (`setLoading` + `finally`) como referência de como o repo faz.

- [ ] **Step 1: Desabilitar botões durante o submit**

Em cada handler: primeira linha `btn.disabled = true` (o botão do form, capturado como o profile faz); última garantia `finally { btn.disabled = false; }`. São 5 handlers: `saveUser`, o equivalente do admins, `enviarMensagem`, `saveAba`/`saveModulo`, `saveSkin`. Não criar helper novo — inline nos 5, três linhas cada.

- [ ] **Step 2: Listener único do topbar**

Em `dashboard.js`: tirar o `document.addEventListener('click', ...)` de dentro de `_bindTopbarDropdowns()` (`:336-342`) e registrá-lo uma única vez, com guard no escopo do IIFE:

```js
let topbarClickBound = false;
// dentro de _bindTopbarDropdowns, no lugar do addEventListener atual:
if (!topbarClickBound) {
    topbarClickBound = true;
    document.addEventListener('click', (e) => { /* mesma lógica atual */ });
}
```

O listener atual referencia `groups` do closure — mover o registro para depois do primeiro `groups` estar disponível, mantendo a lógica de fechamento de dropdowns idêntica (ler o bloco inteiro antes de mover).

- [ ] **Step 3: Verificação manual**

1. Cada formulário: clicar rápido 3× no salvar com Network aberto — exatamente 1 POST.
2. Dashboard com layout topbar: disparar `profile-saved`/`sidebar-update` (salvar perfil) e rodar `getEventListeners(document).click.length` no console — permanece 1 (antes crescia a cada re-render).
3. Dropdowns do topbar continuam abrindo/fechando.

- [ ] **Step 4: Commit**

```bash
git add apps/frontend-webapp/modules/users/script.js apps/frontend-webapp/modules/admins/script.js apps/frontend-webapp/modules/mensagens/script.js apps/frontend-webapp/modules/structure/script.js apps/frontend-webapp/modules/admin-skins/script.js apps/frontend-webapp/dashboard.js
git commit -m "fix: prevent double submit and duplicate topbar listener

Handlers de salvar desabilitam o botao ate o finally; listener de
click do document e registrado uma unica vez com guard."
```
