import type pg from 'pg';
import { APP_REPORT_INTAKE_KIND, APP_REPORT_LIMITS, appReportKind } from '../../shared/app-reports.js';
import type { AppReport, AppReportContext, AppReportKind } from '../../shared/models.js';
import { describeError, forbidden, HttpError, unauthorized } from './errors.js';
import { one, Row, rows } from './db.js';

/**
 * Signalements d'un dysfonctionnement de l'application (§ 54) : enregistrés ici d'abord, puis
 * transmis à ff-pilote (`POST /intake/reports`) par une tâche de fond, avec reprise. Sans jeton
 * ff-pilote, rien ne part : les signalements restent lisibles des relecteurs dans l'application.
 * Les signalements d'étape (§ 22) ne passent jamais par ici.
 */

type Viewer = number | null;

/** Ce qu'attend ff-pilote : nature, titre, texte, contexte à plat, auteur opaque. */
export interface IntakePayload {
  externalId: string;
  kind: 'DEFECT' | 'SLOWNESS' | 'OTHER';
  title: string;
  description: string;
  context: Record<string, string | number | boolean | null>;
  reporter: string | null;
}

/** Échec d'un envoi : `retryAfter` (s) quand ff-pilote le précise, `permanent` si rejouer ne sert à rien. */
export class IntakeError extends Error {
  constructor(
    message: string,
    readonly permanent = false,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

export interface IntakeSender {
  /** Envoie un signalement ; renvoie la clé du ticket (« TRH-12 »). Rejouable : même `externalId`, même ticket. */
  send(report: IntakePayload): Promise<{ key: string }>;
}

/** Porte d'entrée de ff-pilote, avec le jeton d'application de SecretTracks (Secret Kubernetes). */
export class FfPiloteIntake implements IntakeSender {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async send(report: IntakePayload): Promise<{ key: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/intake/reports`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw new IntakeError(`ff-pilote injoignable : ${describeError(e)}`);
    }
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { ticket?: { key?: unknown } } | null;
      const key = body?.ticket?.key;
      if (typeof key !== 'string' || !key) throw new IntakeError('Réponse de ff-pilote sans clé de ticket.');
      return { key };
    }
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    const retryAfter = Number(res.headers.get('retry-after'));
    // 400 et 422 : le signalement lui-même est refusé, le rejouer ne changera rien.
    const permanent = res.status === 400 || res.status === 422;
    throw new IntakeError(`ff-pilote a répondu ${res.status} ${detail}`.trim(), permanent, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }
}

export interface AppReportsOptions {
  /** Nom de l'instance, joint au contexte (« secret-tracks.crealcs.com »). */
  instance: string;
  log: (level: 'info' | 'error', message: string) => void;
  /** Tentatives avant d'abandonner (le signalement reste lisible ici). */
  maxAttempts?: number;
}

/** Délai avant la tentative suivante : 1, 2, 4… minutes, au plus 6 heures. */
export function retryDelaySeconds(attempts: number, retryAfter: number | null): number {
  if (retryAfter !== null) return Math.min(retryAfter, 6 * 3600);
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), 6 * 3600);
}

/** Titre du ticket : la nature, puis le début du message (première ligne, 120 caractères). */
export function intakeTitle(kind: AppReportKind, message: string): string {
  const first = message.trim().split(/\r?\n/)[0]!.trim();
  const short = first.length > 120 ? `${first.slice(0, 119)}…` : first;
  return `${appReportKind(kind).label} : ${short}`;
}

/** Signalement → corps attendu par ff-pilote. L'auteur n'est qu'un identifiant opaque, jamais son adresse. */
export function intakePayload(r: Row, instance: string): IntakePayload {
  const kind = r['apr_kind'] as AppReportKind;
  const ctx = (r['apr_context'] ?? {}) as AppReportContext;
  const context: IntakePayload['context'] = { instance, nature: appReportKind(kind).label };
  for (const [k, v] of Object.entries(ctx)) {
    if (typeof v === 'string') context[k] = v.slice(0, 500);
    else if (typeof v === 'boolean' || typeof v === 'number') context[k] = v;
  }
  return {
    externalId: `app-report-${r['apr_id']}`,
    kind: APP_REPORT_INTAKE_KIND[kind],
    title: intakeTitle(kind, r['apr_message'] as string),
    description: r['apr_message'] as string,
    context,
    reporter: r['apr_hunter_htr'] === null ? null : `joueur-${r['apr_hunter_htr']}`,
  };
}

function toAppReport(r: Row, withAuthor: boolean): AppReport {
  return {
    id: r['apr_id'],
    kind: r['apr_kind'],
    message: r['apr_message'],
    context: r['apr_context'] ?? {},
    status: r['apr_status'],
    ticket: r['apr_ticket'] ?? null,
    at: (r['apr_creation'] as Date).toISOString(),
    ...(withAuthor ? { nickname: r['htr_nickname'] ?? null } : {}),
  };
}

const SELECT = 'SELECT a.*, h.htr_nickname FROM th_app_reports a LEFT JOIN th_hunters h ON h.htr_id = a.apr_hunter_htr';

export class AppReports {
  private running: Promise<number> | null = null;
  private readonly maxAttempts: number;

  constructor(
    private readonly pool: pg.Pool,
    private readonly sender: IntakeSender | null,
    private readonly opts: AppReportsOptions,
  ) {
    this.maxAttempts = opts.maxAttempts ?? 12;
  }

  /** Les signalements partent-ils vers ff-pilote ? */
  get forwarded(): boolean {
    return this.sender !== null;
  }

  /** Enregistre un signalement (joueur connecté ou visiteur), puis tente de le transmettre aussitôt. */
  async create(viewer: Viewer, data: { kind: AppReportKind; message: string; context: AppReportContext }): Promise<AppReport> {
    const message = data.message.trim();
    if (!message) throw new HttpError(400, 'Décrivez le problème en quelques mots.');
    if (viewer !== null) {
      const recent = await one(
        this.pool,
        `SELECT count(*)::int AS n FROM th_app_reports WHERE apr_hunter_htr = $1 AND apr_creation > now() - interval '1 day'`,
        [viewer],
      );
      if (recent!['n'] >= APP_REPORT_LIMITS.dailyPerHunter) throw new HttpError(429, 'Merci ! Vous avez déjà beaucoup signalé aujourd’hui.');
    }
    const r = await one(
      this.pool,
      'INSERT INTO th_app_reports (apr_hunter_htr, apr_kind, apr_message, apr_context) VALUES ($1, $2, $3, $4) RETURNING apr_id',
      [viewer, data.kind, message, JSON.stringify(data.context)],
    );
    if (this.sender) this.flush().catch((e) => this.opts.log('error', `Envoi des signalements à ff-pilote : ${describeError(e)}`));
    return toAppReport((await one(this.pool, `${SELECT} WHERE a.apr_id = $1`, [r!['apr_id']]))!, false);
  }

  /** Mes signalements, du plus récent au plus ancien. */
  async mine(viewer: Viewer): Promise<AppReport[]> {
    if (viewer === null) throw unauthorized();
    return (await rows(this.pool, `${SELECT} WHERE a.apr_hunter_htr = $1 ORDER BY a.apr_id DESC LIMIT 50`, [viewer])).map((r) => toAppReport(r, false));
  }

  /** Tous les signalements (les 200 derniers), pour les relecteurs : seul suivi quand ff-pilote n'est pas branché. */
  async all(viewer: Viewer): Promise<AppReport[]> {
    if (viewer === null) throw unauthorized();
    if (!(await one(this.pool, 'SELECT 1 FROM th_hunters WHERE htr_id = $1 AND htr_reviewer', [viewer]))) throw forbidden('Réservé aux relecteurs.');
    return (await rows(this.pool, `${SELECT} ORDER BY a.apr_id DESC LIMIT 200`)).map((r) => toAppReport(r, true));
  }

  /**
   * Transmet les signalements en attente dont l'heure est venue. Chacun est d'abord réservé
   * (SKIP LOCKED, échéance repoussée) : deux instances de l'API ne l'envoient pas en même temps,
   * et un envoi interrompu sera repris. Renvoie le nombre de signalements transmis.
   */
  flush(): Promise<number> {
    if (!this.sender) return Promise.resolve(0);
    this.running ??= this.drain().finally(() => (this.running = null));
    return this.running;
  }

  private async drain(): Promise<number> {
    const sender = this.sender!;
    let sent = 0;
    for (;;) {
      const batch = await rows(
        this.pool,
        `UPDATE th_app_reports SET apr_next_attempt = now() + interval '5 minutes'
          WHERE apr_id IN (SELECT apr_id FROM th_app_reports WHERE apr_status = 'pending' AND apr_next_attempt <= now()
                           ORDER BY apr_id LIMIT 20 FOR UPDATE SKIP LOCKED)
          RETURNING *`,
      );
      if (!batch.length) return sent;
      for (const r of batch.sort((a, b) => a['apr_id'] - b['apr_id'])) {
        try {
          const { key } = await sender.send(intakePayload(r, this.opts.instance));
          await this.pool.query(
            `UPDATE th_app_reports SET apr_status = 'sent', apr_ticket = $2, apr_sent = now(), apr_attempts = apr_attempts + 1, apr_last_error = NULL WHERE apr_id = $1`,
            [r['apr_id'], key.slice(0, 40)],
          );
          sent++;
        } catch (e) {
          const err = e instanceof IntakeError ? e : new IntakeError(describeError(e));
          const attempts = (r['apr_attempts'] as number) + 1;
          const giveUp = err.permanent || attempts >= this.maxAttempts;
          await this.pool.query(
            `UPDATE th_app_reports SET apr_attempts = $2, apr_last_error = $3, apr_status = $4,
                    apr_next_attempt = now() + make_interval(secs => $5) WHERE apr_id = $1`,
            [r['apr_id'], attempts, err.message.slice(0, 300), giveUp ? 'failed' : 'pending', retryDelaySeconds(attempts, err.retryAfter)],
          );
          this.opts.log('error', `Signalement ${r['apr_id']} non transmis à ff-pilote (essai ${attempts}${giveUp ? ', abandon' : ''}) : ${err.message}`);
          // ff-pilote limite le débit : inutile d'insister sur le reste du lot.
          if (err.retryAfter !== null) return sent;
        }
      }
    }
  }
}
