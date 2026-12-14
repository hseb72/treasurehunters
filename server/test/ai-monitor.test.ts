import Anthropic from '@anthropic-ai/sdk';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anthropicClient, setAnthropicObserver } from '../src/ai/client.js';
import { AiMonitor, classifyAiError, Notifier } from '../src/ai/monitor.js';
import { buildApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { DemoGenerator } from '../src/generation/generator.js';
import { TEST_DB } from './helpers.js';

const apiError = (status: number, type: string) =>
  Anthropic.APIError.generate(
    status,
    { type: 'error', error: { type, message: type } },
    undefined,
    new Headers(),
  );

/** Moniteur sur une horloge et une sonde pilotées par le test. */
function harness() {
  let clock = Date.parse('2026-12-14T10:00:00Z');
  const sent: string[] = [];
  const probes: boolean[] = [];
  let failure: unknown = null;
  const notifier: Notifier = { notify: async (t) => void sent.push(t) };
  const monitor = new AiMonitor({
    name: 'SecretTracks (test)',
    notifier,
    log: () => {},
    now: () => clock,
    probe: async (paid) => {
      probes.push(paid);
      if (failure) throw failure;
    },
  });
  return {
    monitor,
    sent,
    probes,
    fail: (e: unknown) => (failure = e),
    heal: () => (failure = null),
    advance: (ms: number) => (clock += ms),
  };
}

describe('Moniteur de l’IA (§ 53)', () => {
  it('classe les erreurs et n’alerte vite que pour la configuration', () => {
    expect(classifyAiError(apiError(401, 'authentication_error'))).toEqual({
      problem: 'key',
      confirmAfter: 1,
    });
    expect(classifyAiError(apiError(402, 'billing_error'))).toEqual({
      problem: 'billing',
      confirmAfter: 1,
    });
    expect(classifyAiError(apiError(400, 'invalid_request_error'))).toEqual({
      problem: 'rejected',
      confirmAfter: 1,
    });
    expect(classifyAiError(apiError(404, 'not_found_error')).problem).toBe('model');
    expect(classifyAiError(apiError(429, 'rate_limit_error'))).toEqual({
      problem: 'limit',
      confirmAfter: 2,
    });
    expect(classifyAiError(apiError(529, 'overloaded_error'))).toEqual({
      problem: 'unreachable',
      confirmAfter: 3,
    });
    expect(classifyAiError(new Error('réseau')).problem).toBe('unreachable');
  });

  it('alerte une fois à la panne, rappelle chaque jour et annonce le rétablissement', async () => {
    const h = harness();
    await h.monitor.check();
    expect(h.monitor.status().ok).toBe(true);
    expect(h.sent).toEqual([]);

    h.fail(apiError(402, 'billing_error'));
    await h.monitor.check();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatch(/🔴 \*SecretTracks \(test\)\* — IA indisponible : crédit épuisé/);
    expect(h.monitor.status()).toMatchObject({
      ok: false,
      problem: 'billing',
      since: '2026-12-14T10:00:00.000Z',
    });

    // Sondes suivantes de la même panne : silence, puis un rappel au bout de 24 h.
    h.advance(3_600_000);
    await h.monitor.check();
    expect(h.sent).toHaveLength(1);
    h.advance(23 * 3_600_000);
    await h.monitor.check();
    expect(h.sent[1]).toMatch(/toujours indisponible depuis 24 h 00/);

    h.heal();
    h.advance(30 * 60_000);
    await h.monitor.check();
    expect(h.sent[2]).toMatch(/🟢 .* IA rétablie après 24 h 30 de panne/);
    expect(h.monitor.status()).toMatchObject({ ok: true, problem: null, since: null });
  });

  it('attend que les pannes passagères durent', async () => {
    const h = harness();
    h.fail(apiError(529, 'overloaded_error'));
    await h.monitor.check();
    await h.monitor.check();
    expect(h.sent).toEqual([]);
    expect(h.monitor.status().ok).toBe(true);
    await h.monitor.check();
    expect(h.sent[0]).toMatch(/injoignable/);
    // Un rétablissement isolé ne compte pas une panne précédente qui ne s'est pas confirmée.
    h.heal();
    await h.monitor.check();
    h.fail(apiError(529, 'overloaded_error'));
    await h.monitor.check();
    expect(h.sent).toHaveLength(2);
  });

  it('saute l’appel payant quand un vrai appel vient de réussir', async () => {
    const h = harness();
    h.monitor.observe(200);
    await h.monitor.check();
    h.advance(3_600_000);
    await h.monitor.check();
    expect(h.probes).toEqual([false, true]);
  });

  it('client Anthropic : chaque réponse est signalée au moniteur', async () => {
    const server = createServer((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const seen: number[] = [];
    setAnthropicObserver((s) => seen.push(s));
    const previous = process.env['ANTHROPIC_BASE_URL'];
    process.env['ANTHROPIC_BASE_URL'] =
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const err = await anthropicClient('sk-ant-test')
        .models.retrieve('claude-opus-5', {}, { maxRetries: 0 })
        .catch((e) => e);
      expect(err).toBeInstanceOf(Anthropic.AuthenticationError);
      expect(seen).toEqual([401]);
    } finally {
      if (previous === undefined) delete process.env['ANTHROPIC_BASE_URL'];
      else process.env['ANTHROPIC_BASE_URL'] = previous;
      setAnthropicObserver(null);
      server.close();
    }
  });
});

describe('Route /api/health/ai', () => {
  const pool = createPool(TEST_DB);
  let monitor: AiMonitor;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let failure: unknown = null;

  beforeAll(async () => {
    monitor = new AiMonitor({
      name: 't',
      notifier: null,
      log: () => {},
      probe: async () => {
        if (failure) throw failure;
      },
    });
    app = await buildApp(pool, { generator: new DemoGenerator(), aiMonitor: monitor });
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('répond 200 quand l’IA va bien, 503 avec la raison sinon', async () => {
    await monitor.check();
    let res = await app.inject({ method: 'GET', url: '/api/health/ai' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, ok: true });

    failure = apiError(401, 'authentication_error');
    await monitor.check();
    res = await app.inject({ method: 'GET', url: '/api/health/ai' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      ok: false,
      problem: 'key',
      label: expect.stringMatching(/clé d’API refusée/),
    });
    // La sonde de vie du pod ne dépend pas de l'IA.
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });
});
