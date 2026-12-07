import { prisma } from "@/lib/prisma";
import { entrepriseVisibilityWhere } from "@/lib/crm-access";
import { SUIVI_COMMERCIAL_TYPE } from "@/lib/constants";

type SessionUser = { id: string; role: string };

export type CibleEligible = {
  contactId: string;
  prenom: string;
  nom: string;
  fonction: string | null;
  email: string;
  entrepriseId: string;
  entrepriseNom: string;
};

/** Remplace les champs de fusion dans un template — jamais envoyé tel quel.
 * {fonction} retombe sur une formule neutre si l'interlocuteur n'en a pas
 * de renseignée, pour ne jamais laisser l'accroche du gabarit en l'état. */
export function personnaliserTexte(template: string, cible: CibleEligible): string {
  return template
    .replaceAll("{prenom}", cible.prenom)
    .replaceAll("{nom}", cible.nom)
    .replaceAll("{entreprise}", cible.entrepriseNom)
    .replaceAll("{fonction}", cible.fonction ?? "votre poste");
}

/** Résout les contacts éligibles à une nouvelle campagne de prospection :
 * email renseigné, pas d'opt-out, jamais prospectés auparavant (une
 * campagne ne cible que du neuf — la relance d'un contact déjà prospecté se
 * fait au cas par cas via preparer_email_prospection, pas en masse), et
 * jamais une société déjà cliente (prospection commerciale, pas pertinente
 * pour un client déjà signé). Visibilité entreprise respectée (BM cloisonné
 * à son propre portefeuille, ADMIN/DIRECTEUR_BU en vue globale).
 */
export async function resolveCiblesEligibles(
  filtre: { secteurCategorie?: string; industrieLabel?: string; fonctionContient?: string },
  user: SessionUser
): Promise<CibleEligible[]> {
  const contacts = await prisma.contact.findMany({
    where: {
      email: { not: null },
      nePlusSolliciter: false,
      fonction: filtre.fonctionContient
        ? { contains: filtre.fonctionContient, mode: "insensitive" }
        : undefined,
      entreprise: {
        AND: [
          entrepriseVisibilityWhere(user),
          { statutCommercial: { not: "CLIENT" } },
          filtre.secteurCategorie ? { secteurCategorie: filtre.secteurCategorie } : {},
          filtre.industrieLabel
            ? { industrie: { label: { contains: filtre.industrieLabel, mode: "insensitive" } } }
            : {},
        ],
      },
      // Jamais prospecté auparavant (tous types de campagne confondus).
      suivis: { none: { type: SUIVI_COMMERCIAL_TYPE.PROSPECTION_ENVOYEE } },
    },
    select: {
      id: true,
      prenom: true,
      nom: true,
      fonction: true,
      email: true,
      entrepriseId: true,
      entreprise: { select: { nom: true } },
    },
    take: 2000,
  });

  return contacts
    .filter((c): c is typeof c & { email: string } => Boolean(c.email))
    .map((c) => ({
      contactId: c.id,
      prenom: c.prenom,
      nom: c.nom,
      fonction: c.fonction,
      email: c.email,
      entrepriseId: c.entrepriseId,
      entrepriseNom: c.entreprise.nom,
    }));
}
