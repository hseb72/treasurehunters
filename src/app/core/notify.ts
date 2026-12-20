import { inject, Injectable } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router } from '@angular/router';

/** Erreurs qui ne disent rien de leur cause : on propose de signaler le problème (§ 54). */
const UNEXPLAINED = new Set(['Une erreur est survenue.', 'Erreur interne du serveur.', 'Serveur injoignable : vérifiez votre connexion.']);

@Injectable({ providedIn: 'root' })
export class Notify {
  private readonly snack = inject(MatSnackBar);
  private readonly router = inject(Router);

  info(message: string, duration = 3500): void {
    this.snack.open(message, 'OK', { duration });
  }

  error(err: unknown): void {
    const message = err instanceof Error ? err.message : 'Une erreur est survenue.';
    if (!UNEXPLAINED.has(message) || this.router.url.startsWith('/signaler')) {
      this.snack.open(message, 'Fermer', { duration: 6000 });
      return;
    }
    // Panne inattendue : un clic mène au signalement, avec la page où elle s'est produite.
    const from = this.router.url;
    this.snack
      .open(message, 'Signaler', { duration: 8000 })
      .onAction()
      .subscribe(() => this.router.navigate(['/signaler'], { queryParams: { nature: 'broken', depuis: from } }));
  }
}
