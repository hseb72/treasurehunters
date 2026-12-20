import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import pg from 'pg';
import { z, ZodError } from 'zod';
import { resolveSession } from './auth.js';
import { config } from './config.js';
import { describeError, forbidden, HttpError, unauthorized } from './errors.js';
import { checkHuntFile } from './seed/validate.js';
import { HuntGenerator, OsmClaudeGenerator } from './generation/generator.js';
import { anthropicClient, setAnthropicObserver } from './ai/client.js';
import { AiMonitor, SlackNotifier } from './ai/monitor.js';
import { AppReports, FfPiloteIntake, IntakeSender } from './app-reports.js';
import { APP_REPORT_KIND_IDS, APP_REPORT_LIMITS } from '../../shared/app-reports.js';
import { ClaudePhotoJudge, PhotoJudge } from './photos/judge.js';
import { ClaudeRiddleWriter, RiddleWriter } from './assist/writer.js';
import { ClaudeTranslator, Translator } from './translate/translator.js';
import { PhotoStore, S3PhotoStore, StoredPhoto } from './photos/store.js';
import { Payments } from './payments/payments.js';
import { PaymentProvider, StripeProvider } from './payments/stripe.js';
import { skinIdShape } from '../../shared/skins.js';
import { PRODUCT_IDS, TOOL_IDS } from '../../shared/store.js';
import { PUZZLE_TYPE_IDS } from '../../shared/puzzles.js';
import { LIST_ICONS } from '../../shared/lists.js';
import { TEAM_ROLE_IDS } from '../../shared/roles.js';
import { AUDIENCE_IDS, PRACTICAL_IDS, SETTING_IDS } from '../../shared/practical.js';
import { Service, Viewer } from './service.js';
import { NearbyFinder, OsmNearby } from './nearby.js';
import { ClaudeGuide, Guide } from './guide/guide.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './mcp/server.js';
import { mcpStats, recordVisit } from './mcp/usage.js';
import { ClaudeImageModerator, ImageModerator } from './photos/moderator.js';
import { THEME_KEYS } from './generation/osm.js';
import { NEARBY_MAX_RADIUS } from '../../shared/nearby.js';

declare module 'fastify' {
  interface FastifyRequest {
    viewer: Viewer;
    token: string | null;
  }
}

/* ---------------------------------------------------------------- Schémas d'entrée */

const id = z.coerce.number().int().positive();
const idParams = z.object({ id });
const minutes = z.number().int().min(0).max(600);
const text = (max: number) => z.string().trim().max(max);
const nullableText = (max: number) => text(max).nullable().transform((v) => v || null);

const huntFields = {
  name: text(50).min(1),
  description: text(5000),
  location: text(255),
  begin: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  autoStart: z.boolean(),
  autoClose: z.boolean(),
  award: nullableText(2000),
  startText: nullableText(5000),
  startMode: z.enum(['mass', 'staggered']),
  interval: z.number().int().min(1).max(600).nullable(),
  hintPenalties: z.array(minutes).length(3),
  skipPenalty: minutes,
  teamGame: z.boolean(),
  teamMin: z.number().int().min(1).max(50),
  teamMax: z.number().int().min(1).max(50),
  isPublic: z.boolean(),
  contribution: z.number().min(0).max(100_000),
  validation: z.enum(['qr', 'geo']),
  geoRadius: z.number().int().min(10).max(500),
  travel: z.enum(['walk', 'active', 'motor']),
  skin: z.string().max(40).refine(skinIdShape, 'Skin inconnu.'),
  tools: z
    .array(z.enum(TOOL_IDS))
    .max(TOOL_IDS.length)
    .transform((t) => [...new Set(t)]),
  difficulty: z.enum(['easy', 'medium', 'hard']).nullable(),
  durationMinutes: z.number().int().min(10).max(1440).nullable(),
};
const huntCreate = z.object(huntFields).partial().required({ name: true, begin: true, end: true });
const huntUpdate = z.object(huntFields).partial();

const stepFields = z
  .object({
    title: text(255).min(1),
    arrival: nullableText(5000),
    instructions: nullableText(5000),
    hints: z.array(text(2000)).max(3),
    address: nullableText(255),
    latitude: z.number().min(-90).max(90).nullable(),
    longitude: z.number().min(-180).max(180).nullable(),
    puzzle: z
      .object({
        type: z.enum(PUZZLE_TYPE_IDS),
        prompt: text(1000),
        answer: text(200),
        hint: nullableText(500).optional(),
        shift: z.number().int().min(1).max(25).optional(),
      })
      .nullable(),
    photoShow: z.enum(['arrival', 'clue']).nullable(),
  })
  .partial();

const generationRequest = z.object({
  location: z
    .object({
      query: text(200).optional(),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
    })
    .refine((l) => !!l.query || (l.lat !== undefined && l.lng !== undefined), 'Indiquez un lieu.'),
  durationMinutes: z.number().int().min(20).max(360),
  // Absent des anciens clients : une balade à pied, sans thème.
  travel: z.enum(['walk', 'active', 'motor']).default('walk'),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  theme: text(120)
    .nullish()
    .transform((t) => t || null),
  steps: z.number().int().min(3).max(12).nullable(),
  mode: z.enum(['play', 'organize']),
  skin: z.string().max(40).refine(skinIdShape, 'Skin inconnu.').optional(),
  puzzles: z
    .array(z.enum(PUZZLE_TYPE_IDS))
    .max(PUZZLE_TYPE_IDS.length)
    .transform((t) => [...new Set(t)])
    .optional(),
});

const credentials = z.object({ email: z.email(), password: z.string().min(1).max(200) });
const registration = z.object({
  nickname: text(50).min(1),
  email: z.email(),
  password: z.string().min(8).max(200),
});

/* ---------------------------------------------------------------- Application */

export interface AppOptions {
  logger?: boolean;
  /** Générateur de chasses ; par défaut OpenStreetMap + Claude si ANTHROPIC_API_KEY est définie. */
  generator?: HuntGenerator | null;
  /** Stockage des photos (§ 12) ; par défaut le S3 de PHOTO_S3_*, sinon preuve par photo désactivée. */
  photoStore?: PhotoStore | null;
  /** Arbitre des photos ; par défaut Claude si ANTHROPIC_API_KEY est définie. */
  photoJudge?: PhotoJudge | null;
  /** Paiement (§ 20) ; par défaut Stripe si STRIPE_SECRET_KEY et STRIPE_WEBHOOK_SECRET sont définis. */
  payments?: PaymentProvider | null;
  /** Assistant de rédaction (§ 25) ; par défaut Claude si ANTHROPIC_API_KEY est définie. */
  writer?: RiddleWriter | null;
  /** Traduction des chasses (§ 33) ; par défaut Claude si ANTHROPIC_API_KEY est définie. */
  translator?: Translator | null;
  /** Adresses utiles près du joueur (§ 45) ; par défaut OpenStreetMap. */
  nearby?: NearbyFinder;
  /** Guide (§ 46) ; par défaut Claude si ANTHROPIC_API_KEY est définie. */
  guide?: Guide | null;
  /** Contrôle des photos d'étape (§ 47) ; par défaut Claude si ANTHROPIC_API_KEY est définie. */
  moderator?: ImageModerator | null;
  /** Surveillance de l'IA (§ 53) ; par défaut active si ANTHROPIC_API_KEY est définie. */
  aiMonitor?: AiMonitor | null;
  /** Envoi des signalements de l'application à ff-pilote (§ 54) ; par défaut actif si FF_PILOTE_URL et FF_PILOTE_INTAKE_TOKEN sont définies. */
  intake?: IntakeSender | null;
}

export async function buildApp(pool: pg.Pool, opts: AppOptions = {}): Promise<FastifyInstance & { service: Service; appReports: AppReports }> {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: config.trustProxy });
  const key = config.anthropicApiKey;
  // Une clé qui n'est pas de l'ASCII imprimable (un modèle de commande copié tel quel : « sk-ant-… »)
  // ne peut pas partir dans un en-tête HTTP : chaque génération échouerait. On le dit une fois.
  const keyUsable = !!key && /^[\x21-\x7e]+$/.test(key);
  if (key && !keyUsable) app.log.error('ANTHROPIC_API_KEY invalide (caractères non ASCII ou espaces) : génération de Secret Tracks désactivée.');
  const generator = opts.generator !== undefined ? opts.generator : keyUsable ? new OsmClaudeGenerator(key!) : null;
  // Une clé refusée ou un modèle inconnu se voit dès le démarrage, pas à la première chasse.
  if (generator instanceof OsmClaudeGenerator) {
    generator.check().then(
      () => app.log.info(`Générateur de Secret Tracks prêt (modèle ${config.generatorModel}).`),
      (e) => app.log.error(e, `Générateur de Secret Tracks : ${e instanceof HttpError ? e.message : 'vérification impossible'} — ${describeError(e instanceof HttpError && e.cause ? e.cause : e)}`),
    );
  }
  const aiMonitor = opts.aiMonitor !== undefined ? opts.aiMonitor : keyUsable ? defaultAiMonitor(key!, app) : null;
  if (aiMonitor) {
    setAnthropicObserver((status) => aiMonitor.observe(status));
    aiMonitor.start();
    app.addHook('onClose', async () => {
      aiMonitor.stop();
      setAnthropicObserver(null);
    });
  }
  const s3 = config.photoStore;
  const photoStore =
    opts.photoStore !== undefined
      ? opts.photoStore
      : s3.endpoint && s3.bucket && s3.accessKey && s3.secretKey
        ? new S3PhotoStore({ endpoint: s3.endpoint, bucket: s3.bucket, accessKey: s3.accessKey, secretKey: s3.secretKey, region: s3.region })
        : null;
  const photoJudge = opts.photoJudge !== undefined ? opts.photoJudge : keyUsable ? new ClaudePhotoJudge(key!) : null;
  const service = new Service(
    pool,
    generator,
    (err, msg) => app.log.error(err, msg),
    photoStore ? { store: photoStore, judge: photoJudge } : null,
  );

  // Signalements de l'application (§ 54) : transmis à ff-pilote quand il est configuré, avec reprise.
  const ff = config.ffPilote;
  const intake = opts.intake !== undefined ? opts.intake : ff.url && ff.token ? new FfPiloteIntake(ff.url, ff.token) : null;
  if (ff.token && !ff.url) app.log.error('FF_PILOTE_URL manquante : les signalements de l’application restent dans SecretTracks.');
  const appReports = new AppReports(pool, intake, { instance: new URL(config.appUrl).host, log: (level, message) => app.log[level](message) });
  if (intake && opts.intake === undefined) {
    const flush = () => appReports.flush().catch((e) => app.log.error(e, 'Échec de l’envoi des signalements à ff-pilote'));
    const timer = setInterval(flush, 60_000);
    timer.unref();
    app.addHook('onReady', async () => void flush());
    app.addHook('onClose', async () => clearInterval(timer));
  }

  const stripe = config.stripe;
  const provider = opts.payments !== undefined ? opts.payments : stripe.secretKey && stripe.webhookSecret ? new StripeProvider(stripe.secretKey, stripe.webhookSecret) : null;
  if (stripe.secretKey && !stripe.webhookSecret) app.log.error('STRIPE_WEBHOOK_SECRET manquant : paiement désactivé (les achats ne seraient jamais confirmés).');
  const payments = new Payments(pool, provider, (viewer) => service.store(viewer), (err, msg) => app.log.error(err, msg));
  service.payments = payments;
  service.writer = opts.writer !== undefined ? opts.writer : keyUsable ? new ClaudeRiddleWriter(key!) : null;
  service.translator = opts.translator !== undefined ? opts.translator : keyUsable ? new ClaudeTranslator(key!) : null;
  service.guide = opts.guide !== undefined ? opts.guide : keyUsable ? new ClaudeGuide(key!) : null;
  service.moderator = opts.moderator !== undefined ? opts.moderator : keyUsable ? new ClaudeImageModerator(key!) : null;

  await app.register(cors, { origin: config.corsOrigin });
  await app.register(rateLimit, { global: false });

  // Identification par « Authorization: Bearer <jeton> » ; un jeton invalide vaut « non connecté ».
  app.decorateRequest('viewer', null);
  app.decorateRequest('token', null);
  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      req.token = header.slice(7);
      req.viewer = await resolveSession(pool, req.token);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      // Panne d'un service (stockage, IA…) : la cause technique va au journal, le message au client.
      if (err.status >= 500) req.log.error({ err, cause: describeError(err.cause ?? err) }, err.message);
      return reply.status(err.status).send({ message: err.message });
    }
    if (err instanceof ZodError) {
      const issue = err.issues[0];
      return reply.status(400).send({ message: `Donnée invalide : ${issue?.path.join('.') || 'requête'}.` });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) return reply.status(429).send({ message: 'Trop de tentatives, réessayez dans un instant.' });
    if (status && status < 500) return reply.status(status).send({ message: (err as Error).message });
    req.log.error(err);
    return reply.status(500).send({ message: 'Erreur interne du serveur.' });
  });

  const ua = (req: FastifyRequest) => req.headers['user-agent'];
  const strict = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.get('/api/health', async () => ({ ok: true }));
  // Pour un moniteur externe : 503 tant que l'IA est en panne (la sonde de vie du pod reste /api/health).
  app.get('/api/health/ai', async (_req, reply) => {
    if (!aiMonitor) return { enabled: false, ok: true };
    const status = aiMonitor.status();
    return reply.status(status.ok ? 200 : 503).send({ enabled: true, ...status });
  });
  app.get('/api/features', async () => ({ ...service.features(), appReportsForwarded: appReports.forwarded }));

  /* ----- Boutique (§ 16) */
  app.get('/api/store', async (req) => service.store(req.viewer));
  app.post('/api/store/:product/acquire', async (req) => {
    const { product } = z.object({ product: z.union([z.enum(PRODUCT_IDS), z.string().regex(/^(skin|pack):u\d{1,9}$/)]) }).parse(req.params);
    return service.acquire(req.viewer, product);
  });
  /* ----- Paiement (§ 20) */
  const returnPath = z.object({ returnPath: z.string().max(300).regex(/^\/(?!\/)[^\s]*$/).default('/store') });
  app.post('/api/store/:product/checkout', async (req) => {
    const { product } = z.object({ product: z.string().regex(/^((skin|tool|pack|gen):[a-z0-9]{1,40}|hunt:c\d{1,9})$/) }).parse(req.params);
    return payments.checkout(req.viewer, product, returnPath.parse(req.body ?? {}).returnPath);
  });
  app.get('/api/generation/access', async (req) => service.generationAccess(req.viewer));
  app.get('/api/payments/account', async (req) => payments.account(req.viewer));
  app.post('/api/payments/account', async (req) => payments.onboard(req.viewer, returnPath.parse(req.body ?? {}).returnPath));
  // Webhook Stripe : la signature porte sur le corps brut, lu tel quel dans ce seul contexte.
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    scope.post('/api/payments/webhook', async (req) => payments.webhook(req.body as string, req.headers['stripe-signature'] as string | undefined));
  });

  /* ----- Créations de la communauté (§ 19) */
  const creationFields = {
    name: text(40).min(1),
    description: text(300),
    price: z.number().int().min(0).max(2000),
    content: z.unknown(),
  };
  const creations = service.creations;
  app.get('/api/creations/mine', async (req) => creations.mine(req.viewer));
  app.post('/api/creations', async (req, reply) =>
    reply.status(201).send(await creations.create(req.viewer, z.object({ kind: z.enum(['skin', 'pack']), ...creationFields }).parse(req.body))),
  );
  app.patch('/api/creations/:id', async (req) => creations.update(req.viewer, idParams.parse(req.params).id, z.object(creationFields).partial().parse(req.body)));
  app.delete('/api/creations/:id', async (req, reply) => {
    await creations.remove(req.viewer, idParams.parse(req.params).id);
    reply.status(204).send();
  });
  app.post('/api/creations/:id/submit', async (req) => creations.submit(req.viewer, idParams.parse(req.params).id));
  app.post('/api/creations/:id/withdraw', async (req) => creations.withdraw(req.viewer, idParams.parse(req.params).id));
  app.get('/api/creations/review', async (req) => creations.reviewQueue(req.viewer));
  app.post('/api/creations/:id/review', async (req) =>
    creations.review(req.viewer, idParams.parse(req.params).id, z.object({ approve: z.boolean(), note: nullableText(500).default(null) }).parse(req.body)),
  );
  app.get('/api/creations/:id/puzzles', async (req) => creations.packPuzzles(req.viewer, idParams.parse(req.params).id));
  app.get('/api/creators/:id', async (req) => creations.creator(idParams.parse(req.params).id));
  app.get('/api/skins/:id', async (req) => creations.skin(Number(z.object({ id: z.string().regex(/^u\d{1,9}$/) }).parse(req.params).id.slice(1))));

  app.post('/api/hunts/:id/puzzle', async (req) => {
    const { answer } = z.object({ answer: text(200) }).parse(req.body);
    return service.solvePuzzle(req.viewer, idParams.parse(req.params).id, answer);
  });
  app.post('/api/hunts/:id/puzzle/hint', async (req) => service.puzzleHint(req.viewer, idParams.parse(req.params).id));
  /* ----- Autour de moi (§ 45) : la position n'est ni journalisée (corps de requête) ni enregistrée. */
  const nearby = opts.nearby ?? new OsmNearby();
  const nearbyLimit = { max: 20, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => req.headers.authorization ?? req.ip };
  app.post('/api/nearby', { config: { rateLimit: nearbyLimit } }, async (req) => {
    if (req.viewer === null) throw new HttpError(401, 'Connectez-vous pour continuer.');
    const b = z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        radius: z.number().int().min(100).max(NEARBY_MAX_RADIUS).default(500),
        /** Chasse en cours : ses centres d'intérêt (§ 46) passent en tête. */
        huntId: z.number().int().positive().optional(),
      })
      .parse(req.body);
    const interests = b.huntId ? await service.interestsOf(req.viewer, b.huntId) : [];
    return nearby.find({ lat: b.lat, lng: b.lng }, b.radius, interests);
  });

  /* ----- Serveur MCP du catalogue (§ 50) : lecture seule, public, sans état. */
  app.post('/api/mcp', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.hijack();
    const server = createMcpServer(service, pool);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // Fiche ouverte depuis un lien donné par un assistant (« ?via=mcp ») : une visite comptée.
  app.post('/api/mcp/visits', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { catalogId } = z.object({ catalogId: id }).parse(req.body);
    await recordVisit(pool, catalogId);
    return reply.status(204).send();
  });
  // Usage du serveur MCP, pour les relecteurs : faut-il aller plus loin ?
  app.get('/api/mcp/stats', async (req) => {
    if (req.viewer === null) throw unauthorized();
    const r = await pool.query('SELECT 1 FROM th_hunters WHERE htr_id = $1 AND htr_reviewer', [req.viewer]);
    if (!r.rowCount) throw forbidden('Réservé aux relecteurs.');
    return mcpStats(pool);
  });
  // Sans état : ni flux d'événements (GET), ni session à fermer (DELETE).
  const mcpMethodNotAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.status(405).header('allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  app.get('/api/mcp', mcpMethodNotAllowed);
  app.delete('/api/mcp', mcpMethodNotAllowed);

  /* ----- Guide (§ 46) : la demande transcrite n'est pas enregistrée. */
  const interest = z.object({
    label: z.string().trim().min(1).max(25),
    filters: z.array(z.object({ key: z.enum(THEME_KEYS), values: z.array(z.string().max(40)).max(10).nullable() })).max(6),
  });
  app.post('/api/guide', { config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => req.headers.authorization ?? req.ip } } }, async (req) => {
    const b = z
      .object({
        text: z.string().trim().min(3).max(600),
        position: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).nullable().default(null),
      })
      .parse(req.body);
    return service.understand(req.viewer, b, req.ip);
  });
  app.get('/api/guide/usage', async (req) => service.guideUsage(req.viewer, req.ip));
  app.put('/api/hunts/:id/interests', async (req) => {
    const { interests } = z.object({ interests: z.array(interest).max(3) }).parse(req.body);
    return service.setInterests(req.viewer, idParams.parse(req.params).id, interests);
  });
  app.post('/api/hunts/:id/compass', async (req) => {
    const pos = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).parse(req.body);
    return service.compass(req.viewer, idParams.parse(req.params).id, pos);
  });

  /* ----- Comptes */
  app.post('/api/auth/register', strict, async (req) => {
    const b = registration.parse(req.body);
    return service.register(b.nickname, b.email, b.password, ua(req));
  });
  app.post('/api/auth/login', strict, async (req) => {
    const b = credentials.parse(req.body);
    return service.login(b.email, b.password, ua(req));
  });
  app.post('/api/auth/logout', async (req, reply) => {
    if (req.token) await service.logout(req.token);
    return reply.status(204).send();
  });
  app.get('/api/me', async (req) => service.me(req.viewer));
  app.get('/api/me/journal', async (req) => service.journal(req.viewer));
  app.get('/api/me/in-progress', async (req) => service.inProgress(req.viewer));
  app.patch('/api/me', async (req) => {
    const b = z.object({ nickname: text(50).min(1), email: z.email(), rateable: z.boolean() }).partial().parse(req.body);
    return service.updateMe(req.viewer, b);
  });

  /* ----- Chasses */
  app.get('/api/hunts', async (req) => {
    const { scope } = z.object({ scope: z.enum(['public', 'playing', 'organized']).default('public') }).parse(req.query);
    return service.listHunts(req.viewer, scope);
  });
  app.get('/api/hunts/by-code/:code', async (req) => {
    const { code } = z.object({ code: text(20).min(1) }).parse(req.params);
    return service.findByCode(req.viewer, code);
  });
  app.get('/api/hunts/:id', async (req) => service.getHunt(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts', async (req, reply) => reply.status(201).send(await service.createHunt(req.viewer, huntCreate.parse(req.body))));
  app.patch('/api/hunts/:id', async (req) => service.updateHunt(req.viewer, idParams.parse(req.params).id, huntUpdate.parse(req.body)));
  app.post('/api/hunts/:id/:action', async (req) => {
    const p = z.object({ id, action: z.enum(['publish', 'unpublish', 'start', 'close', 'cancel']) }).parse(req.params);
    return service.huntAction(req.viewer, p.id, p.action);
  });

  /* ----- Génération (§ 11) */
  // Compté par session (et non par adresse IP) : des joueurs derrière une même box ne se gênent pas.
  const perSession = { max: 5, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => req.headers.authorization ?? req.ip };
  app.post('/api/hunts/generate', { config: { rateLimit: perSession } }, async (req, reply) =>
    reply.status(202).send(await service.generate(req.viewer, generationRequest.parse(req.body))),
  );
  app.get('/api/generations/:id', async (req) => {
    const { id: genId } = z.object({ id: z.uuid() }).parse(req.params);
    return service.getGeneration(req.viewer, genId);
  });

  /* ----- Étapes */
  app.get('/api/hunts/:id/steps', async (req) => service.getSteps(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/steps', async (req, reply) =>
    reply.status(201).send(await service.createStep(req.viewer, idParams.parse(req.params).id, stepFields.parse(req.body ?? {}))),
  );
  app.put('/api/hunts/:id/steps/order', async (req) => {
    const { stepIds } = z.object({ stepIds: z.array(id) }).parse(req.body);
    return service.reorderSteps(req.viewer, idParams.parse(req.params).id, stepIds);
  });
  app.patch('/api/steps/:id', async (req) => service.updateStep(req.viewer, idParams.parse(req.params).id, stepFields.parse(req.body)));
  app.delete('/api/steps/:id', async (req, reply) => {
    await service.deleteStep(req.viewer, idParams.parse(req.params).id);
    return reply.status(204).send();
  });
  /* ----- Export / import JSON (§ 52) */
  app.get('/api/hunts/:id/export', async (req) => service.exportHunt(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/import', { bodyLimit: 1_000_000, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const dryRun = ['1', 'true'].includes(String((req.query as Record<string, unknown>)['dryRun'] ?? ''));
    const { file, errors, warnings } = checkHuntFile(req.body);
    if (!file) throw new HttpError(400, `Fichier illisible : ${errors.join(' ; ')}`);
    return service.importHunt(req.viewer, idParams.parse(req.params).id, file, warnings, { dryRun });
  });
  app.post('/api/steps/:id/regenerate', async (req) => service.regenerateToken(req.viewer, idParams.parse(req.params).id));

  /* ----- Assistant de rédaction (§ 25) */
  app.get('/api/assist/usage', async (req) => service.assistUsage(req.viewer));
  app.post('/api/steps/:id/assist', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const body = z
      .object({
        action: z.enum(['rephrase', 'easier', 'harder', 'hints', 'review', 'diagnose']),
        instructions: z.string().max(5000),
        hints: z.array(z.string().max(1000)).max(3).default([]),
      })
      .parse(req.body);
    return service.assist(req.viewer, idParams.parse(req.params).id, body);
  });

  /* ----- Équipes */
  app.get('/api/hunts/:id/teams', async (req) => service.getTeams(req.viewer, idParams.parse(req.params).id));
  /* ----- Mode test (§ 42) */
  const position = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(10_000) });
  app.post('/api/steps/:id/test', async (req) => service.testStep(req.viewer, idParams.parse(req.params).id, position.parse(req.body)));
  app.get('/api/hunts/:id/gps', async (req) => service.gpsReliability(req.viewer, idParams.parse(req.params).id));
  app.put('/api/teams/:id/role', async (req) => {
    const body = z.object({ role: z.enum(TEAM_ROLE_IDS).nullable(), hunterId: id.optional() }).parse(req.body);
    return service.setRole(req.viewer, idParams.parse(req.params).id, body.role, body.hunterId);
  });
  app.post('/api/hunts/:id/teams', async (req, reply) => {
    const { name } = z.object({ name: text(255).min(1) }).parse(req.body);
    return reply.status(201).send(await service.createTeam(req.viewer, idParams.parse(req.params).id, name));
  });
  app.put('/api/hunts/:id/teams/order', async (req) => {
    const { teamIds } = z.object({ teamIds: z.array(id) }).parse(req.body);
    return service.setStartOrder(req.viewer, idParams.parse(req.params).id, teamIds);
  });
  // Réponse vide (204) quand le joueur n'a pas d'équipe.
  app.get('/api/hunts/:id/my-team', async (req, reply) => {
    const team = await service.myTeam(req.viewer, idParams.parse(req.params).id);
    return team ?? reply.status(204).send();
  });
  app.delete('/api/hunts/:id/my-team', async (req, reply) => {
    await service.leaveHunt(req.viewer, idParams.parse(req.params).id);
    return reply.status(204).send();
  });
  app.post('/api/hunts/:id/solo', async (req, reply) => reply.status(201).send(await service.joinSolo(req.viewer, idParams.parse(req.params).id)));
  app.post('/api/teams/join', strict, async (req) => {
    const { code } = z.object({ code: text(20).min(1) }).parse(req.body);
    return service.joinTeam(req.viewer, code);
  });
  app.post('/api/teams/:id/delay', async (req) => {
    const { minutes: m } = z.object({ minutes: z.number().int().min(1).max(120) }).parse(req.body);
    return service.delayTeam(req.viewer, idParams.parse(req.params).id, m);
  });
  app.post('/api/teams/:id/validations', async (req) => {
    const { stepId } = z.object({ stepId: id }).parse(req.body);
    return service.validateManually(req.viewer, idParams.parse(req.params).id, stepId);
  });

  /* ----- Jeu */
  app.get('/api/hunts/:id/play', async (req) => service.getPlay(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/hints', async (req) => service.revealHint(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/skip', async (req) => service.skipStep(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/abandon', async (req) => service.abandonHunt(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/self-start', async (req) => service.selfStart(req.viewer, idParams.parse(req.params).id));
  app.put('/api/hunts/:id/self-paced', async (req) => {
    const { selfPaced } = z.object({ selfPaced: z.boolean() }).parse(req.body);
    return service.setSelfPaced(req.viewer, idParams.parse(req.params).id, selfPaced);
  });
  app.post('/api/hunts/:id/checkin', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const pos = z
      .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100_000) })
      .parse(req.body);
    return service.checkin(req.viewer, idParams.parse(req.params).id, pos, req.ip);
  });

  /* ----- Catalogue (§ 13) et notations (§ 14) */
  app.get('/api/catalog', async (req) => {
    // Listes à virgules : travel=walk,active.
    const list = <T extends string>(values: [T, ...T[]]) =>
      z
        .string()
        .max(40)
        .transform((s) => s.split(',').filter(Boolean))
        .pipe(z.array(z.enum(values)));
    const duration = z.coerce.number().int().min(0).max(1440);
    const q = z
      .object({
        q: text(100),
        sort: z.enum(['rating', 'recent', 'plays', 'distance']),
        mine: z.enum(['1', 'true']),
        hunt: id,
        travel: list(['walk', 'active', 'motor']),
        difficulty: list(['easy', 'medium', 'hard']),
        minDuration: duration,
        maxDuration: duration,
        autonomous: z.enum(['1', 'true']),
        lat: z.coerce.number().min(-90).max(90),
        lng: z.coerce.number().min(-180).max(180),
        radius: z.coerce.number().positive().max(500),
        practical: list(PRACTICAL_IDS),
        audience: list(AUDIENCE_IDS),
        setting: list(SETTING_IDS),
        price: z.enum(['free', 'paid']),
        maxKm: z.coerce.number().positive().max(500),
        session: z.enum(['today', 'week']),
      })
      .partial()
      .parse(req.query);
    const { lat, lng, ...rest } = q;
    const near = lat !== undefined && lng !== undefined ? { lat, lng } : undefined;
    // mine / hunt : les publications du joueur (d'une de ses chasses), retirées comprises.
    return service.listCatalog(req.viewer, { ...rest, near, mine: !!q.mine, autonomous: !!q.autonomous });
  });
  /* ----- Favoris et listes (§ 38) */
  const lists = service.lists;
  const listFields = { name: z.string().trim().min(1).max(60), icon: z.enum(LIST_ICONS as [string, ...string[]]) };
  app.get('/api/me/lists', async (req) => lists.mine(req.viewer));
  app.post('/api/lists', async (req, reply) => reply.status(201).send(await lists.create(req.viewer, z.object(listFields).parse(req.body))));
  app.post('/api/lists/join', async (req) => lists.join(req.viewer, z.object({ code: z.string().trim().min(4).max(12) }).parse(req.body).code));
  app.get('/api/lists/:id', async (req) => lists.get(req.viewer, idParams.parse(req.params).id));
  app.patch('/api/lists/:id', async (req) =>
    lists.update(req.viewer, idParams.parse(req.params).id, z.object({ ...listFields, shared: z.boolean() }).partial().parse(req.body)),
  );
  app.delete('/api/lists/:id', async (req, reply) => {
    await lists.remove(req.viewer, idParams.parse(req.params).id);
    return reply.status(204).send();
  });
  app.delete('/api/lists/:id/membership', async (req, reply) => {
    await lists.leave(req.viewer, idParams.parse(req.params).id);
    return reply.status(204).send();
  });
  const itemParams = z.object({ id, catalogId: id });
  app.put('/api/lists/:id/items/:catalogId', async (req) => {
    const p = itemParams.parse(req.params);
    return lists.add(req.viewer, p.id, p.catalogId);
  });
  app.delete('/api/lists/:id/items/:catalogId', async (req) => {
    const p = itemParams.parse(req.params);
    return lists.drop(req.viewer, p.id, p.catalogId);
  });

  app.get('/api/catalog/surprise', async (req) => {
    const q = z
      .object({
        lat: z.coerce.number().min(-90).max(90),
        lng: z.coerce.number().min(-180).max(180),
        radius: z.coerce.number().positive().max(500),
        minutes: z.coerce.number().int().min(15).max(1440),
        exclude: z
          .string()
          .max(200)
          .transform((s) => s.split(',').filter(Boolean).map(Number))
          .pipe(z.array(z.number().int().positive()).max(30)),
      })
      .partial()
      .parse(req.query);
    const { lat, lng, ...rest } = q;
    return service.surprise(req.viewer, { ...rest, near: lat !== undefined && lng !== undefined ? { lat, lng } : undefined });
  });
  app.get('/api/catalog/:id', async (req) => service.catalogEntry(req.viewer, idParams.parse(req.params).id));
  /* ----- Signalements et statistiques d'étape (§ 22) */
  app.post('/api/hunts/:id/reports', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    const data = z
      .object({ stepOrder: z.number().int().min(1), category: z.enum(['closed', 'works', 'qr', 'riddle', 'danger', 'other']), message: nullableText(500).default(null) })
      .parse(req.body);
    return reply.status(201).send(await service.reportStep(req.viewer, idParams.parse(req.params).id, data));
  });
  app.get('/api/hunts/:id/reports', async (req) => service.huntReports(req.viewer, idParams.parse(req.params).id));
  /* ----- Signalements de l'application (§ 54), à ne pas confondre avec ceux d'une étape (§ 22) */
  app.post(
    '/api/app-reports',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour', keyGenerator: (req: FastifyRequest) => req.headers.authorization ?? req.ip } } },
    async (req, reply) => {
      const text = (max: number) => z.string().max(max).optional();
      const data = z
        .object({
          kind: z.enum(APP_REPORT_KIND_IDS),
          message: z.string().max(APP_REPORT_LIMITS.message),
          context: z
            .object({ page: text(300), browser: text(400), screen: text(30), online: z.boolean().optional(), lang: text(10), installed: z.boolean().optional() })
            .strip()
            .default({}),
        })
        .parse(req.body);
      return reply.status(201).send(await appReports.create(req.viewer, data));
    },
  );
  app.get('/api/app-reports/mine', async (req) => appReports.mine(req.viewer));
  app.get('/api/app-reports', async (req) => appReports.all(req.viewer));
  /* ----- Version anglaise (§ 33) */
  app.post('/api/translate', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const body = z
      .object({ lang: z.literal('en'), hunt: id.optional(), catalog: z.array(id).max(30).optional(), info: z.array(id).max(30).optional() })
      .parse(req.body);
    return service.translate(req.viewer, body);
  });

  /* ----- Hors ligne (§ 32) */
  app.get('/api/hunts/:id/offline', async (req) => service.offlinePack(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/offline/sync', async (req) => {
    const at = z.string().max(40);
    const base = { id: z.string().min(1).max(40), at };
    const events = z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ ...base, kind: z.literal('start') }),
          z.object({ ...base, kind: z.literal('arrive'), stepId: id, lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(10_000) }),
          z.object({ ...base, kind: z.literal('scan'), stepId: id, token: z.string().min(1).max(64) }),
          z.object({ ...base, kind: z.literal('hint'), stepId: id }),
          z.object({ ...base, kind: z.literal('skip'), stepId: id }),
          z.object({ ...base, kind: z.literal('answer'), stepId: id, answer: z.string().max(200) }),
        ]),
      )
      .max(200)
      .parse((req.body as { events?: unknown } | null)?.events);
    return service.offlineSync(req.viewer, idParams.parse(req.params).id, events);
  });
  app.get('/api/hunts/:id/souvenir', async (req) => service.souvenir(req.viewer, idParams.parse(req.params).id));
  app.get('/api/hunts/:id/stats', async (req) => service.huntStats(req.viewer, idParams.parse(req.params).id));
  app.get('/api/catalog/:id/reports', async (req) => service.catalogReports(req.viewer, idParams.parse(req.params).id));
  app.get('/api/catalog/:id/stats', async (req) => service.catalogStats(req.viewer, idParams.parse(req.params).id));
  app.post('/api/reports/:id/resolve', async (req) =>
    service.resolveReport(req.viewer, idParams.parse(req.params).id, z.object({ resolved: z.boolean() }).parse(req.body).resolved),
  );
  app.post('/api/catalog/:id/play', async (req, reply) => {
    const { challenge } = z.object({ challenge: id.optional() }).parse(req.body ?? {});
    return reply.status(201).send(await service.playFromCatalog(req.viewer, idParams.parse(req.params).id, challenge));
  });
  app.put('/api/catalog/:id/challenge/:huntId', async (req) => {
    const p = z.object({ id, huntId: id }).parse(req.params);
    const { message } = z.object({ message: z.string().max(200).nullable() }).parse(req.body);
    return service.setChallenge(req.viewer, p.id, p.huntId, message);
  });
  app.get('/api/catalog/:id/challenge/:huntId', async (req) => {
    const p = z.object({ id, huntId: id }).parse(req.params);
    return service.challenge(req.viewer, p.id, p.huntId);
  });
  app.get('/api/catalog/:id/leaderboard', async (req) => service.autonomyLeaderboard(req.viewer, idParams.parse(req.params).id));
  app.post('/api/catalog/:id/copy', async (req, reply) => reply.status(201).send(await service.copyFromCatalog(req.viewer, idParams.parse(req.params).id)));
  app.delete('/api/catalog/:id', async (req) => service.withdrawFromCatalog(req.viewer, idParams.parse(req.params).id));
  app.post('/api/hunts/:id/catalog', async (req, reply) => {
    const pub = z
      .object({
        summary: text(5000),
        travel: z.enum(['walk', 'active', 'motor']),
        difficulty: z.enum(['easy', 'medium', 'hard']),
        durationMinutes: z.number().int().min(10).max(1440),
        sampleOrder: z.number().int().min(0),
        changes: text(2000).nullable(),
        price: z.number().int().min(0).max(5000).optional(),
        practical: z
          .array(z.enum(PRACTICAL_IDS))
          .max(PRACTICAL_IDS.length)
          .transform((t) => [...new Set(t)])
          .optional(),
        minAge: z.number().int().min(2).max(18).nullable().optional(),
        audience: z
          .array(z.enum(AUDIENCE_IDS))
          .max(AUDIENCE_IDS.length)
          .transform((t) => [...new Set(t)])
          .optional(),
        setting: z.enum(SETTING_IDS).nullable().optional(),
      })
      .parse(req.body);
    return reply.status(201).send(await service.publishToCatalog(req.viewer, idParams.parse(req.params).id, pub));
  });
  const star = z.number().int().min(1).max(5);
  app.get('/api/hunts/:id/rating', async (req) => service.ratingState(req.viewer, idParams.parse(req.params).id));
  app.put('/api/hunts/:id/rating', async (req) => {
    const rating = z
      .object({ stars: star, riddles: star, route: star, mood: star, comment: text(2000).nullable(), organizer: star.nullable() })
      .parse(req.body);
    return service.rateHunt(req.viewer, idParams.parse(req.params).id, rating);
  });
  app.get('/api/organizers/:id', async (req) => service.organizerProfile(req.viewer, idParams.parse(req.params).id));

  /* ----- Preuve par photo (§ 12) : images en « data URL », 6 Mo au plus une fois décodées */
  const photoBody = z.object({ image: z.string().min(16).max(9_000_000) });
  const photoRoute = { bodyLimit: 9 * 1024 * 1024 };
  const sendImage = (reply: FastifyReply, image: StoredPhoto) =>
    reply.type(image.contentType).header('Cache-Control', 'private, max-age=3600').send(image.bytes);
  app.post('/api/hunts/:id/photos', { ...photoRoute, config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (req, reply) =>
    reply.status(201).send(await service.submitPhoto(req.viewer, idParams.parse(req.params).id, photoBody.parse(req.body).image)),
  );
  app.post('/api/photos/:id/insist', async (req) => service.insistPhoto(req.viewer, idParams.parse(req.params).id));
  app.get('/api/hunts/:id/photos', async (req) => service.huntPhotos(req.viewer, idParams.parse(req.params).id));
  app.post('/api/photos/:id/review', async (req) => {
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    return service.reviewPhoto(req.viewer, idParams.parse(req.params).id, approve);
  });
  app.get('/api/steps/:id/illustration', async (req, reply) => sendImage(reply, await service.illustrationImage(req.viewer, idParams.parse(req.params).id)));
  app.get('/api/photos/:id/image', async (req, reply) => sendImage(reply, await service.photoImage(req.viewer, idParams.parse(req.params).id)));
  app.get('/api/steps/:id/reference-photo', async (req, reply) =>
    sendImage(reply, await service.referenceImage(req.viewer, idParams.parse(req.params).id)),
  );
  // Fichier envoyé ({ image }) ou lien vers une photo ({ url }, § 47), contrôlés puis réencodés.
  app.put('/api/steps/:id/reference-photo', { ...photoRoute, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const id = idParams.parse(req.params).id;
    const body = z
      .union([photoBody, z.object({ url: z.string().trim().min(10).max(1000) }), z.object({ commons: z.string().trim().min(6).max(250) })])
      .parse(req.body);
    if ('commons' in body) return service.setReferencePhotoFromCommons(req.viewer, id, body.commons);
    return 'url' in body ? service.setReferencePhotoFromUrl(req.viewer, id, body.url) : service.setReferencePhoto(req.viewer, id, body.image);
  });
  // Couvertures des cartes (§ 49) : la photo du départ.
  app.get('/api/hunts/:id/cover', async (req, reply) => sendImage(reply, await service.huntCover(req.viewer, idParams.parse(req.params).id)));
  app.get('/api/catalog/:id/cover', async (req, reply) => sendImage(reply, await service.catalogCover(idParams.parse(req.params).id)));
  // « Propose-moi une photo » (§ 47) : photos libres de Wikimedia Commons autour de l'étape.
  app.get('/api/steps/:id/photo-proposals', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) =>
    service.photoProposals(req.viewer, idParams.parse(req.params).id),
  );
  app.delete('/api/steps/:id/reference-photo', async (req) => service.setReferencePhoto(req.viewer, idParams.parse(req.params).id, null));

  // POST : un scan peut valider une étape, il ne doit jamais être déclenché par un simple préchargement.
  app.post('/api/scan/:token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { token } = z.object({ token: text(64).min(1) }).parse(req.params);
    return service.scan(req.viewer, token, req.ip);
  });

  /* ----- Résultats et pilotage */
  app.get('/api/hunts/:id/results', async (req) => service.getResults(req.viewer, idParams.parse(req.params).id));
  app.get('/api/hunts/:id/live', async (req) => service.getLive(req.viewer, idParams.parse(req.params).id));

  app.addHook('onClose', () => service.settle());
  return Object.assign(app as FastifyInstance, { service, appReports });
}

/** Sonde : clé et modèles configurés (gratuit), puis un appel minimal au petit modèle (crédit, plafond). */
function defaultAiMonitor(key: string, app: FastifyInstance): AiMonitor {
  const client = anthropicClient(key, { observe: false });
  const webhook = config.slackAlertWebhookUrl;
  const slackUsable = !!webhook && SlackNotifier.URL.test(webhook);
  if (webhook && !slackUsable) app.log.error('SLACK_ALERT_WEBHOOK_URL invalide (https://hooks.slack.com/services/…) : alertes Slack désactivées.');
  return new AiMonitor({
    name: `SecretTracks (${new URL(config.appUrl).host})`,
    notifier: slackUsable ? new SlackNotifier(webhook!) : null,
    log: (level, message) => app.log[level](message),
    probe: async (paid) => {
      for (const model of new Set([config.generatorModel, config.guideModel])) await client.models.retrieve(model);
      if (paid) {
        await client.messages.create({
          model: config.aiProbeModel,
          max_tokens: 16,
          thinking: { type: 'disabled' },
          messages: [{ role: 'user', content: 'Réponds simplement « ok ».' }],
        });
      }
    },
  });
}
