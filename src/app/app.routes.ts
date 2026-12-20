import { Routes } from '@angular/router';
import { environment } from '../environments/environment';
import { authGuard } from './core/auth.guard';

export const routes: Routes = [
  { path: '', title: 'Carnet de bord', loadComponent: () => import('./pages/home/home').then((m) => m.HomePage) },
  { path: 'login', title: 'Connexion', loadComponent: () => import('./pages/login/login').then((m) => m.LoginPage) },
  { path: 'me', title: 'Mon profil', canActivate: [authGuard], loadComponent: () => import('./pages/profile/profile').then((m) => m.ProfilePage) },
  { path: 'hunts/:id', title: 'Expédition', loadComponent: () => import('./pages/hunt-detail/hunt-detail').then((m) => m.HuntDetailPage) },
  { path: 'hunts/:id/results', title: 'Résultats', loadComponent: () => import('./pages/results/results').then((m) => m.ResultsPage) },
  { path: 'carnet', title: 'Carnet d’explorateur', canActivate: [authGuard], loadComponent: () => import('./pages/journal/journal').then((m) => m.JournalPage) },
  { path: 'listes', title: 'Mes listes', canActivate: [authGuard], loadComponent: () => import('./pages/lists/lists').then((m) => m.ListsPage) },
  { path: 'listes/:id', title: 'Liste', canActivate: [authGuard], loadComponent: () => import('./pages/lists/list-detail').then((m) => m.ListDetailPage) },
  { path: 'hunts/:id/souvenir', title: 'Souvenir', canActivate: [authGuard], loadComponent: () => import('./pages/souvenir/souvenir').then((m) => m.SouvenirPage) },
  { path: 'play/:id', title: 'Carnet de route', canActivate: [authGuard], loadComponent: () => import('./pages/play/play').then((m) => m.PlayPage) },
  { path: 'catalog', title: 'Catalogue des Secret Tracks', loadComponent: () => import('./pages/catalog/catalog').then((m) => m.CatalogPage) },
  { path: 'catalog/:id', title: 'Secret Track du catalogue', loadComponent: () => import('./pages/catalog/catalog-entry').then((m) => m.CatalogEntryPage) },
  { path: 'organizers/:id', title: 'Organisateur', loadComponent: () => import('./pages/organizer/organizer').then((m) => m.OrganizerPage) },
  { path: 'guide', title: 'Votre guide', loadComponent: () => import('./pages/guide/guide').then((m) => m.GuidePage) },
  { path: 'generate', title: 'Secret Track sur mesure', canActivate: [authGuard], loadComponent: () => import('./pages/generate/generate').then((m) => m.GeneratePage) },
  { path: 'creator', title: 'Atelier créateur', loadComponent: () => import('./pages/creator/creator-studio').then((m) => m.CreatorStudioPage) },
  { path: 'creators/:id', title: 'Créateur', loadComponent: () => import('./pages/creator/creator-page').then((m) => m.CreatorPage) },
  { path: 'signaler', title: 'Signaler un problème', loadComponent: () => import('./pages/app-report/app-report').then((m) => m.AppReportPage) },
  { path: 'conditions', title: 'Conditions d’utilisation', loadComponent: () => import('./pages/terms/terms').then((m) => m.TermsPage) },
  { path: 'store', title: 'Boutique', loadComponent: () => import('./pages/store/store').then((m) => m.StorePage) },
  { path: 'scan', title: 'Scanner', loadComponent: () => import('./pages/scanner/scanner').then((m) => m.ScannerPage) },
  { path: 'q/:token', title: 'Indice', loadComponent: () => import('./pages/scan-result/scan-result').then((m) => m.ScanResultPage) },
  {
    path: 'organize',
    canActivate: [authGuard],
    children: [
      { path: '', title: 'Mes expéditions', loadComponent: () => import('./pages/organize/organize-list').then((m) => m.OrganizeListPage) },
      { path: 'new', title: 'Nouvelle Secret Track', loadComponent: () => import('./pages/organize/hunt-form').then((m) => m.HuntFormPage) },
      {
        path: ':id',
        loadComponent: () => import('./pages/organize/workspace').then((m) => m.WorkspacePage),
        children: [
          { path: '', pathMatch: 'full', redirectTo: 'info' },
          { path: 'info', title: 'Informations', loadComponent: () => import('./pages/organize/hunt-form').then((m) => m.HuntFormPage) },
          { path: 'steps', title: 'Étapes', loadComponent: () => import('./pages/organize/steps-editor').then((m) => m.StepsEditorPage) },
          { path: 'map', title: 'Carte du parcours', loadComponent: () => import('./pages/organize/route-map-page').then((m) => m.RouteMapPage) },
          { path: 'teams', title: 'Équipes', loadComponent: () => import('./pages/organize/teams-panel').then((m) => m.TeamsPanelPage) },
          { path: 'qrcodes', title: 'QR codes', loadComponent: () => import('./pages/organize/qr-sheet').then((m) => m.QrSheetPage) },
          { path: 'live', title: 'Direct', loadComponent: () => import('./pages/organize/live-board').then((m) => m.LiveBoardPage) },
          { path: 'catalog', title: 'Catalogue', loadComponent: () => import('./pages/organize/catalog-panel').then((m) => m.CatalogPanelPage) },
          { path: 'rehearsal', title: 'Répétition', loadComponent: () => import('./pages/organize/rehearsal').then((m) => m.RehearsalPage) },
        ],
      },
    ],
  },
  ...(environment.demo ? [{ path: 'demo', title: 'Guide de démonstration', loadComponent: () => import('./pages/demo/demo').then((m) => m.DemoPage) }] : []),
  { path: '**', redirectTo: '' },
];
