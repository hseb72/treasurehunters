-- Signalements d'un dysfonctionnement de l'application (docs/conception.md § 54). À ne pas
-- confondre avec th_reports (§ 22, problème dans une chasse, adressé à son créateur) : ceux-ci
-- visent l'application et sont transmis à ff-pilote quand il est configuré. Enregistrés ici
-- d'abord, envoyés ensuite avec reprise : ff-pilote indisponible ne fait rien perdre.
CREATE TABLE th_app_reports (
  apr_id           integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  apr_hunter_htr   integer      REFERENCES th_hunters (htr_id) ON DELETE SET NULL,
  apr_kind         varchar(8)   NOT NULL CHECK (apr_kind IN ('broken', 'slow', 'display', 'other')),
  apr_message      varchar(2000) NOT NULL CHECK (length(btrim(apr_message)) > 0),
  apr_context      jsonb        NOT NULL DEFAULT '{}'::jsonb,
  apr_status       varchar(8)   NOT NULL DEFAULT 'pending' CHECK (apr_status IN ('pending', 'sent', 'failed')),
  apr_attempts     integer      NOT NULL DEFAULT 0 CHECK (apr_attempts >= 0),
  apr_next_attempt timestamptz  NOT NULL DEFAULT now(),
  apr_last_error   varchar(300),
  -- Clé du ticket ouvert dans ff-pilote (« TRH-12 »), une fois transmis.
  apr_ticket       varchar(40),
  apr_sent         timestamptz,
  apr_creation     timestamptz  NOT NULL DEFAULT now(),
  CHECK ((apr_status = 'sent') = (apr_ticket IS NOT NULL AND apr_sent IS NOT NULL))
);
CREATE INDEX fk_apr_htr_1 ON th_app_reports (apr_hunter_htr);
CREATE INDEX ix_apr_pending ON th_app_reports (apr_next_attempt) WHERE apr_status = 'pending';
