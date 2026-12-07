-- Campagnes de mailing de masse de prospection — voir le commentaire sur
-- CampagneProspection / CampagneProspectionCible dans schema.prisma.

CREATE TABLE "CampagneProspection" (
    "id" TEXT NOT NULL,
    "nom" TEXT NOT NULL,
    "objet" TEXT NOT NULL,
    "corps" TEXT NOT NULL,
    "statut" TEXT NOT NULL DEFAULT 'BROUILLON',
    "tailleLot" INTEGER NOT NULL DEFAULT 35,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CampagneProspection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CampagneProspectionCible" (
    "id" TEXT NOT NULL,
    "campagneId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "statut" TEXT NOT NULL DEFAULT 'EN_ATTENTE',
    "envoyeLe" TIMESTAMP(3),
    "erreur" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampagneProspectionCible_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CampagneProspection_createdById_idx" ON "CampagneProspection"("createdById");

CREATE UNIQUE INDEX "CampagneProspectionCible_campagneId_contactId_key" ON "CampagneProspectionCible"("campagneId", "contactId");
CREATE INDEX "CampagneProspectionCible_campagneId_idx" ON "CampagneProspectionCible"("campagneId");
CREATE INDEX "CampagneProspectionCible_contactId_idx" ON "CampagneProspectionCible"("contactId");

ALTER TABLE "CampagneProspection" ADD CONSTRAINT "CampagneProspection_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampagneProspectionCible" ADD CONSTRAINT "CampagneProspectionCible_campagneId_fkey" FOREIGN KEY ("campagneId") REFERENCES "CampagneProspection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampagneProspectionCible" ADD CONSTRAINT "CampagneProspectionCible_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Même alerte Supabase que le reste du schéma (rls_disabled_in_public) :
-- RLS activée sans policy, refus par défaut pour anon/authenticated — seul
-- Prisma (rôle propriétaire, DATABASE_URL) accède à ces tables.
ALTER TABLE "CampagneProspection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampagneProspectionCible" ENABLE ROW LEVEL SECURITY;
