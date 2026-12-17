/**
 * Signalements d'un dysfonctionnement de l'application (§ 54), à ne pas confondre avec les
 * signalements d'étape (§ 22, `reports.ts`) : ceux-ci vont au créateur d'une chasse et restent
 * dans SecretTracks ; ceux-là visent l'application elle-même (lenteur, fonction défaillante…)
 * et partent vers ff-pilote, le suivi des tâches de la plateforme, quand il est configuré.
 */
import type { AppReportKind, AppReportStatus } from './models.js';

export const APP_REPORT_KINDS: { id: AppReportKind; label: string; icon: string }[] = [
  { id: 'broken', label: 'Une fonction ne marche pas', icon: 'error' },
  { id: 'slow', label: 'Lenteur', icon: 'hourglass_bottom' },
  { id: 'display', label: 'Problème d’affichage', icon: 'web' },
  { id: 'other', label: 'Autre problème', icon: 'help' },
];

export const APP_REPORT_KIND_IDS = APP_REPORT_KINDS.map((k) => k.id) as [AppReportKind, ...AppReportKind[]];

/** Nature attendue par ff-pilote (`POST /intake/reports`). */
export const APP_REPORT_INTAKE_KIND: Record<AppReportKind, 'DEFECT' | 'SLOWNESS' | 'OTHER'> = {
  broken: 'DEFECT',
  slow: 'SLOWNESS',
  display: 'DEFECT',
  other: 'OTHER',
};

export const APP_REPORT_STATUS_LABELS: Record<AppReportStatus, string> = {
  pending: 'Enregistré',
  sent: 'Transmis',
  failed: 'Enregistré',
};

export const APP_REPORT_LIMITS = {
  message: 2000,
  /** Signalements par joueur connecté et par 24 heures glissantes. */
  dailyPerHunter: 10,
} as const;

export function appReportKind(id: AppReportKind) {
  return APP_REPORT_KINDS.find((k) => k.id === id)!;
}
