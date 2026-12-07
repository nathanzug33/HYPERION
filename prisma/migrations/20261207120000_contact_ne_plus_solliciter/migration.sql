-- Opt-out de prospection commerciale (agent IA de prospection) — voir le
-- commentaire sur Contact.nePlusSolliciter dans schema.prisma.
ALTER TABLE "Contact" ADD COLUMN "nePlusSolliciter" BOOLEAN NOT NULL DEFAULT false;
