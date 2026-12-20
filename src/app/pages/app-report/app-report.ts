import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { of } from 'rxjs';
import { APP_REPORT_KINDS, APP_REPORT_LIMITS, APP_REPORT_STATUS_LABELS, appReportKind } from '@shared/app-reports';
import { AppReport, AppReportContext, AppReportKind } from '@shared/models';
import { HuntApi } from '../../core/api';
import { Notify } from '../../core/notify';
import { Session } from '../../core/session';
import { DomTranslator } from '../../core/dom-translator';

/**
 * Page d'origine, sans ce qui pourrait être secret : le jeton d'un QR (/q/…), les paramètres.
 * Le reste (/hunts/12, /catalog) aide à reproduire le problème.
 */
export function safePage(url: string | null | undefined): string | undefined {
  if (!url || !url.startsWith('/')) return undefined;
  const path = url.split(/[?#]/)[0]!;
  return path.replace(/^\/q\/[^/]+/, '/q/…').slice(0, 300);
}

/**
 * Signaler un dysfonctionnement de l'application (§ 54) : lenteur, fonction qui ne marche pas,
 * affichage. À ne pas confondre avec un problème dans une chasse (§ 22), signalé depuis la chasse
 * à son créateur. Ouvert aux visiteurs ; le joueur connecté retrouve ici ses signalements, et un
 * relecteur tous ceux de l'application.
 */
@Component({
  selector: 'th-app-report',
  imports: [FormsModule, MatButtonModule, MatIconModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <article class="page stack app-report">
      <header>
        <h1>Signaler un problème de l'application</h1>
        <p class="muted">Lenteur, bouton qui ne réagit pas, écran mal affiché, erreur : dites-nous ce qui ne va pas, nous corrigerons.</p>
        <p class="small muted">
          <mat-icon inline>info</mat-icon>
          Un souci sur une étape ou une énigme ? Signalez-le au créateur depuis la chasse.
        </p>
      </header>

      <form class="surface stack" (ngSubmit)="send()">
        <fieldset>
          <legend>Nature du problème</legend>
          <div class="kinds" role="radiogroup" aria-label="Nature du problème">
            @for (k of kinds; track k.id) {
              <button type="button" role="radio" class="kind" [class.on]="kind() === k.id" [attr.aria-checked]="kind() === k.id" (click)="kind.set(k.id)">
                <mat-icon aria-hidden="true">{{ k.icon }}</mat-icon>{{ k.label }}
              </button>
            }
          </div>
        </fieldset>
        <label class="field">
          <span>Ce qui s'est passé</span>
          <textarea name="message" rows="5" [maxlength]="maxLength" required [ngModel]="message()" (ngModelChange)="message.set($event)"
            placeholder="Ce que vous faisiez, ce que vous attendiez, ce qui s'est passé à la place…"></textarea>
          <span class="small muted counter">{{ message().length }} / {{ maxLength }}</span>
        </label>
        <p class="small muted">
          Sont joints : la page d'où vous venez ({{ context().page ?? 'inconnue' }}), le navigateur, la taille de l'écran et la langue. Ni votre
          adresse e-mail ni votre position.
        </p>
        <div class="actions">
          <button mat-flat-button type="submit" [disabled]="!kind() || !message().trim() || busy()">Envoyer le signalement</button>
        </div>
      </form>

      @if (session.loggedIn()) {
        <section class="surface stack" aria-labelledby="mine-title">
          <h2 id="mine-title">Mes signalements</h2>
          @for (r of mine.value() ?? []; track r.id) {
            <div class="report">
              <div class="line"><strong>{{ label(r) }}</strong><span class="status" [class.sent]="r.status === 'sent'">{{ status(r) }}</span></div>
              <p class="text">{{ r.message }}</p>
              <span class="small muted">{{ when(r.at) }}</span>
            </div>
          } @empty {
            <p class="muted">Aucun signalement pour l'instant.</p>
          }
        </section>
      }

      @if (reviewer()) {
        <section class="surface stack" aria-labelledby="all-title">
          <h2 id="all-title">Tous les signalements (relecteurs)</h2>
          <p class="small muted">
            @if (forwarded()) {
              Ils sont transmis à ff-pilote, qui ouvre un ticket à qualifier pour chacun.
            } @else {
              ff-pilote n'est pas configuré sur ce serveur : les signalements restent ici.
            }
          </p>
          @for (r of all.value() ?? []; track r.id) {
            <div class="report">
              <div class="line">
                <strong>{{ label(r) }}</strong>
                <span class="status" [class.sent]="r.status === 'sent'">{{ r.ticket ?? status(r) }}</span>
              </div>
              <p class="text">{{ r.message }}</p>
              <span class="small muted">{{ r.nickname ?? 'Visiteur' }} · {{ when(r.at) }}@if (r.context.page) { · {{ r.context.page }}}</span>
            </div>
          } @empty {
            <p class="muted">Aucun signalement.</p>
          }
        </section>
      }

      <p class="small"><a routerLink="/">Retour à l'accueil</a></p>
    </article>
  `,
  styles: `
    fieldset { border: 0; padding: 0; margin: 0; }
    legend { font-weight: 600; margin-bottom: 6px; }
    .kinds { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    @media (max-width: 480px) { .kinds { grid-template-columns: 1fr; } }
    .kind {
      display: flex; align-items: center; gap: 6px; padding: 8px 10px; text-align: left; cursor: pointer;
      border: 1px solid var(--th-border); border-radius: 10px; background: var(--th-surface-raised); color: var(--th-ink); font: inherit; font-size: 0.9rem;
    }
    .kind mat-icon { color: var(--th-primary); flex: none; }
    .kind.on { border-color: var(--th-primary-light); box-shadow: 0 0 0 2px color-mix(in srgb, var(--th-primary-light) 30%, transparent); font-weight: 600; }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field > span:first-child { font-weight: 600; }
    textarea { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid var(--th-border); border-radius: 10px; font: inherit; color: var(--th-ink); background: var(--th-surface-raised); }
    .counter { align-self: flex-end; }
    .actions { display: flex; justify-content: flex-end; }
    .report { border-top: 1px solid var(--th-border); padding-top: 8px; }
    .line { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
    .status { font-size: 0.85rem; color: var(--th-ink-soft, inherit); white-space: nowrap; }
    .status.sent { color: var(--th-primary); font-weight: 600; }
    .text { white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0; }
  `,
})
export class AppReportPage {
  protected readonly session = inject(Session);
  private readonly api = inject(HuntApi);
  private readonly notify = inject(Notify);
  private readonly i18n = inject(DomTranslator);
  private readonly from = inject(ActivatedRoute).snapshot.queryParamMap.get('depuis');

  protected readonly kinds = APP_REPORT_KINDS;
  protected readonly maxLength = APP_REPORT_LIMITS.message;
  protected readonly kind = signal<AppReportKind | null>((inject(ActivatedRoute).snapshot.queryParamMap.get('nature') as AppReportKind | null) ?? null);
  protected readonly message = signal('');
  protected readonly busy = signal(false);
  protected readonly reviewer = computed(() => !!this.session.user()?.reviewer);

  protected readonly mine = rxResource({ params: () => this.session.user()?.id, stream: ({ params }) => (params ? this.api.myAppReports() : of([])) });
  protected readonly all = rxResource({ params: () => (this.reviewer() ? 1 : undefined), stream: ({ params }) => (params ? this.api.allAppReports() : of([])) });
  private readonly features = rxResource({ stream: () => this.api.getFeatures() });
  protected readonly forwarded = computed(() => !!this.features.value()?.appReportsForwarded);

  /** Contexte joint d'office : de quoi reproduire, rien qui identifie la personne. */
  protected readonly context = computed<AppReportContext>(() => ({
    page: safePage(this.from),
    browser: typeof navigator === 'undefined' ? undefined : navigator.userAgent.slice(0, 400),
    screen: typeof window === 'undefined' ? undefined : `${window.innerWidth}x${window.innerHeight}`,
    online: typeof navigator === 'undefined' ? undefined : navigator.onLine,
    lang: this.i18n.english ? 'en' : 'fr',
    installed: typeof window !== 'undefined' && !!window.matchMedia?.('(display-mode: standalone)').matches,
  }));

  protected label(r: AppReport): string {
    return appReportKind(r.kind).label;
  }

  protected status(r: AppReport): string {
    return APP_REPORT_STATUS_LABELS[r.status];
  }

  protected when(at: string): string {
    return new Date(at).toLocaleString(this.i18n.english ? 'en-GB' : 'fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  }

  protected send(): void {
    const kind = this.kind();
    if (!kind || !this.message().trim()) return;
    this.busy.set(true);
    this.api.reportApp({ kind, message: this.message().trim(), context: this.context() }).subscribe({
      next: () => {
        this.busy.set(false);
        this.message.set('');
        this.kind.set(null);
        this.notify.info('Merci ! Le problème est signalé.');
        this.mine.reload();
        this.all.reload();
      },
      error: (e) => {
        this.busy.set(false);
        this.notify.error(e);
      },
    });
  }
}
