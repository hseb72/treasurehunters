/** Configuration lue dans l'environnement (voir .env.example). */
export const config = {
  port: Number(process.env['PORT'] ?? 3000),
  host: process.env['HOST'] ?? '0.0.0.0',
  databaseUrl: process.env['DATABASE_URL'] ?? 'postgres://th:th@localhost:5432/treasurehunters',
  corsOrigin: (process.env['CORS_ORIGIN'] ?? 'http://localhost:4200').split(',').map((s) => s.trim()),
  sessionDays: Number(process.env['SESSION_DAYS'] ?? 30),
  /**
   * Mandataires de confiance devant l'API, pour l'adresse des visiteurs (quota du guide, limites
   * de débit) : un nombre de sauts (« 2 » : ingress puis Kong) ou une liste d'adresses/CIDR. Par
   * défaut tous, ce qui laisse un client choisir son adresse par X-Forwarded-For.
   */
  trustProxy: trustProxyOf(process.env['TRUST_PROXY']),
  /** Fréquence de vérification des départs et clôtures automatiques. */
  schedulerMs: 30_000,
  /** Génération de chasses (§ 11) : désactivée sans clé d'API Anthropic. */
  anthropicApiKey: process.env['ANTHROPIC_API_KEY'] || null,
  /** Workspace à utiliser, exigé par l'API quand la clé n'est rattachée à aucun workspace. */
  anthropicWorkspaceId: process.env['ANTHROPIC_WORKSPACE_ID']?.trim() || null,
  generatorModel: process.env['GENERATOR_MODEL'] ?? 'claude-opus-5',
  /** Guide (§ 46) : un modèle rapide suffit pour extraire des critères. */
  guideModel: process.env['GUIDE_MODEL'] ?? 'claude-sonnet-5',
  /**
   * Surveillance de l'IA (§ 53) : sonde horaire sur un petit modèle (le crédit vaut pour toute
   * l'organisation) et alerte Slack par webhook entrant, désactivée sans URL (Secret Kubernetes).
   */
  aiProbeModel: process.env['AI_PROBE_MODEL'] ?? 'claude-haiku-5-5',
  slackAlertWebhookUrl: process.env['SLACK_ALERT_WEBHOOK_URL']?.trim() || null,
  generatorEffort: (process.env['GENERATOR_EFFORT'] ?? 'medium') as 'low' | 'medium' | 'high',
  /** Générations autorisées par joueur sur 24 heures glissantes. */
  generationDailyQuota: Number(process.env['GENERATION_DAILY_QUOTA'] ?? 5),
  /**
   * Preuve par photo (§ 12) : stockage S3 (MinIO mutualisé). Désactivée si l'un manque.
   * La région n'importe pas à MinIO mais entre dans la signature.
   */
  photoStore: {
    endpoint: process.env['PHOTO_S3_ENDPOINT'] || null,
    bucket: process.env['PHOTO_S3_BUCKET'] || null,
    accessKey: process.env['PHOTO_S3_ACCESS_KEY'] || null,
    secretKey: process.env['PHOTO_S3_SECRET_KEY'] || null,
    region: process.env['PHOTO_S3_REGION'] ?? 'us-east-1',
  },
  /** Les photos des équipes sont effacées ce nombre de jours après la clôture de la chasse. */
  photoRetentionDays: Number(process.env['PHOTO_RETENTION_DAYS'] ?? 30),
  /**
   * Paiement (§ 20) : Stripe Checkout et Connect. Désactivé (acquisition offerte) sans clé
   * secrète ET secret de webhook. Les clés ne se versionnent jamais : Secret Kubernetes.
   */
  stripe: {
    secretKey: process.env['STRIPE_SECRET_KEY']?.trim() || null,
    webhookSecret: process.env['STRIPE_WEBHOOK_SECRET']?.trim() || null,
    /** Part de la plateforme sur les ventes des créateurs et auteurs, en pourcentage. */
    commissionPercent: Number(process.env['STRIPE_COMMISSION_PERCENT'] ?? 20),
  },
  /** Adresse publique du front : retours du paiement et de l'inscription des vendeurs. */
  appUrl: (process.env['APP_URL'] ?? process.env['CORS_ORIGIN']?.split(',')[0] ?? 'http://localhost:4200').trim().replace(/\/$/, ''),
  /**
   * ff-pilote (§ 54) : les signalements de l'application y ouvrent un ticket à qualifier. Sans
   * jeton (Secret Kubernetes, jamais versionné), ils restent dans SecretTracks.
   */
  ffPilote: {
    url: process.env['FF_PILOTE_URL']?.trim() || null,
    token: process.env['FF_PILOTE_INTAKE_TOKEN']?.trim() || null,
  },
  /** Identification exigée par les services OpenStreetMap (Nominatim, Overpass). */
  /** Google Safe Browsing (facultatif) : vérifie les liens de photos collés par les organisateurs (§ 47). */
  safeBrowsingKey: process.env['SAFE_BROWSING_API_KEY']?.trim() || null,
  /** Photos libres des parcours générés (§ 47). */
  commonsApiUrl: process.env['COMMONS_API_URL'] ?? 'https://commons.wikimedia.org/w/api.php',
  wikidataApiUrl: process.env['WIKIDATA_API_URL'] ?? 'https://www.wikidata.org/w/api.php',
  osmUserAgent: process.env['OSM_USER_AGENT'] ?? 'TreasureHunters/1.0 (+https://secret-tracks.crealcs.com)',
  nominatimUrl: process.env['NOMINATIM_URL'] ?? 'https://nominatim.openstreetmap.org',
  /** Instances Overpass publiques, essayées tour à tour (séparées par des virgules). */
  overpassUrls: (
    process.env['OVERPASS_URLS'] ??
    [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
    ].join(',')
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};

export function trustProxyOf(v: string | undefined): boolean | string[] | ((addr: string, hop: number) => boolean) {
  const t = v?.trim();
  if (!t || t === 'true') return true;
  // n sauts : les n derniers mandataires sont crus, l'adresse vient d'avant eux.
  if (/^\d+$/.test(t)) {
    const hops = Number(t);
    return (_addr, hop) => hop < hops;
  }
  return t.split(',').map((x) => x.trim()).filter(Boolean);
}
