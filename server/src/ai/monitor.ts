import Anthropic from '@anthropic-ai/sdk';
import { describeError } from '../errors.js';

/**
 * Surveillance de la clé d'API Anthropic (§ 53) : une sonde périodique et les réponses des vrais
 * appels disent si l'IA fonctionne ; chaque changement d'état est signalé (Slack), avec un rappel
 * quotidien tant que la panne dure.
 */

export type AiProblem = 'key' | 'billing' | 'rejected' | 'model' | 'limit' | 'unreachable';

export const AI_PROBLEMS: Record<AiProblem, string> = {
  key: 'clé d’API refusée ou révoquée (401/403)',
  billing: 'crédit épuisé ou problème de facturation (402)',
  rejected: 'requête rejetée (400) : crédit épuisé probable',
  model: 'modèle introuvable ou retiré (404)',
  limit: 'plafond de dépense ou limite de débit atteint (429)',
  unreachable: 'API Anthropic injoignable ou en panne',
};

/**
 * Erreur → problème, et nombre d'échecs consécutifs avant d'alerter : une erreur de configuration
 * ne passera pas toute seule (alerte immédiate) ; une limite de débit ou une panne passagère
 * doivent durer avant de réveiller quelqu'un.
 */
export function classifyAiError(e: unknown): { problem: AiProblem; confirmAfter: number } {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
    return { problem: 'key', confirmAfter: 1 };
  if (e instanceof Anthropic.APIError && e.status === 402)
    return { problem: 'billing', confirmAfter: 1 };
  if (e instanceof Anthropic.BadRequestError) return { problem: 'rejected', confirmAfter: 1 };
  if (e instanceof Anthropic.NotFoundError) return { problem: 'model', confirmAfter: 1 };
  if (e instanceof Anthropic.RateLimitError) return { problem: 'limit', confirmAfter: 2 };
  return { problem: 'unreachable', confirmAfter: 3 };
}

export interface AiStatus {
  ok: boolean;
  problem: AiProblem | null;
  /** Libellé du problème, sans détail technique. */
  label: string | null;
  /** Début de la panne (ISO). */
  since: string | null;
  /** Dernière sonde (ISO). */
  checkedAt: string | null;
}

export interface Notifier {
  notify(text: string): Promise<void>;
}

/** Webhook entrant Slack : l'URL est un secret (Secret Kubernetes), jamais dans le dépôt. */
export class SlackNotifier implements Notifier {
  static readonly URL = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]+$/;

  constructor(private readonly url: string) {}

  async notify(text: string): Promise<void> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Slack a répondu ${res.status}`);
  }
}

export interface AiMonitorOptions {
  /** Vérifie la clé et les modèles ; `paid` : aussi un vrai appel minimal (crédit, plafond). */
  probe: (paid: boolean) => Promise<void>;
  notifier: Notifier | null;
  /** Nom de l'instance dans les messages (« SecretTracks (treasurehunters.crealcs.com) »). */
  name: string;
  log: (level: 'info' | 'error', message: string) => void;
  now?: () => number;
  intervalMs?: number;
  /** Fréquence des sondes pendant une panne ou un doute. */
  retryMs?: number;
  reminderMs?: number;
}

const HOUR = 3_600_000;

export class AiMonitor {
  private problem: AiProblem | null = null;
  private since: number | null = null;
  private checkedAt: number | null = null;
  private pending: { problem: AiProblem; count: number } | null = null;
  private lastSuccess = 0;
  private lastAlert = 0;
  private lastRequested = 0;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = true;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly retryMs: number;
  private readonly reminderMs: number;

  constructor(private readonly opts: AiMonitorOptions) {
    this.now = opts.now ?? Date.now;
    this.intervalMs = opts.intervalMs ?? HOUR;
    this.retryMs = opts.retryMs ?? 10 * 60_000;
    this.reminderMs = opts.reminderMs ?? 24 * HOUR;
  }

  status(): AiStatus {
    return {
      ok: this.problem === null,
      problem: this.problem,
      label: this.problem && AI_PROBLEMS[this.problem],
      since: this.since === null ? null : new Date(this.since).toISOString(),
      checkedAt: this.checkedAt === null ? null : new Date(this.checkedAt).toISOString(),
    };
  }

  /** Première sonde tout de suite, puis toutes les heures (toutes les 10 minutes en cas de doute). */
  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Réponse d'un vrai appel : une réussite rend la sonde payante inutile ; une erreur de clé ou de crédit la déclenche. */
  observe(status: number): void {
    if (status >= 200 && status < 300) {
      this.lastSuccess = this.now();
      return;
    }
    const suspicious =
      status === 0 || [400, 401, 402, 403, 404, 429].includes(status) || status >= 500;
    // Une sonde au plus toutes les 5 minutes, quel que soit le trafic en erreur.
    if (suspicious && !this.stopped && this.now() - this.lastRequested >= 5 * 60_000) {
      this.lastRequested = this.now();
      this.schedule(0);
    }
  }

  /** Une sonde (sérialisée) ; exposée pour les tests. */
  check(): Promise<void> {
    this.running ??= this.run().finally(() => (this.running = null));
    return this.running;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check().finally(() => {
        if (!this.timer)
          this.schedule(this.problem || this.pending ? this.retryMs : this.intervalMs);
      });
    }, ms);
    this.timer.unref();
  }

  private async run(): Promise<void> {
    const now = this.now();
    // Un vrai appel a réussi depuis la dernière heure : crédit et clé sont bons, la sonde reste gratuite.
    const paid =
      this.problem !== null || this.pending !== null || now - this.lastSuccess >= this.intervalMs;
    try {
      await this.opts.probe(paid);
      this.checkedAt = this.now();
      this.pending = null;
      if (this.problem) await this.recover();
    } catch (e) {
      this.checkedAt = this.now();
      const { problem, confirmAfter } = classifyAiError(e);
      this.pending =
        this.pending?.problem === problem
          ? { problem, count: this.pending.count + 1 }
          : { problem, count: 1 };
      this.opts.log('error', `Moniteur IA : ${AI_PROBLEMS[problem]} — ${describeError(e)}`);
      if (this.pending.count >= confirmAfter) await this.fail(problem);
    }
  }

  private async fail(problem: AiProblem): Promise<void> {
    const now = this.now();
    if (this.problem !== problem) {
      const first = this.problem === null;
      this.problem = problem;
      if (first) this.since = now;
      await this.alert(
        `🔴 *${this.opts.name}* — IA indisponible : ${AI_PROBLEMS[problem]}. Génération, guide, traduction et contrôle des photos sont touchés.`,
      );
    } else if (now - this.lastAlert >= this.reminderMs) {
      await this.alert(
        `🔴 *${this.opts.name}* — IA toujours indisponible depuis ${duration(now - this.since!)} : ${AI_PROBLEMS[problem]}.`,
      );
    }
  }

  private async recover(): Promise<void> {
    const down = this.since === null ? '' : ` après ${duration(this.now() - this.since)} de panne`;
    this.problem = null;
    this.since = null;
    await this.alert(`🟢 *${this.opts.name}* — IA rétablie${down}.`);
  }

  private async alert(text: string): Promise<void> {
    this.lastAlert = this.now();
    this.opts.log(text.startsWith('🟢') ? 'info' : 'error', text.replace(/\*/g, ''));
    if (!this.opts.notifier) return;
    try {
      await this.opts.notifier.notify(text);
    } catch (e) {
      this.opts.log('error', `Alerte Slack non envoyée — ${describeError(e)}`);
    }
  }
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${String(minutes % 60).padStart(2, '0')}`;
  return `${Math.floor(hours / 24)} jours`;
}
