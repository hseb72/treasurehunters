import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IntakeError, IntakePayload, IntakeSender, intakeTitle, retryDelaySeconds } from '../src/app-reports.js';
import { buildApp } from '../src/app.js';
import { client, Ctx, loginAs, setup, teardown } from './helpers.js';

/** ff-pilote simulé : garde ce qu'il reçoit, échoue sur commande, rend le même ticket pour un même externalId. */
class FakeIntake implements IntakeSender {
  received: IntakePayload[] = [];
  failures: IntakeError[] = [];
  private readonly tickets = new Map<string, string>();

  async send(report: IntakePayload): Promise<{ key: string }> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.received.push(report);
    if (!this.tickets.has(report.externalId)) this.tickets.set(report.externalId, `TRH-${100 + this.tickets.size}`);
    return { key: this.tickets.get(report.externalId)! };
  }
}

let ctx: Ctx;
let intake: FakeIntake;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  ctx = await setup();
  intake = new FakeIntake();
  app = await buildApp(ctx.pool, { intake });
});
afterAll(async () => {
  await app.close();
  await teardown(ctx);
});

const report = { kind: 'slow', message: ' La carte met 20 secondes à s’afficher.\nSur le catalogue. ', context: { page: '/catalog', browser: 'Firefox 140', screen: '390x844', online: true, lang: 'fr', extra: 'ignoré' } };

describe('signalements de l’application (§ 54)', () => {
  it('enregistre le signalement d’un joueur, puis le transmet à ff-pilote sans son adresse', async () => {
    const zoe = await loginAs(app, 'zoe@example.com');
    const res = await zoe.post('/api/app-reports', report);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'slow', message: 'La carte met 20 secondes à s’afficher.\nSur le catalogue.', status: 'pending', ticket: null });
    expect(res.body.context).not.toHaveProperty('extra');
    expect(res.body).not.toHaveProperty('nickname');

    await app.appReports.flush();
    const sent = intake.received.find((r) => r.externalId === `app-report-${res.body.id}`)!;
    expect(sent).toMatchObject({
      kind: 'SLOWNESS',
      title: 'Lenteur : La carte met 20 secondes à s’afficher.',
      description: 'La carte met 20 secondes à s’afficher.\nSur le catalogue.',
      context: { instance: 'localhost:4200', nature: 'Lenteur', page: '/catalog', browser: 'Firefox 140', online: true },
    });
    expect(sent.reporter).toMatch(/^joueur-\d+$/);
    expect(JSON.stringify(sent)).not.toContain('@');

    const mine = (await zoe.get('/api/app-reports/mine')).body;
    expect(mine[0]).toMatchObject({ id: res.body.id, status: 'sent', ticket: expect.stringMatching(/^TRH-\d+$/) });
  });

  it('accepte un visiteur anonyme, sans auteur transmis', async () => {
    const res = await client(app).post('/api/app-reports', { kind: 'broken', message: 'Le bouton Scanner ne fait rien.' });
    expect(res.status).toBe(201);
    await app.appReports.flush();
    const sent = intake.received.find((r) => r.externalId === `app-report-${res.body.id}`)!;
    expect(sent).toMatchObject({ kind: 'DEFECT', reporter: null });
    expect((await client(app).get('/api/app-reports/mine')).status).toBe(401);
  });

  it('refuse un signalement vide ou d’une nature inconnue', async () => {
    const zoe = await loginAs(app, 'zoe@example.com');
    expect((await zoe.post('/api/app-reports', { kind: 'broken', message: '   ' })).status).toBe(400);
    expect((await zoe.post('/api/app-reports', { kind: 'closed', message: 'Lieu fermé' })).status).toBe(400);
    expect((await zoe.post('/api/app-reports', { kind: 'other', message: 'x'.repeat(2001) })).status).toBe(400);
  });

  it('garde le signalement quand ff-pilote ne répond pas, et le transmet plus tard sans doublon', async () => {
    intake.failures.push(new IntakeError('ff-pilote injoignable'));
    const zoe = await loginAs(app, 'zoe@example.com');
    const res = await zoe.post('/api/app-reports', { kind: 'display', message: 'Le texte déborde sur iPhone SE.' });
    await app.appReports.flush();
    let row = (await ctx.pool.query('SELECT * FROM th_app_reports WHERE apr_id = $1', [res.body.id])).rows[0];
    expect(row).toMatchObject({ apr_status: 'pending', apr_attempts: 1, apr_last_error: 'ff-pilote injoignable' });
    expect(row.apr_next_attempt.getTime()).toBeGreaterThan(Date.now());

    // L'heure de la reprise est venue.
    await ctx.pool.query('UPDATE th_app_reports SET apr_next_attempt = now() WHERE apr_id = $1', [res.body.id]);
    await app.appReports.flush();
    row = (await ctx.pool.query('SELECT * FROM th_app_reports WHERE apr_id = $1', [res.body.id])).rows[0];
    expect(row).toMatchObject({ apr_status: 'sent', apr_attempts: 2, apr_last_error: null });
    expect(intake.received.filter((r) => r.externalId === `app-report-${res.body.id}`)).toHaveLength(1);
  });

  it('abandonne un signalement refusé par ff-pilote, qui reste lisible des relecteurs', async () => {
    intake.failures.push(new IntakeError('ff-pilote a répondu 400', true));
    const res = await client(app).post('/api/app-reports', { kind: 'other', message: 'Refusé' });
    await app.appReports.flush();
    const row = (await ctx.pool.query('SELECT apr_status FROM th_app_reports WHERE apr_id = $1', [res.body.id])).rows[0];
    expect(row.apr_status).toBe('failed');

    await ctx.pool.query(`UPDATE th_hunters SET htr_reviewer = true WHERE htr_email = 'seb@example.com'`);
    const seb = await loginAs(app, 'seb@example.com');
    const all = (await seb.get('/api/app-reports')).body;
    expect(all.map((r: { id: number }) => r.id)).toContain(res.body.id);
    expect(all.find((r: { kind: string }) => r.kind === 'slow')).toMatchObject({ nickname: 'Zoé' });
    expect((await (await loginAs(app, 'zoe@example.com')).get('/api/app-reports')).status).toBe(403);
  });

  it('limite le nombre de signalements par joueur et par jour', async () => {
    const zoe = await loginAs(app, 'zoe@example.com');
    const me = (await ctx.pool.query(`SELECT htr_id FROM th_hunters WHERE htr_email = 'zoe@example.com'`)).rows[0].htr_id;
    await ctx.pool.query(
      `INSERT INTO th_app_reports (apr_hunter_htr, apr_kind, apr_message, apr_status) SELECT $1, 'other', 'x', 'failed' FROM generate_series(1, 10)`,
      [me],
    );
    expect((await zoe.post('/api/app-reports', { kind: 'other', message: 'Encore un' })).status).toBe(429);
  });

  it('dit au front si les signalements partent vers ff-pilote', async () => {
    expect((await client(app).get('/api/features')).body.appReportsForwarded).toBe(true);
    expect((await client(ctx.app).get('/api/features')).body.appReportsForwarded).toBe(false);
  });

  it('sans ff-pilote, garde les signalements ici', async () => {
    const res = await client(ctx.app).post('/api/app-reports', { kind: 'broken', message: 'Local seulement' });
    expect(res.status).toBe(201);
    expect(await ctx.app.appReports.flush()).toBe(0);
    expect((await ctx.pool.query('SELECT apr_status FROM th_app_reports WHERE apr_id = $1', [res.body.id])).rows[0].apr_status).toBe('pending');
  });
});

describe('règles d’envoi', () => {
  it('espace les reprises et respecte Retry-After', () => {
    expect(retryDelaySeconds(1, null)).toBe(60);
    expect(retryDelaySeconds(3, null)).toBe(240);
    expect(retryDelaySeconds(20, null)).toBe(6 * 3600);
    expect(retryDelaySeconds(1, 15)).toBe(15);
  });

  it('fait un titre court à partir de la première ligne', () => {
    expect(intakeTitle('broken', 'Plantage\nau scan')).toBe('Une fonction ne marche pas : Plantage');
    expect(intakeTitle('other', 'a'.repeat(200))).toHaveLength('Autre problème : '.length + 120);
  });
});
