import { translateUi } from '../../i18n/en';
import { safePage } from './app-report';

describe('signalement de l’application (§ 54)', () => {
  it('joint la page d’origine sans le jeton d’un QR ni les paramètres', () => {
    expect(safePage('/hunts/12?tab=steps#x')).toBe('/hunts/12');
    expect(safePage('/q/abc123secret')).toBe('/q/…');
    expect(safePage('https://ailleurs.example/x')).toBeUndefined();
    expect(safePage(null)).toBeUndefined();
  });

  it('se traduit en anglais', () => {
    expect(translateUi("Signaler un problème de l'application")).toBe('Report a problem with the app');
    expect(translateUi('Problème d’affichage')).toBe('Display problem');
    expect(
      translateUi("Sont joints : la page d'où vous venez (/catalog), le navigateur, la taille de l'écran et la langue. Ni votre adresse e-mail ni votre position."),
    ).toContain('Attached: the page you came from (/catalog)');
  });
});
