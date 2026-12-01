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
