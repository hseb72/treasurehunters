/**
 * Modèle du domaine, aligné sur docs/conception.md (§ 6).
 * Les dates sont des chaînes ISO 8601 en UTC, telles que renvoyées par l'API.
 */
import type { AudienceTag, PracticalTag, Setting } from './practical.js';
import type { TeamRole } from './roles.js';
import type { Puzzle, PublicPuzzle, PuzzleType } from './puzzles.js';
import type { SkinManifest } from './skins.js';

export type HuntStatus = 'draft' | 'published' | 'running' | 'closed' | 'cancelled' | 'archived';

/** 'mass' = départ groupé, 'staggered' = départ échelonné (§ 5.1). */
export type StartMode = 'mass' | 'staggered';

/** Comment une étape se valide : QR code scanné, ou présence sur place (géolocalisation). */
export type ValidationMode = 'qr' | 'geo';

export interface Hunter {
  id: number;
  nickname: string;
  email: string;
  /** Accepte d'être noté en tant qu'organisateur (§ 14). */
  rateable: boolean;
  /** Relecteur des créations de la communauté (§ 19). */
  reviewer?: boolean;
}

export interface Hunt {
  id: number;
  ownerId: number;
  ownerNickname: string;
  name: string;
  description: string;
  location: string;
  /** Dates prévues. */
  begin: string;
  end: string;
  /** Horodatages réels du déclenchement et de la clôture. */
  started: string | null;
  closed: string | null;
  autoStart: boolean;
  autoClose: boolean;
  award: string | null;
  startMode: StartMode;
  /** Minutes entre deux départs (mode échelonné). */
  interval: number | null;
  /** Minutes de pénalité par niveau de joker : [joker 1, joker 2, joker 3]. */
  hintPenalties: number[];
  /** Minutes de pénalité pour l'abandon d'une épreuve (« 4ᵉ joker »). */
  skipPenalty: number;
  /** Validation des étapes : QR code, ou géolocalisation (chasses générées, sans QR). */
  validation: ValidationMode;
  /** Rayon d'arrivée en mètres pour la validation par géolocalisation. */
  geoRadius: number;
  /** Chasse inventée par le générateur (OpenStreetMap + IA). */
  generated: boolean;
  /** Chasse surprise : le joueur l'a générée pour lui-même et n'en voit pas le détail. */
  surprise: boolean;
  /** Chasse surprise : le joueur qui l'a générée (l'organisateur est le compte système). */
  hostId: number | null;
  hostNickname: string | null;
  /**
   * Chasse surprise : chaque équipe donne son propre départ quand elle veut (true), ou
   * l'hôte lance la course pour toutes les équipes à la fois (false).
   */
  selfPaced: boolean;
  /** Entrée du catalogue dont la chasse est une copie (§ 13). */
  catalogId: number | null;
  /** Déplacement prévu : à pied, à vélo ou trottinette, en véhicule. */
  travel: Travel;
  /** Skin : l'habillage que voient les joueurs (shared/skins.ts). */
  skin: string;
  /** Outils de jeu proposés aux joueurs (shared/store.ts) : carte, boussole, position en direct. */
  tools: string[];
  /** Difficulté des énigmes et durée prévue (minutes), reprises à la publication au catalogue. */
  difficulty: Difficulty | null;
  durationMinutes: number | null;
  teamGame: boolean;
  teamMin: number;
  teamMax: number;
  isPublic: boolean;
  joinCode: string;
  contribution: number;
  startText: string | null;
  status: HuntStatus;
  /** Photo du départ (§ 49) : couverture des cartes, à la place de l'image du skin. */
  cover?: boolean;
  stepCount: number;
  teamCount: number;
}

/** Étape du parcours. L'ordre 0 est le départ (sans QR), l'ordre max est l'arrivée. */
export interface Step {
  id: number;
  huntId: number;
  order: number;
  token: string | null;
  title: string;
  /** Message affiché au scan de l'étape. */
  arrival: string | null;
  /** Énigme menant à l'étape suivante (null pour l'arrivée). */
  instructions: string | null;
  hints: string[];
  answer: string | null;
  latitude: number | null;
  longitude: number | null;
  address: string | null;
  /**
   * Autres points d'où l'étape se valide par géolocalisation (entrées d'un parc, d'un musée…) :
   * un lieu fermé reste validable depuis ses abords. Effacés si l'organisateur déplace l'étape.
   */
  entrances: { lat: number; lng: number }[];
  /** Énigme d'arrivée (§ 17), à résoudre sur place pour valider l'étape ; avec la réponse (organisateur). */
  puzzle: Puzzle | null;
  /** L'organisateur a déposé une photo du lieu, référence pour la preuve par photo. */
  referencePhoto: boolean;
  /**
   * Photo du lieu montrée aux joueurs (§ 18) : jamais (null, elle ne sert que de référence),
   * à l'arrivée avec le message, ou dès l'énigme qui mène au lieu.
   */
  photoShow: PhotoShow | null;
  /** Crédit de la photo (photo libre de Wikimedia Commons, § 47) ; null pour une photo de l'organisateur. */
  photoCredit: PhotoCredit | null;
}

export type PhotoShow = 'arrival' | 'clue';

/** Crédit d'une photo sous licence libre (§ 47) : auteur et licence, et la page de la photo. */
export interface PhotoCredit {
  text: string;
  url: string | null;
}

/** Photo libre proposée pour illustrer une étape (« Propose-moi une photo », § 47). */
export interface PhotoProposal {
  /** Fichier Wikimedia Commons (« File:… »), à renvoyer pour le choisir. */
  title: string;
  /** Aperçu réencodé par le serveur, en « data URL » JPEG. */
  preview: string;
  credit: PhotoCredit;
}

export interface Member {
  hunterId: number;
  nickname: string;
  /** Rôle choisi dans l'équipe (§ 41) ; absent ou null : aucun. */
  role?: TeamRole | null;
}

export interface Team {
  id: number;
  huntId: number;
  name: string;
  ownerId: number;
  joinCode: string;
  solo: boolean;
  startOrder: number | null;
  started: string | null;
  finished: string | null;
  /** Partie abandonnée par l'équipe : chrono arrêté, équipe non classée. */
  abandoned: string | null;
  members: Member[];
}

export interface Validation {
  teamId: number;
  stepId: number;
  hunterId: number;
  /** QR scanné, validation manuelle, épreuve abandonnée, géolocalisation, ou photo du lieu. */
  source: 'QR' | 'MANUAL' | 'SKIP' | 'GEO' | 'PHOTO';
  at: string;
}

export interface HintUse {
  teamId: number;
  stepId: number;
  level: number;
  hunterId: number;
  at: string;
}

/* ---------- Vues calculées ---------- */

export interface RankingRow {
  /** null si l'équipe n'est pas arrivée (non classée). */
  rank: number | null;
  teamId: number;
  teamName: string;
  members: string[];
  started: string | null;
  finished: string | null;
  steps: number;
  hints: number;
  /** Épreuves abandonnées. */
  skips: number;
  /** Temps de course en secondes, pénalités incluses ; null si non arrivée. */
  time: number | null;
  penalty: number;
  lastValidation: string | null;
  /** Arrivée par abandon du trésor : classée après les équipes qui l'ont trouvé. */
  treasureSkipped: boolean;
  /** Partie abandonnée : non classée. */
  abandoned: boolean;
}

export interface PlayStep {
  order: number;
  title: string;
  arrival: string | null;
  at: string;
  /** Épreuve abandonnée plutôt que trouvée. */
  skipped: boolean;
  /** Étape validée par photo : contrôle de l'organisateur (une photo refusée compte comme un abandon). */
  photo: PhotoReview | null;
  /** Photo du lieu à montrer (§ 18) : identifiant de l'étape, pour GET /api/steps/:id/illustration. */
  illustration: number | null;
  /** Crédit à afficher sous cette photo (§ 47). */
  credit?: PhotoCredit | null;
}

export interface PlayClue {
  stepId: number;
  /** Ordre de l'étape à trouver. */
  targetOrder: number;
  instructions: string;
  hintsRevealed: string[];
  hintsTotal: number;
  /** L'équipe peut abandonner cette épreuve ; abandonner l'arrivée termine le parcours (classé après les équipes qui ont trouvé le trésor). */
  canSkip: boolean;
  /** Photo du lieu cherché, en tête de l'énigme si l'organisateur l'a voulu (§ 18). */
  illustration: number | null;
  credit?: PhotoCredit | null;
}

export interface PlayState {
  hunt: Hunt;
  team: Team;
  totalSteps: number;
  validated: PlayStep[];
  /** Énigme en cours ; null avant le départ ou après l'arrivée. */
  clue: PlayClue | null;
  hintsUsed: number;
  skipsUsed: number;
  /** Pénalités cumulées (jokers et abandons), en minutes. */
  penalty: number;
  /** Position provisoire de l'équipe (les joueurs ne voient pas celle des autres). */
  position: { rank: number; total: number } | null;
  /** Chasse surprise : le joueur peut donner le départ (de son équipe, ou de tous en départ commun). */
  selfStart: boolean;
  /** QR introuvable : l'équipe peut envoyer une photo du lieu (chasses à QR, stockage configuré). */
  photoProof: boolean;
  /** Point de départ (étape 0), s'il est placé sur la carte. */
  start: { name: string | null; lat: number; lng: number } | null;
  /** Énigme d'arrivée en cours : l'équipe est sur le lieu et doit la résoudre (§ 17). */
  puzzle: PlayPuzzle | null;
  /** Outil Carte : les lieux déjà trouvés par l'équipe, placés (null sans l'outil). */
  trail: { order: number; title: string; lat: number; lng: number }[] | null;
}

/* ---------- Reprendre une partie (§ 35) ---------- */

/** Une partie commencée et pas finie, à reprendre depuis l'accueil. */
export interface GameInProgress {
  huntId: number;
  name: string;
  skin: string;
  location: string;
  /** Étape cherchée (1 à totalSteps). */
  step: number;
  totalSteps: number;
  /** Départ de l'équipe. */
  started: string;
  /** Partie en autonomie d'une Secret Track du catalogue. */
  autonomous: boolean;
}

/* ---------- Souvenir de fin de partie (§ 24) ---------- */

/** De quoi dessiner la carte souvenir d'une équipe arrivée. */
export interface Souvenir {
  huntId: number;
  huntName: string;
  skin: string;
  location: string;
  /** Départ de l'équipe. */
  date: string;
  teamName: string;
  members: string[];
  /** Temps de parcours en secondes, pénalités comprises. */
  time: number;
  /** Pénalités, en minutes. */
  penalty: number;
  /** Rang de l'équipe, parmi `ranked` équipes arrivées ; null s'il n'a pas de sens (seule en lice). */
  rank: number | null;
  ranked: number;
  /** Rang parmi les équipes de la chasse, ou parmi tous les joueurs en autonomie de la version du catalogue. */
  scope: 'hunt' | 'catalog';
  /** Chasse encore en cours : le rang peut changer. */
  provisional: boolean;
  found: number;
  skipped: number;
  /** Étapes à trouver (arrivée comprise). */
  totalSteps: number;
  hints: number;
  /** Tracé du parcours, ramené dans un carré [0, 1] : une forme, sans carte ni noms de lieux. */
  trail: [number, number][];
  catalogId: number | null;
}

/* ---------- Boutique (§ 16) ---------- */

/** Une extension de la boutique, et si le joueur la possède. */
export interface StoreItem {
  id: string;
  kind: 'skin' | 'tool' | 'pack';
  ref: string;
  name: string;
  description: string;
  /** Prix affiché, en centimes ; l'acquisition reste offerte pour l'instant. */
  price: number;
  included: boolean;
  cover: string | null;
  icon: string | null;
  owned: boolean;
  /** Création de la communauté (§ 19) : son auteur. */
  creator?: { id: number; nickname: string } | null;
  /** Skin de créateur : son manifeste, pour l'aperçu et l'habillage. */
  skin?: SkinManifest;
  /** Pack de créateur : nombre d'énigmes prêtes à poser. */
  puzzleCount?: number;
}

/** Énigme d'arrivée en cours, vue par l'équipe (sans la réponse). */
export interface PlayPuzzle {
  stepId: number;
  order: number;
  title: string;
  puzzle: PublicPuzzle;
  /** L'énigme a un indice (affiché une fois demandé). */
  hasHint: boolean;
  attempts: number;
  hintShown: boolean;
}

/** Réponse proposée à une énigme d'arrivée. */
export interface PuzzleResult {
  correct: boolean;
  step: { order: number; title: string; arrival: string | null; isFinal: boolean } | null;
  state: PlayState;
}

/** Indication de la boussole vers le prochain lieu. */
export interface CompassReading {
  /** Cap en degrés depuis le nord, arrondi à 45°. */
  bearing: number;
  direction: string;
  band: string;
}

/* ---------- Preuve par photo (§ 12) ---------- */

/** Contrôle de l'organisateur sur une photo qui a validé une étape. */
export type PhotoReview = 'pending' | 'approved' | 'rejected';

export interface PhotoAttempt {
  id: number;
  teamId: number;
  teamName: string;
  stepId: number;
  stepOrder: number;
  stepTitle: string;
  nickname: string | null;
  at: string;
  /** Avis de l'IA : 'match' valide l'étape ; 'nomatch' ou 'unavailable' : l'équipe réessaie ou insiste. */
  verdict: 'match' | 'nomatch' | 'unavailable';
  reason: string | null;
  /** L'équipe a confirmé sa photo malgré l'avis de l'IA. */
  insisted: boolean;
  /** La photo a validé l'étape (avis favorable, ou équipe qui a insisté) ; null sinon. */
  review: PhotoReview | null;
  /** L'organisateur a déposé une photo de référence pour cette étape. */
  hasReference: boolean;
  /** Photo effacée (clôture de la chasse + 30 jours). */
  purged: boolean;
}

/** Réponse à l'envoi d'une photo, ou à l'insistance de l'équipe. */
export interface PhotoResult {
  photo: PhotoAttempt;
  state: PlayState;
}

/** Fonctions activées sur ce serveur. */
export interface Features {
  photos: boolean;
  generation: boolean;
  /** Paiement Stripe configuré (§ 20) ; sinon l'acquisition reste offerte. */
  payments?: boolean;
  /** Assistant de rédaction de l'éditeur (§ 25). */
  assist?: boolean;
  /** Traduction des chasses en anglais (§ 33). */
  translation?: boolean;
  /** Guide vocal (§ 46). */
  guide?: boolean;
  /** Signalements de l'application transmis à ff-pilote (§ 54) ; sinon gardés ici. */
  appReportsForwarded?: boolean;
}

/** Ouverture d'un paiement : l'adresse de la page Stripe, ou null si rien n'était à payer. */
export interface CheckoutResult {
  url: string | null;
  items: StoreItem[];
}

/** Compte vendeur (Stripe Connect) d'un créateur ou d'un auteur du catalogue (§ 20). */
export interface PayoutAccount {
  enabled: boolean;
  account: boolean;
  ready: boolean;
  commissionPercent: number;
}

/** Résultat d'un « Je suis arrivé » (validation par géolocalisation). */
export interface CheckinResult {
  /** 'puzzle' : l'équipe est sur place, l'énigme d'arrivée l'attend (§ 17). */
  outcome: 'validated' | 'too_far' | 'puzzle';
  /** Distance au lieu cherché, en mètres (arrondie). */
  distance: number;
  /** Distance maximale acceptée pour ce check-in, en mètres. */
  allowed: number;
  step: { order: number; title: string; arrival: string | null; isFinal: boolean } | null;
  state: PlayState;
}

/* ---------- Génération de chasses ---------- */

/** Difficulté des énigmes. */
export type Difficulty = 'easy' | 'medium' | 'hard';

/**
 * Déplacement : 'walk' = Balade (à pied, détente) ; 'active' = Aventure (à pied d'un bon pas,
 * vélo, trottinette) ; 'motor' = Expédition (véhicule motorisé : moto, voiture…).
 */
export type Travel = 'walk' | 'active' | 'motor';

export interface GenerationRequest {
  /** Lieu : nom de ville ou d'adresse, OU coordonnées (carte, position du téléphone). */
  location: { query?: string; lat?: number; lng?: number };
  /** Durée approximative de la chasse, en minutes. */
  durationMinutes: number;
  travel: Travel;
  difficulty: Difficulty;
  /** Thème libre (« boutiques de chaussures », « parcs et coulées vertes »…), suivi s'il est réalisable. */
  theme: string | null;
  /** Nombre d'étapes à trouver (arrivée comprise) ; null = déduit de la durée. */
  steps: number | null;
  /** 'play' : chasse surprise pour soi ; 'organize' : l'utilisateur en devient l'organisateur. */
  mode: 'play' | 'organize';
  /** Skin de la chasse (shared/skins.ts) ; absent = skin par défaut. */
  skin?: string;
  /**
   * Types d'épreuves d'arrivée que l'IA peut proposer (§ 17.1), parmi ceux des packs du joueur ;
   * absent ou vide = aucune épreuve.
   */
  puzzles?: PuzzleType[];
}

export interface GenerationJob {
  id: string;
  status: 'pending' | 'done' | 'error';
  mode: 'play' | 'organize';
  huntId: number | null;
  error: string | null;
  /** Comment le thème demandé a été suivi, ou pourquoi il n'a pas pu l'être. */
  note: string | null;
}

export interface AuthResult {
  user: Hunter;
  token: string;
}

/** Résultats possibles d'un scan, dans l'ordre d'évaluation (§ 4.2). */
export type ScanOutcome =
  | 'unknown'
  | 'cancelled'
  | 'not_started'
  | 'closed'
  | 'login_required'
  | 'not_registered'
  | 'organizer'
  | 'team_not_started'
  | 'team_finished'
  | 'team_abandoned'
  | 'already_validated'
  | 'skipped'
  | 'validated'
  /** Arrivée sur une étape à énigme : l'étape se valide en la résolvant (§ 17). */
  | 'puzzle';

export interface ScanResult {
  outcome: ScanOutcome;
  hunt: Hunt | null;
  /** Étape scannée (titre et message d'arrivée seulement si l'accès est autorisé). */
  step: { order: number; title: string; arrival: string | null; isFinal: boolean; illustration?: number | null; credit?: PhotoCredit | null } | null;
  /** Énigme suivante, si débloquée. */
  next: PlayClue | null;
  team: Team | null;
  podium: RankingRow[] | null;
}

export interface LiveRow {
  team: Team;
  /** Ordre de la dernière étape validée (0 = parti, pas encore d'étape). */
  lastOrder: number;
  lastAt: string | null;
  hints: number;
  skips: number;
  status: 'waiting' | 'running' | 'finished' | 'abandoned';
  /** Photos qui ont validé une étape et attendent le contrôle de l'organisateur. */
  photosToReview: number;
}

/* ---------- Catalogue (§ 13) et notations (§ 14) ---------- */

/** Moyennes des avis des joueurs (sur 5), null s'il n'y en a pas. */
export interface RatingSummary {
  count: number;
  stars: number | null;
  riddles: number | null;
  route: number | null;
  mood: number | null;
}

/** Une version publiée au catalogue, telle que la liste la présente. */
export interface CatalogEntry {
  id: number;
  /** Skin de la chasse publiée (couverture de sa carte). */
  skin: string;
  authorId: number;
  authorNickname: string;
  title: string;
  summary: string;
  location: string;
  travel: Travel;
  difficulty: Difficulty;
  /** Durée annoncée par l'auteur, en minutes. */
  durationMinutes: number;
  /** Durée moyenne constatée des équipes arrivées, en minutes (null sans partie). */
  measuredMinutes: number | null;
  /** Photo du départ (§ 49) : couverture de la carte, à la place de l'image du skin. */
  cover?: boolean;
  stepCount: number;
  validation: ValidationMode;
  /** Parties jouées et closes (chasse d'origine et copies de cette version). */
  plays: number;
  rating: RatingSummary;
  parent: { id: number; title: string; authorNickname: string } | null;
  /** Versions publiées à partir de celle-ci. */
  versionCount: number;
  changes: string | null;
  published: string;
  withdrawn: boolean;
  /** Prix fixé par l'auteur, en centimes (§ 20) ; 0 = gratuite. Payé seulement si le paiement est activé. */
  price: number;
  /** Premier lieu placé du parcours, pour la carte du catalogue (§ 23). */
  start: { lat: number; lng: number } | null;
  /** Distance à vol d'oiseau jusqu'au départ, en km, quand le joueur a donné sa position. */
  distanceKm: number | null;
  /** Repères pratiques cochés par l'auteur (§ 26). */
  practical: PracticalTag[];
  /** Âge conseillé ; null : tous âges. */
  minAge: number | null;
  /** Longueur du parcours, en km à vol d'oiseau (§ 35) ; null sans lieux placés. */
  km: number | null;
  /** Équipes arrivées au bout : la durée constatée ne s'affiche qu'à partir de MEASURED_MIN. */
  finishers: number;
  /** Publics visés (§ 36) ; vide : non précisé. */
  audience: AudienceTag[];
  /** Dehors, dedans ou les deux ; null : non précisé. */
  setting: Setting | null;
  /** Prochaine session publique organisée de cette version (§ 40) : son début ; null s'il n'y en a pas. */
  nextSession: string | null;
  /** Parcours d'initialisation de la plateforme (§ 51), écrit sans être joué sur place. */
  seed: boolean;
}

export interface CatalogReview {
  nickname: string;
  stars: number;
  comment: string;
  at: string;
}

/** Fiche d'une version : la liste, plus l'extrait, les avis et les versions dérivées. */
export interface CatalogDetail extends CatalogEntry {
  sample: { order: number; text: string };
  reviews: CatalogReview[];
  versions: { id: number; title: string; authorNickname: string; published: string; withdrawn: boolean }[];
  /** Chasse d'où vient la publication, si le lecteur en est l'auteur. */
  huntId: number | null;
  /** Le lecteur a acheté cette chasse (§ 20). */
  owned: boolean;
  /**
   * Parcours d'initialisation (§ 51) : packs d'épreuves que le lecteur ne possède pas. Offertes
   * pour jouer, leurs épreuves ne passent pas dans sa copie.
   */
  copyWithout: string[];
  /** Parties en autonomie du lecteur (§ 13.5), la plus récente d'abord. */
  myPlays: AutonomyPlay[];
  /** Problèmes signalés et pas encore traités par l'auteur (§ 22). */
  openReports: ReportNotice[];
  /** Sessions publiques à venir ou en cours (§ 40). */
  sessions: CatalogSession[];
}

/** Une session à venir, avec la version du catalogue qu'elle fait jouer (serveur MCP, § 50). */
export interface UpcomingSession extends CatalogSession {
  catalogId: number;
  catalogTitle: string;
  /** Distance au départ de la version, quand une position est donnée. */
  distanceKm: number | null;
}

/** Une session : une occurrence organisée, publique, d'une version du catalogue (§ 40). */
export interface CatalogSession {
  huntId: number;
  name: string;
  organizerNickname: string;
  location: string;
  begin: string;
  end: string;
  status: HuntStatus;
  teams: number;
  startMode: StartMode;
  interval: number | null;
  /** Le lecteur y est inscrit. */
  mine: boolean;
}

/** Une partie en autonomie d'une chasse du catalogue : à lancer avant `until`, en cours, ou finie. */
export interface AutonomyPlay {
  huntId: number;
  started: string | null;
  finished: string | null;
  until: string;
}

/** Classement des parties en autonomie d'une version du catalogue (§ 13.5). */
export interface AutonomyLeaderboard {
  /** Équipes arrivées (classées). */
  finishers: number;
  /** Équipes parties, arrivées ou non. */
  players: number;
  rows: AutonomyRow[];
}

/** Défi « bats mon temps » (§ 28) : la partie en autonomie d'un joueur, à battre sur la même chasse. */
export interface Challenge {
  catalogId: number;
  huntId: number;
  teamName: string;
  /** Temps à battre, en secondes, pénalités comprises. */
  time: number;
  rank: number;
  finishers: number;
  finished: string;
  /** Défis étendus (§ 39) : qui l'a lancé, son mot, et ceux qui le relèvent. */
  authorNickname: string | null;
  message: string | null;
  takers: ChallengeTaker[];
}

/** Une partie lancée depuis un défi. */
export interface ChallengeTaker {
  teamName: string;
  status: 'waiting' | 'playing' | 'finished';
  /** Temps pénalités comprises, une fois arrivée. */
  time: number | null;
  /** Défi battu (temps strictement meilleur) ; null tant que pas arrivée. */
  beaten: boolean | null;
  /** L'équipe du lecteur. */
  mine: boolean;
}

export interface AutonomyRow {
  rank: number;
  teamName: string;
  members: number;
  /** Temps de parcours en secondes, pénalités comprises. */
  time: number;
  penalty: number;
  hints: number;
  skips: number;
  finished: string;
  /** L'équipe du lecteur. */
  mine: boolean;
}

export interface CatalogPublication {
  summary: string;
  travel: Travel;
  difficulty: Difficulty;
  durationMinutes: number;
  /** Étape dont l'énigme sert d'extrait (0 = énigme de départ). */
  sampleOrder: number;
  changes: string | null;
  /** Prix de la chasse, en centimes (0 à 50 €) ; absent = gratuite. */
  price?: number;
  /** Repères pratiques (§ 26) ; absents = aucun. */
  practical?: PracticalTag[];
  minAge?: number | null;
  /** Publics visés et cadre (§ 36) ; absents = non précisés. */
  audience?: AudienceTag[];
  setting?: Setting | null;
}

/** Avis d'un joueur sur une chasse jouée, après sa clôture. */
export interface Rating {
  stars: number;
  riddles: number;
  route: number;
  mood: number;
  comment: string | null;
  /** Note de l'organisateur, s'il accepte d'être noté. */
  organizer: number | null;
}

/** Ce qu'un joueur peut noter pour une chasse, et son avis s'il l'a déjà donné. */
export interface RatingState {
  canRate: boolean;
  /** L'organisateur accepte d'être noté. */
  organizerRateable: boolean;
  organizerNickname: string;
  mine: Rating | null;
}

export interface OrganizerProfile {
  id: number;
  nickname: string;
  rateable: boolean;
  /** Moyenne des notes d'organisateur (sur 5), s'il accepte d'être noté. */
  rating: { count: number; stars: number | null } | null;
  entries: CatalogEntry[];
}


/* ---------- Signalements et statistiques d'étape (§ 22) ---------- */

export type ReportCategory = 'closed' | 'works' | 'qr' | 'riddle' | 'danger' | 'other';

/** Un signalement, tel que le voit l'organisateur ou l'auteur. */
export interface StepReport {
  id: number;
  huntId: number;
  stepOrder: number;
  stepTitle: string;
  category: ReportCategory;
  message: string | null;
  nickname: string | null;
  status: 'open' | 'resolved';
  at: string;
  resolvedAt: string | null;
}

/** Dysfonctionnement de l'application signalé par un joueur (§ 54). */
export type AppReportKind = 'broken' | 'slow' | 'display' | 'other';
/** Enregistré, transmis à ff-pilote, ou abandonné après trop d'échecs (reste lisible ici). */
export type AppReportStatus = 'pending' | 'sent' | 'failed';

/** Contexte joint d'office à un signalement de l'application. */
export interface AppReportContext {
  page?: string;
  browser?: string;
  screen?: string;
  online?: boolean;
  lang?: string;
  installed?: boolean;
}

export interface AppReport {
  id: number;
  kind: AppReportKind;
  message: string;
  context: AppReportContext;
  status: AppReportStatus;
  /** Clé du ticket dans ff-pilote, une fois transmis. */
  ticket: string | null;
  at: string;
  /** Pseudo de l'auteur, pour les relecteurs seulement (null : anonyme). */
  nickname?: string | null;
}

/** Signalement encore ouvert, montré aux joueurs sur la fiche du catalogue (sans le message). */
export interface ReportNotice {
  stepOrder: number;
  category: ReportCategory;
  at: string;
}

/** Ce qui se passe à une étape : les équipes qui la cherchent, la trouvent, l'abandonnent, y bloquent. */
export interface StepStats {
  order: number;
  title: string;
  /** Équipes qui ont reçu l'énigme menant à cette étape. */
  teams: number;
  found: number;
  skipped: number;
  /** Jokers pris sur l'énigme qui mène à cette étape. */
  hints: number;
  /** Équipes qui ont pris au moins un joker sur cette énigme (§ 43). */
  hintTeams?: number;
  /** Temps moyen pour la trouver, en minutes (null sans donnée). */
  avgMinutes: number | null;
  /** Équipes restées bloquées sur cette énigme (parties terminées, équipe non arrivée). */
  stuck: number;
}

export interface HuntStats {
  /** Parties comptées (la chasse, ou toutes les parties d'une version du catalogue). */
  plays: number;
  teams: number;
  finished: number;
  steps: StepStats[];
}
