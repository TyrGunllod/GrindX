# Design: Renovação de sessão (issue #8 — "Seção expira mesmo em uso")

**Data da Especificação:** 2026-12-01
**Versão:** 1.0
**Branch:** `fix/sessao-expira-mesmo-em-uso`
**Issue:** #8 — *Seção expira, mesmo apos pressionar o botão de inatividade ou nem aparece o botão e simplesmente sai dizendo que expirou a seção.*

---

## 1. Contexto e problema

Existem hoje **dois relógios independentes de 30 minutos**:

| Relógio | Onde | Reinicia com atividade | Reinicia ao clicar no botão |
|---|---|---|---|
| Timer de inatividade (JS) | `shared/inactivity.js:36-37` — aviso em 29 min, logout em 30 min | Sim | Sim |
| Expiração do JWT (`exp`) | `app/core/config.py:27` + `app/auth/service.py:380` | **Não** (absoluto desde o login) | **Não** |

O `refresh_token` (7 dias, `REFRESH_TOKEN_EXPIRE_DAYS`) é emitido e guardado no
`localStorage` (`shared/app.js:87-89`, `script.js:46-48`), o backend já expõe
`POST /v1/auth/refresh` funcional (`app/auth/router.py:85-111`) — mas **nada no
frontend chama esse endpoint**. O único vestígio é a exclusão de URL em
`shared/apiService.js:54`.

Consequências observadas:

1. **Usuário ativo:** o timer de inatividade reinicia a cada evento, então o modal
   dos 29 min nunca aparece — porém o access token morre aos 30 min de login. O
   polling do mensageiro (30 s, `shared/mensagensWidget.js:13,64-66`) garante um
   `401` em até 30 s, e `shared/apiService.js:52-67` limpa a sessão e redireciona
   com o toast *"Sessão expirada"*.
2. **Usuário ocioso:** o modal aparece aos 29 min com contagem de 60 s — o fim da
   contagem coincide com a morte do token. Clicar em "Sim, estou aqui!" reinicia
   apenas o timer JS; o `401` vem logo depois.
3. **Sessão de auditoria órfã:** o logout de inatividade chama
   `serverLogout.notify()` (`inactivity.js:197-198`) com o token já expirado; o
   `POST /v1/auth/logout` responde `401`, o erro é engolido e
   `AuditService.fechar_sessao` nunca roda.

**Conclusão:** não é bug do tracker de inatividade — é ausência de renovação do
access token.

---

## 2. Objetivos

- Usuário com atividade contínua permanece logado além dos 30 min, sem erro visível
  nem redirecionamento.
- O logout por **inatividade** continua em 30 min e continua sendo exclusivamente
  responsabilidade de `shared/inactivity.js`.
- Nenhuma requisição legítima falha por causa de token vencido.
- Logout explícito e logout por inatividade passam a chegar ao backend com token
  válido na maioria dos casos, fechando a sessão de auditoria.

## 3. Não-objetivos

- Alterar `ACCESS_TOKEN_EXPIRE_MINUTES` ou `REFRESH_TOKEN_EXPIRE_DAYS`.
- Sliding expiration no backend / reemissão de token a cada request.
- Revogação de refresh tokens, rotação com blacklist, ou claim de tipo de token.
- Mudar a UX do modal de inatividade.
- Corrigir sessões de auditoria que já ficaram órfãs.

## 4. Anti-objetivos

- Fazer o refresh **aumentar** a janela de inatividade (ex.: refresh periódico que
  mantém a sessão viva mesmo com o usuário ausente e o tracker desligado).
- Silenciar erros de rede transformando-os em logout.
- Duplicar tratamento de `401` em cada módulo/controller.

---

## 5. Restrições

- Frontend é vanilla JS, sem build step; módulos são carregados em iframe na mesma
  origem e compartilham `localStorage`.
- `shared/apiService.js` é o único ponto por onde passam as chamadas autenticadas —
  qualquer mudança ali cobre dashboard, módulos e widgets.
- Testes frontend rodam com `node --test` (`cd apps/frontend-webapp && node --test tests/`),
  sem browser; `apiService.js` hoje não é exportável no Node.
- Nada de `401` deve virar loop.

---

## 6. Abordagens consideradas

### A. Refresh reativo no `apiService` (escolhida)

No `request()`, ao receber `401` de um endpoint autenticado: tenta **uma** vez
`POST /auth/refresh` com o `refresh_token`, grava o novo par e repete a requisição
original. Se o refresh falhar com `401`, executa o fluxo atual (limpar sessão +
toast + redirect).

- **Prós:** uma mudança central, cobre todos os callers; transparente para o usuário;
  deduplicação simples para requisições concorrentes; sem parsing de JWT; não mexe no
  tracker.
- **Contras:** toda sessão ativa gera um request que falha antes do refresh (custo
  desprezível: 1 request a cada 30 min por cliente).

### B. Refresh proativo agendado

Agendar refresh antes do `exp` (ex.: aos 25 min, ou ao voltar o foco da aba).

- **Prós:** nenhum request falha.
- **Contras:** exige decodificar `exp`, gerenciar timers por aba, `visibilitychange`,
  múltiplas abas e o que fazer quando a aba fica em background (timers throttled).
  Muito mais superfície para o mesmo resultado.

### C. Sliding session no backend

Middleware reemite o access token em cada resposta válida.

- **Prós:** conceitualmente limpo.
- **Contras:** muda o contrato para todos os clientes, exige header de resposta,
  altera o `api-service` e o CORS exposto; blast radius grande para um bug de frontend.

**Escolha: A.** É a menor mudança que resolve o problema inteiro e não altera o
modelo de segurança (o token continua expirando em 30 min; quem renova é o cliente,
enquanto houver requisições).

---

## 7. Desenho da solução (abordagem A)

### 7.1 Fluxo

```
request(method, url, headers)
  └─ fetch
       ├─ status != 401  → parseResponse (comportamento atual)
       ├─ status == 401 e url ∈ {/auth/token, /auth/refresh} → parseResponse (atual)
       └─ status == 401 autenticado
            ├─ sem refresh_token → falha de autenticação (limpar + toast + redirect)
            ├─ await refreshTokens()          (promise compartilhada)
            │    ├─ sucesso → setTokens(access, refresh); rebuild auth header
            │    │            └─ repetir a requisição UMA vez → parseResponse
            │    ├─ HTTP 401 → falha de autenticação (limpar + toast + redirect)
            │    └─ erro de rede/offline → relançar o erro original, MANTER sessão
```

### 7.2 Regras

1. **Uma tentativa de refresh por requisição.** A requisição repetida não entra no
   fluxo de refresh de novo (flag `_retried`), evitando loop.
2. **Deduplicação:** um único `Promise` de refresh em voo; requisições concorrentes
   aguardam o mesmo resultado.
3. **Erro de rede ≠ sessão inválida.** Só limpa a sessão quando o refresh responde
   `401`/`403` (refresh token inválido/expirado) ou quando não existe `refresh_token`.
   Falha de rede mantém a sessão.
4. **Sem refresh** em `/auth/token` e `/auth/refresh`.
5. Tokens novos são gravados via `grindx.session.setTokens()` (mesmo storage), então
   outras abas recebem pelo listener de `storage` (`app.js:62-75`) e os iframes leem
   o `localStorage` compartilhado.
6. O header `Authorization` é reconstruído a cada tentativa (não reaproveita o header
   antigo).
7. O comportamento de falha terminal continua idêntico ao de hoje: `session.clear()`,
   toast *"Sessão expirada. Você será redirecionado."*, redirect para `index.html`
   (extraído de `parseResponse` para uma função única `handleAuthFailure()`).

### 7.3 Mudanças por arquivo

| Arquivo | Mudança |
|---|---|
| `apps/frontend-webapp/shared/apiService.js` | `refreshTokens()` com dedupe; retry único no `request()`; `handleAuthFailure()` extraído; export `{ createApiService }` para testes (IIFE passa `window`), mantendo `window.grindx.api` intacto |
| `apps/frontend-webapp/shared/app.js` | `SessionManager.getRefreshToken()` (simétrico a `getToken()`) |
| `apps/frontend-webapp/tests/apiService.test.js` (novo) | Testes com `fetch` fake e `window` fake |
| `README.md`, `docs/SETUP.md`, `docs/SECURITY.md` | Explicar que o access token expira em 30 min mas é renovado automaticamente enquanto houver requisições (Docs Sync) |

Nenhuma alteração em backend, migration, `inactivity.js` ou módulos.

### 7.4 Comportamento resultante

| Cenário | Antes | Depois |
|---|---|---|
| Usuário ativo por 2 h | Expulso aos 30 min | Continua logado (refresh a cada ~30 min) |
| Ocioso 29 min, clica "Sim, estou aqui!" | Expulso segundos depois | Continua; próximo request renova |
| Ocioso 30 min (sem clique) | Logout (JS) + 401 | Logout (JS), com token válido → auditoria fecha |
| Refresh token vencido (7 dias) | Expulso | Expulso (comportamento atual) |
| API offline durante refresh | Expulso | Erro naquela requisição; sessão mantida |
| 5 requests simultâneos após expirar | — | 1 refresh + 5 retries |

---

## 8. Casos de borda

- **Logout explícito (`Sair`)** limpa os tokens antes de qualquer refresh pendente → a
  promise de refresh que resolver depois deve ser ignorada se `refresh_token` já não
  existir.
- **Múltiplas abas** podem refrescar em paralelo; o backend emite um novo par sem
  revogar o anterior (`service.py:113-133`), então não há corrida destrutiva — a
  última gravação vence e ambas são válidas.
- **Iframes:** herdam o `apiService` da própria página; o `localStorage` é o mesmo, e
  o token renovado no iframe vale no dashboard.
- **401 legítimo de autorização** (ex.: usuário desativado) com refresh válido: o
  retry retorna 401 de novo → falha terminal. Custo: 1 refresh extra. Aceitável.

---

## 9. Testes

`apps/frontend-webapp/tests/apiService.test.js` (`node --test`, `fetch` fake):

1. `401` → refresh OK → retry OK: retorna o payload, `setTokens` chamado, sem redirect.
2. `401` → refresh `401`: `session.clear()` + redirect + erro lançado.
3. `401` → refresh com erro de rede: sessão **não** é limpa, erro original propagado.
4. Dois `401` concorrentes: apenas **um** `POST /auth/refresh`.
5. `POST /auth/token` com `401`: não tenta refresh (evita loop de login).
6. Sem `refresh_token`: não tenta refresh, vai direto para falha terminal.
7. Retry que também dá `401`: sem segundo refresh (guarda `_retried`).

Regressão: `node --test tests/` completo (inactivity, mensagensWidget, notificationBridge, serverLogout).

---

## 10. Observabilidade e rollback

- Sem novos endpoints ou logs no backend.
- Diagnóstico: se "Sessão expirada" ainda aparecer com o usuário ativo, verificar no
  DevTools se `POST /v1/auth/refresh` foi chamado e qual status retornou.
- Rollback = reverter apenas `shared/apiService.js` e deletar o teste novo; nenhum
  estado persistido muda.

---

## 11. Deixado para o implementador

- Nome exato das funções internas (`refreshTokens`, `handleAuthFailure`) e formato do
  export para testes.
- Se o retry deve reenviar `body` (sim — `RequestInit` é reconstruído, não reutilizado).
- Texto/estilo do toast permanece o atual.
- Atualizar a linha de `docs/` que descreve a expiração de 30 min, apontando a
  renovação automática.

---

## 12. Limitação conhecida (fora de escopo)

Se o refresh token estiver vencido (7 dias) ou o usuário for desativado, a falha é
terminal e o `POST /v1/auth/logout` ainda exige token válido — a sessão de auditoria
correspondente permanece aberta.

Acompanhamento: **issue #9** (`fix/sessao-auditoria-token-expirado`).
