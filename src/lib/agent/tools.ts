import type Anthropic from "@anthropic-ai/sdk";
import { prisma } from "@/lib/prisma";
import { consultantVisibilityWhere } from "@/lib/consultant-access";
import { entrepriseVisibilityWhere } from "@/lib/crm-access";
import { computeRelanceFlags } from "@/lib/relance";
import { extractKeywords, buildCandidateKeywords } from "@/lib/poste-match";
import { resolveCiblesEligibles, personnaliserTexte } from "@/lib/campagne-prospection";
import {
  DISPONIBILITE,
  DISPONIBILITE_LABELS,
  SUIVI_TYPE,
  SUIVI_TYPE_LABELS,
  SUIVI_COMMERCIAL_TYPE,
  SUIVI_COMMERCIAL_TYPE_LABELS,
  type Disponibilite,
  type SuiviType,
  type SuiviCommercialType,
} from "@/lib/constants";

type SessionUser = { id: string; role: string };

// La référence anonyme (IND-xxx) n'a de sens que pour les documents destinés
// aux clients (DC, exports) — en interne, le staff connaît déjà le candidat
// et veut son nom, avec un lien direct vers sa fiche.
function lienCandidat(id: string): string {
  return `/admin/consultants/${id}`;
}

// ---------------------------------------------------------------------------
// Scoring de candidats par mots-clés libres — utilisé à la fois pour la
// recherche directe ("Python AWS data engineer") et pour le sourcing à
// partir d'une fiche de poste collée telle quelle (texte plus long, mêmes
// mots-clés extraits et comparés).
// ---------------------------------------------------------------------------

async function scoreCandidats(
  texte: string | undefined,
  user: SessionUser,
  limite: number,
  filtreSupplementaire?: { disponibiliteImmediate?: boolean; ville?: string }
) {
  const take = Math.min(Math.max(limite, 1), 25);
  const consultants = await prisma.consultant.findMany({
    where: {
      ...consultantVisibilityWhere(user),
      ...(filtreSupplementaire?.disponibiliteImmediate ? { disponibilite: DISPONIBILITE.IMMEDIATE } : {}),
      ...(filtreSupplementaire?.ville
        ? { villeRattachement: { contains: filtreSupplementaire.ville, mode: "insensitive" as const } }
        : {}),
    },
    select: {
      id: true,
      nom: true,
      prenom: true,
      intitulePoste: true,
      disponibilite: true,
      villeRattachement: true,
      rayonKm: true,
      secteurs: { select: { secteur: { select: { label: true } } } },
      expertises: { select: { expertise: { select: { label: true } } } },
      competences: { select: { competence: { select: { label: true } } } },
    },
    take: 400,
  });

  const keywords = texte ? extractKeywords(texte) : [];

  const scored = consultants.map((c) => {
    const competenceLabels = c.competences.map((x) => x.competence.label);
    const candidateKeywords = Array.from(
      new Set([
        ...buildCandidateKeywords({
          intitulePoste: c.intitulePoste,
          secteurLabels: c.secteurs.map((s) => s.secteur.label),
          expertiseLabels: c.expertises.map((e) => e.expertise.label),
        }),
        ...competenceLabels.flatMap(extractKeywords),
      ])
    );
    const motsTrouves =
      keywords.length > 0
        ? keywords.filter((k) => candidateKeywords.some((ck) => ck.includes(k) || k.includes(ck)))
        : [];
    return {
      c,
      competenceLabels,
      score: keywords.length > 0 ? motsTrouves.length : 1,
      motsTrouves,
    };
  });

  const filtres = keywords.length > 0 ? scored.filter((s) => s.score > 0) : scored;
  filtres.sort((a, b) => b.score - a.score);
  const top = filtres.slice(0, take);

  return {
    total_correspondant: filtres.length,
    resultats: top.map(({ c, competenceLabels, score, motsTrouves }) => ({
      id: c.id,
      nom_complet: `${c.prenom} ${c.nom}`,
      lien: lienCandidat(c.id),
      poste: c.intitulePoste,
      disponibilite: c.disponibilite
        ? (DISPONIBILITE_LABELS[c.disponibilite as Disponibilite] ?? c.disponibilite)
        : null,
      ville: c.villeRattachement,
      rayon_km: c.rayonKm,
      competences: competenceLabels.slice(0, 10),
      mots_cles_trouves: motsTrouves,
      score,
    })),
  };
}

async function rechercherCandidats(
  input: { requete?: string; disponibilite_immediate?: boolean; ville?: string; limite?: number },
  user: SessionUser
) {
  return scoreCandidats(input.requete, user, input.limite ?? 10, {
    disponibiliteImmediate: input.disponibilite_immediate,
    ville: input.ville,
  });
}

async function sourcerPourPoste(input: { descriptif_poste: string; limite?: number }, user: SessionUser) {
  return scoreCandidats(input.descriptif_poste, user, input.limite ?? 10);
}

// ---------------------------------------------------------------------------
// Récap RDV / relances
// ---------------------------------------------------------------------------

async function recapRdvAVenir(input: { jours?: number }, user: SessionUser) {
  const jours = Math.min(Math.max(input.jours ?? 14, 1), 60);
  const now = new Date();
  const fin = new Date(now.getTime() + jours * 86400000);

  const [rdvCandidats, rdvCommerciaux] = await Promise.all([
    prisma.suiviCandidat.findMany({
      where: {
        type: { in: [SUIVI_TYPE.RDV, SUIVI_TYPE.RAPPEL] },
        fait: false,
        dateProgrammee: { gte: now, lte: fin },
      },
      orderBy: { dateProgrammee: "asc" },
      include: { consultant: { select: { id: true, prenom: true, nom: true } } },
      take: 50,
    }),
    prisma.suiviCommercial.findMany({
      where: {
        type: { in: [SUIVI_COMMERCIAL_TYPE.RDV, SUIVI_COMMERCIAL_TYPE.RDV_TECHNIQUE, SUIVI_COMMERCIAL_TYPE.RAPPEL] },
        fait: false,
        dateProgrammee: { gte: now, lte: fin },
        entreprise: entrepriseVisibilityWhere(user),
      },
      orderBy: { dateProgrammee: "asc" },
      include: { entreprise: { select: { nom: true } }, contact: { select: { prenom: true, nom: true } } },
      take: 50,
    }),
  ]);

  return {
    periode_jours: jours,
    rdv_candidats: rdvCandidats.map((r) => ({
      type: SUIVI_TYPE_LABELS[r.type as SuiviType] ?? r.type,
      date: r.dateProgrammee,
      candidat: `${r.consultant.prenom} ${r.consultant.nom}`,
      candidat_lien: lienCandidat(r.consultant.id),
      titre: r.titre,
    })),
    rdv_commerciaux: rdvCommerciaux.map((r) => ({
      type: SUIVI_COMMERCIAL_TYPE_LABELS[r.type as SuiviCommercialType] ?? r.type,
      date: r.dateProgrammee,
      entreprise: r.entreprise.nom,
      contact: r.contact ? `${r.contact.prenom} ${r.contact.nom}` : null,
      titre: r.titre,
    })),
  };
}

async function relancesPushSansReponse(user: SessionUser) {
  const propositions = await prisma.suiviCommercial.findMany({
    where: { type: SUIVI_COMMERCIAL_TYPE.PROPOSITION_ENVOYEE, entreprise: entrepriseVisibilityWhere(user) },
    select: {
      id: true,
      contactId: true,
      createdAt: true,
      entreprise: { select: { nom: true } },
      contact: { select: { prenom: true, nom: true } },
      consultant: { select: { id: true, prenom: true, nom: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  const flags = await computeRelanceFlags(
    propositions.map((p) => ({ id: p.id, contactId: p.contactId, createdAt: p.createdAt }))
  );
  const aRelancer = propositions.filter((p) => flags.get(p.id));
  return {
    total: aRelancer.length,
    a_relancer: aRelancer.map((p) => ({
      candidat: p.consultant ? `${p.consultant.prenom} ${p.consultant.nom}` : null,
      candidat_lien: p.consultant ? lienCandidat(p.consultant.id) : null,
      entreprise: p.entreprise.nom,
      contact: p.contact ? `${p.contact.prenom} ${p.contact.nom}` : null,
      jours_depuis_envoi: Math.floor((Date.now() - p.createdAt.getTime()) / 86400000),
    })),
  };
}

async function relancesAppelsSansReponse(user: SessionUser) {
  // Vivier ATS partagé (pas de cloisonnement par référent) — cohérent avec
  // consultantVisibilityWhere ailleurs dans l'appli.
  void user;
  const appels = await prisma.suiviCandidat.findMany({
    where: { type: SUIVI_TYPE.APPEL_SANS_REPONSE },
    select: {
      id: true,
      consultantId: true,
      createdAt: true,
      consultant: { select: { id: true, prenom: true, nom: true, telephone: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  const consultantIds = Array.from(new Set(appels.map((a) => a.consultantId)));
  const latestParConsultant =
    consultantIds.length > 0
      ? await prisma.suiviCandidat.groupBy({
          by: ["consultantId"],
          where: { consultantId: { in: consultantIds } },
          _max: { createdAt: true },
        })
      : [];
  const latestMap = new Map(latestParConsultant.map((l) => [l.consultantId, l._max.createdAt]));
  const now = Date.now();
  const JOURS_MIN = 3;
  const aRelancer = appels.filter((a) => {
    const estDernier = latestMap.get(a.consultantId)?.getTime() === a.createdAt.getTime();
    return estDernier && now - a.createdAt.getTime() > JOURS_MIN * 86400000;
  });
  return {
    total: aRelancer.length,
    a_relancer: aRelancer.map((a) => ({
      candidat: `${a.consultant.prenom} ${a.consultant.nom}`,
      candidat_lien: lienCandidat(a.consultant.id),
      telephone: a.consultant.telephone,
      jours_depuis_appel: Math.floor((now - a.createdAt.getTime()) / 86400000),
    })),
  };
}

// ---------------------------------------------------------------------------
// Push candidat — résolution/validation uniquement, aucun envoi ici (voir
// src/lib/agent/confirm-actions.ts pour l'envoi réel, après confirmation
// explicite de l'utilisateur dans l'interface).
// ---------------------------------------------------------------------------

async function preparerPushCandidat(
  input: { candidat_id?: string; candidat_nom?: string; entreprise_nom: string; contact_nom?: string; message?: string },
  user: SessionUser
) {
  let consultant: { id: string; nom: string; prenom: string; intitulePoste: string | null } | null = null;

  if (input.candidat_id) {
    consultant = await prisma.consultant.findFirst({
      where: { ...consultantVisibilityWhere(user), id: input.candidat_id },
      select: { id: true, nom: true, prenom: true, intitulePoste: true },
    });
    if (!consultant) return { ok: false, erreur: "Candidat introuvable (id invalide)." };
  } else if (input.candidat_nom) {
    const q = input.candidat_nom.toLowerCase();
    const candidats = await prisma.consultant.findMany({
      where: { ...consultantVisibilityWhere(user) },
      select: { id: true, nom: true, prenom: true, intitulePoste: true },
    });
    const matches = candidats.filter((c) => `${c.prenom} ${c.nom}`.toLowerCase().includes(q));
    if (matches.length === 0) {
      return { ok: false, erreur: `Aucun candidat trouvé pour "${input.candidat_nom}".` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        erreur: `Plusieurs candidats correspondent à "${input.candidat_nom}" : ${matches
          .map((m) => `${m.prenom} ${m.nom}`)
          .join(", ")}. Précise lequel (ou utilise l'id d'une recherche précédente).`,
      };
    }
    consultant = matches[0];
  } else {
    return { ok: false, erreur: "candidat_id ou candidat_nom requis." };
  }

  const entreprises = await prisma.entreprise.findMany({
    where: { ...entrepriseVisibilityWhere(user), nom: { contains: input.entreprise_nom, mode: "insensitive" } },
    select: {
      id: true,
      nom: true,
      contacts: { select: { id: true, prenom: true, nom: true, email: true, principal: true } },
    },
  });
  if (entreprises.length === 0) {
    return { ok: false, erreur: `Aucune entreprise trouvée pour "${input.entreprise_nom}".` };
  }
  if (entreprises.length > 1) {
    return {
      ok: false,
      erreur: `Plusieurs entreprises correspondent à "${input.entreprise_nom}" : ${entreprises
        .map((e) => e.nom)
        .join(", ")}. Précise laquelle.`,
    };
  }
  const entreprise = entreprises[0];
  const contactsAvecEmail = entreprise.contacts.filter((c) => c.email);
  if (contactsAvecEmail.length === 0) {
    return { ok: false, erreur: `Aucun interlocuteur avec email chez ${entreprise.nom}.` };
  }

  let contact: (typeof contactsAvecEmail)[number];
  if (input.contact_nom) {
    const q = input.contact_nom.toLowerCase();
    const matches = contactsAvecEmail.filter((c) => `${c.prenom} ${c.nom}`.toLowerCase().includes(q));
    if (matches.length === 0) {
      return { ok: false, erreur: `Aucun interlocuteur nommé "${input.contact_nom}" chez ${entreprise.nom}.` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        erreur: `Plusieurs interlocuteurs correspondent à "${input.contact_nom}" chez ${entreprise.nom} : ${matches
          .map((m) => `${m.prenom} ${m.nom}`)
          .join(", ")}.`,
      };
    }
    contact = matches[0];
  } else if (contactsAvecEmail.length === 1) {
    contact = contactsAvecEmail[0];
  } else {
    const principal = contactsAvecEmail.find((c) => c.principal);
    if (!principal) {
      return {
        ok: false,
        erreur: `Plusieurs interlocuteurs chez ${entreprise.nom} (${contactsAvecEmail
          .map((c) => `${c.prenom} ${c.nom}`)
          .join(", ")}) — précise lequel.`,
      };
    }
    contact = principal;
  }

  return {
    ok: true,
    consultant_id: consultant.id,
    consultant_nom: `${consultant.prenom} ${consultant.nom}`,
    consultant_lien: lienCandidat(consultant.id),
    consultant_poste: consultant.intitulePoste,
    entreprise_id: entreprise.id,
    entreprise_nom: entreprise.nom,
    contact_id: contact.id,
    contact_nom: `${contact.prenom} ${contact.nom}`,
    message: input.message ?? null,
    note: "Proposition prête, en attente de confirmation explicite de l'utilisateur avant tout envoi réel.",
  };
}

// ---------------------------------------------------------------------------
// Email de prospection — résolution/validation + texte déjà rédigé par le
// modèle (objet/corps passés en entrée de l'outil), SANS envoi ici (voir
// confirm-actions.ts pour l'envoi réel, après confirmation explicite de
// l'utilisateur dans l'interface, et l'ajout automatique de la mention de
// désinscription obligatoire).
// ---------------------------------------------------------------------------

async function relancesProspectionSansReponse(user: SessionUser) {
  const envois = await prisma.suiviCommercial.findMany({
    where: { type: SUIVI_COMMERCIAL_TYPE.PROSPECTION_ENVOYEE, entreprise: entrepriseVisibilityWhere(user) },
    select: {
      id: true,
      contactId: true,
      createdAt: true,
      entreprise: { select: { nom: true } },
      contact: { select: { prenom: true, nom: true, nePlusSolliciter: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  const flags = await computeRelanceFlags(
    envois.map((e) => ({ id: e.id, contactId: e.contactId, createdAt: e.createdAt }))
  );
  const aRelancer = envois.filter((e) => flags.get(e.id) && !e.contact?.nePlusSolliciter);
  return {
    total: aRelancer.length,
    a_relancer: aRelancer.map((e) => ({
      entreprise: e.entreprise.nom,
      contact: e.contact ? `${e.contact.prenom} ${e.contact.nom}` : null,
      jours_depuis_envoi: Math.floor((Date.now() - e.createdAt.getTime()) / 86400000),
    })),
  };
}

async function preparerEmailProspection(
  input: { entreprise_nom: string; contact_nom?: string; objet: string; corps: string },
  user: SessionUser
) {
  const entreprises = await prisma.entreprise.findMany({
    where: { ...entrepriseVisibilityWhere(user), nom: { contains: input.entreprise_nom, mode: "insensitive" } },
    select: {
      id: true,
      nom: true,
      contacts: { select: { id: true, prenom: true, nom: true, email: true, principal: true, nePlusSolliciter: true } },
    },
  });
  if (entreprises.length === 0) {
    return { ok: false, erreur: `Aucune entreprise trouvée pour "${input.entreprise_nom}".` };
  }
  if (entreprises.length > 1) {
    return {
      ok: false,
      erreur: `Plusieurs entreprises correspondent à "${input.entreprise_nom}" : ${entreprises
        .map((e) => e.nom)
        .join(", ")}. Précise laquelle.`,
    };
  }
  const entreprise = entreprises[0];
  const contactsEligibles = entreprise.contacts.filter((c) => c.email && !c.nePlusSolliciter);
  if (contactsEligibles.length === 0) {
    const aEteDesinscrit = entreprise.contacts.some((c) => c.nePlusSolliciter);
    return {
      ok: false,
      erreur: aEteDesinscrit
        ? `Le seul interlocuteur chez ${entreprise.nom} a demandé à ne plus être sollicité — impossible de proposer un email de prospection.`
        : `Aucun interlocuteur avec email chez ${entreprise.nom}.`,
    };
  }

  let contact: (typeof contactsEligibles)[number];
  if (input.contact_nom) {
    const q = input.contact_nom.toLowerCase();
    const matches = contactsEligibles.filter((c) => `${c.prenom} ${c.nom}`.toLowerCase().includes(q));
    if (matches.length === 0) {
      return { ok: false, erreur: `Aucun interlocuteur éligible nommé "${input.contact_nom}" chez ${entreprise.nom}.` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        erreur: `Plusieurs interlocuteurs correspondent à "${input.contact_nom}" chez ${entreprise.nom} : ${matches
          .map((m) => `${m.prenom} ${m.nom}`)
          .join(", ")}.`,
      };
    }
    contact = matches[0];
  } else if (contactsEligibles.length === 1) {
    contact = contactsEligibles[0];
  } else {
    const principal = contactsEligibles.find((c) => c.principal);
    if (!principal) {
      return {
        ok: false,
        erreur: `Plusieurs interlocuteurs chez ${entreprise.nom} (${contactsEligibles
          .map((c) => `${c.prenom} ${c.nom}`)
          .join(", ")}) — précise lequel.`,
      };
    }
    contact = principal;
  }

  return {
    ok: true,
    entreprise_id: entreprise.id,
    entreprise_nom: entreprise.nom,
    contact_id: contact.id,
    contact_nom: `${contact.prenom} ${contact.nom}`,
    objet: input.objet,
    corps: input.corps,
    note: "Brouillon prêt, en attente de relecture/modification et de confirmation explicite de l'utilisateur avant tout envoi réel.",
  };
}

// ---------------------------------------------------------------------------
// Campagnes de mailing de masse — analyse de segments, proposition (sans
// rien persister), suivi des campagnes déjà lancées. L'envoi réel (création
// + premier lot, ou lot suivant) n'a lieu que via confirm-actions.ts, après
// confirmation explicite de l'utilisateur.
// ---------------------------------------------------------------------------

async function analyserSegmentsProspection(user: SessionUser) {
  const cibles = await resolveCiblesEligibles({}, user);

  const parSecteur = new Map<string, number>();
  const parFonction = new Map<string, number>();
  for (const c of cibles) {
    // Le secteur n'est pas sur la cible elle-même (voir resolveCiblesEligibles,
    // qui ne le renvoie pas) : on le redérive via un second passage léger.
    const fonctionKey = (c.fonction ?? "Non renseignée").trim();
    parFonction.set(fonctionKey, (parFonction.get(fonctionKey) ?? 0) + 1);
  }
  const entreprises = await prisma.entreprise.findMany({
    where: { id: { in: Array.from(new Set(cibles.map((c) => c.entrepriseId))) } },
    select: { id: true, secteurCategorie: true },
  });
  const secteurParEntreprise = new Map(entreprises.map((e) => [e.id, e.secteurCategorie]));
  for (const c of cibles) {
    const secteur = secteurParEntreprise.get(c.entrepriseId) ?? "Non renseigné";
    parSecteur.set(secteur, (parSecteur.get(secteur) ?? 0) + 1);
  }

  const topFonctions = Array.from(parFonction.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([fonction, total]) => ({ fonction, total }));

  return {
    total_cibles_jamais_prospectees: cibles.length,
    par_secteur: Array.from(parSecteur.entries()).map(([secteur, total]) => ({ secteur, total })),
    top_fonctions: topFonctions,
    note: "Ces contacts n'ont jamais reçu d'email de prospection. Propose des segments (secteur et/ou mot-clé de fonction) à l'utilisateur à partir de ces chiffres, avant de préparer une campagne.",
  };
}

async function proposerCampagneProspection(
  input: {
    nom: string;
    objet: string;
    corps: string;
    secteur_categorie?: string;
    industrie_label?: string;
    fonction_contient?: string;
    taille_lot?: number;
  },
  user: SessionUser
) {
  if (!input.corps.includes("{prenom}")) {
    return {
      ok: false,
      erreur: "Le corps du template doit utiliser au moins {prenom} pour rester personnalisé (aussi disponibles : {nom}, {entreprise}, {fonction}).",
    };
  }
  const cibles = await resolveCiblesEligibles(
    {
      secteurCategorie: input.secteur_categorie,
      industrieLabel: input.industrie_label,
      fonctionContient: input.fonction_contient,
    },
    user
  );
  if (cibles.length === 0) {
    return { ok: false, erreur: "Aucun contact éligible pour ce filtre (déjà prospectés, opt-out, ou filtre trop restrictif)." };
  }

  const exemples = cibles.slice(0, 3).map((c) => ({
    destinataire: `${c.prenom} ${c.nom} (${c.entrepriseNom})`,
    objet: personnaliserTexte(input.objet, c),
    corps: personnaliserTexte(input.corps, c),
  }));

  return {
    ok: true,
    nom: input.nom,
    objet: input.objet,
    corps: input.corps,
    secteur_categorie: input.secteur_categorie ?? null,
    industrie_label: input.industrie_label ?? null,
    fonction_contient: input.fonction_contient ?? null,
    taille_lot: Math.min(Math.max(input.taille_lot ?? 35, 5), 50),
    total_cibles: cibles.length,
    exemples,
    note: "Campagne proposée, rien n'est encore créé ni envoyé — en attente de confirmation explicite de l'utilisateur (le 1er lot partira dès la confirmation).",
  };
}

async function listerCampagnesProspection(user: SessionUser) {
  const campagnes = await prisma.campagneProspection.findMany({
    where: { createdById: user.id },
    orderBy: { createdAt: "desc" },
    include: { cibles: { select: { statut: true } } },
    take: 20,
  });
  return {
    campagnes: campagnes.map((c) => {
      const envoyes = c.cibles.filter((t) => t.statut === "ENVOYE").length;
      const enAttente = c.cibles.filter((t) => t.statut === "EN_ATTENTE").length;
      return {
        id: c.id,
        nom: c.nom,
        statut: c.statut,
        total_cibles: c.cibles.length,
        envoyes,
        en_attente: enAttente,
        taille_lot: c.tailleLot,
      };
    }),
  };
}

async function preparerLotSuivantCampagne(input: { campagne_nom: string }, user: SessionUser) {
  const campagnes = await prisma.campagneProspection.findMany({
    where: { createdById: user.id, nom: { contains: input.campagne_nom, mode: "insensitive" } },
    include: { cibles: { select: { statut: true } } },
  });
  if (campagnes.length === 0) {
    return { ok: false, erreur: `Aucune campagne trouvée pour "${input.campagne_nom}".` };
  }
  if (campagnes.length > 1) {
    return {
      ok: false,
      erreur: `Plusieurs campagnes correspondent à "${input.campagne_nom}" : ${campagnes.map((c) => c.nom).join(", ")}.`,
    };
  }
  const campagne = campagnes[0];
  const enAttente = campagne.cibles.filter((t) => t.statut === "EN_ATTENTE").length;
  if (enAttente === 0) {
    return { ok: false, erreur: `La campagne "${campagne.nom}" n'a plus aucune cible en attente — elle est terminée.` };
  }
  return {
    ok: true,
    campagne_id: campagne.id,
    campagne_nom: campagne.nom,
    taille_lot: campagne.tailleLot,
    lot_a_envoyer: Math.min(campagne.tailleLot, enAttente),
    en_attente_apres: Math.max(enAttente - campagne.tailleLot, 0),
    note: "Lot prêt, en attente de confirmation explicite de l'utilisateur avant tout envoi réel.",
  };
}

// ---------------------------------------------------------------------------
// Déclaration des outils (schéma exposé au modèle) + dispatcher
// ---------------------------------------------------------------------------

export const AGENT_TOOLS: Anthropic.Tool[] = [
  {
    name: "rechercher_candidats",
    description:
      "Cherche des candidats du vivier ATS par mots-clés libres (compétences, techno, intitulé de poste), disponibilité et/ou ville. Utilise cet outil dès qu'on te demande de trouver un ou plusieurs candidats.",
    input_schema: {
      type: "object",
      properties: {
        requete: {
          type: "string",
          description: "Mots-clés libres : compétences, technologies, intitulé de poste (ex. 'Python AWS data engineer')",
        },
        disponibilite_immediate: { type: "boolean", description: "Filtrer uniquement les disponibles immédiatement" },
        ville: { type: "string", description: "Ville de rattachement recherchée" },
        limite: { type: "integer", description: "Nombre maximum de résultats (défaut 10, max 25)" },
      },
    },
  },
  {
    name: "sourcer_candidats_pour_poste",
    description:
      "Prend une fiche de poste collée telle quelle (texte libre, potentiellement long) et source les meilleurs candidats du vivier par recoupement de mots-clés. Utilise cet outil quand l'utilisateur colle une description de poste complète plutôt qu'une simple requête courte.",
    input_schema: {
      type: "object",
      properties: {
        descriptif_poste: { type: "string", description: "Texte complet de la fiche de poste" },
        limite: { type: "integer", description: "Nombre maximum de résultats (défaut 10, max 25)" },
      },
      required: ["descriptif_poste"],
    },
  },
  {
    name: "recap_rdv_a_venir",
    description:
      "Liste les RDV/entretiens/rappels programmés et non faits, côté candidats (ATS) et côté clients (CRM, dans la limite des entreprises visibles par l'utilisateur), sur une fenêtre de jours donnée.",
    input_schema: {
      type: "object",
      properties: {
        jours: { type: "integer", description: "Nombre de jours à venir à couvrir (défaut 14, max 60)" },
      },
    },
  },
  {
    name: "relances_push_sans_reponse",
    description:
      "Liste les propositions de candidats (push) envoyées à des contacts clients depuis plus de 7 jours sans aucun suivi enregistré depuis — donc à relancer.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "relances_appels_sans_reponse",
    description:
      "Liste les candidats dont le dernier événement enregistré est un appel resté sans réponse depuis plus de quelques jours — donc à rappeler.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "preparer_push_candidat",
    description:
      "Résout et valide une proposition de push d'un candidat vers un interlocuteur d'une entreprise cliente, SANS envoyer quoi que ce soit. Utilise cet outil quand l'utilisateur demande de pousser/proposer un candidat à un client précis. L'envoi réel n'a lieu que si l'utilisateur confirme ensuite explicitement via le bouton affiché dans l'interface.",
    input_schema: {
      type: "object",
      properties: {
        candidat_id: {
          type: "string",
          description:
            "Id du candidat (champ 'id' renvoyé par une recherche précédente) — à privilégier si disponible, c'est exact.",
        },
        candidat_nom: {
          type: "string",
          description: "Nom (ou prénom + nom) du candidat, si son id n'est pas connu",
        },
        entreprise_nom: { type: "string", description: "Nom (ou fragment du nom) de l'entreprise cliente" },
        contact_nom: {
          type: "string",
          description: "Nom de l'interlocuteur visé, si précisé par l'utilisateur ou si l'entreprise en a plusieurs",
        },
        message: { type: "string", description: "Message d'accompagnement optionnel pour l'email de proposition" },
      },
      required: ["entreprise_nom"],
    },
  },
  {
    name: "relances_prospection_sans_reponse",
    description:
      "Liste les emails de prospection envoyés depuis plus de 7 jours sans aucun suivi enregistré depuis — donc à relancer. Exclut automatiquement les contacts ayant demandé à ne plus être sollicités.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "preparer_email_prospection",
    description:
      "Rédige et résout un email de prospection commerciale vers un interlocuteur d'une entreprise cliente, SANS rien envoyer. Toi (le modèle) rédiges l'objet et le corps du mail, personnalisés (secteur, poste de l'interlocuteur, besoin connu le cas échéant) — reste factuel et professionnel, pas d'affirmation inventée sur l'entreprise. N'ajoute PAS de mention de désinscription toi-même, elle est ajoutée automatiquement avant l'envoi. L'envoi réel n'a lieu que si l'utilisateur relit, modifie si besoin, et confirme explicitement via l'interface — après cet outil, dis que le brouillon est prêt pour relecture, ne dis jamais \"c'est envoyé\".",
    input_schema: {
      type: "object",
      properties: {
        entreprise_nom: { type: "string", description: "Nom (ou fragment du nom) de l'entreprise cliente visée" },
        contact_nom: {
          type: "string",
          description: "Nom de l'interlocuteur visé, si précisé par l'utilisateur ou si l'entreprise en a plusieurs",
        },
        objet: { type: "string", description: "Objet de l'email, rédigé par toi" },
        corps: {
          type: "string",
          description:
            "Corps de l'email en texte brut (paragraphes séparés par des sauts de ligne), rédigé par toi — sans salutation finale ni signature, ajoutées automatiquement à l'envoi.",
        },
      },
      required: ["entreprise_nom", "objet", "corps"],
    },
  },
  {
    name: "analyser_segments_prospection",
    description:
      "Analyse le CRM pour repérer des opportunités de campagne de mailing de masse : regroupe les contacts jamais prospectés (email renseigné, pas d'opt-out, entreprise pas déjà cliente) par secteur (INDUSTRIE/DIGITAL) et par fonction. Utilise cet outil quand l'utilisateur demande des idées/suggestions de campagne, avant de proposer un segment précis.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "proposer_campagne_prospection",
    description:
      "Prépare une campagne de mailing de masse sur un segment de contacts CRM jamais prospectés, SANS rien créer ni envoyer. Toi (le modèle) rédiges un objet et un corps de template personnalisé par fusion — utilise impérativement {prenom} (et {nom}/{entreprise}/{fonction} si utile) plutôt qu'un texte figé, puisque le même template sert à tous les destinataires du segment. Reste factuel, professionnel, adapté à la fonction/au secteur ciblé. N'ajoute PAS de mention de désinscription toi-même, elle est ajoutée automatiquement à l'envoi. Rien n'est envoyé tant que l'utilisateur n'a pas confirmé explicitement dans l'interface (le premier lot part à ce moment-là) — dis que la campagne est prête à valider, jamais \"c'est envoyé\" ou \"la campagne tourne\".",
    input_schema: {
      type: "object",
      properties: {
        nom: { type: "string", description: "Nom court de la campagne (ex. 'DSI industrie - novembre')" },
        objet: { type: "string", description: "Objet de l'email, rédigé par toi, peut utiliser {prenom}/{entreprise}" },
        corps: {
          type: "string",
          description:
            "Corps en texte brut (paragraphes séparés par des sauts de ligne), avec au moins {prenom} — sans salutation finale ni signature, ajoutées automatiquement à l'envoi.",
        },
        secteur_categorie: { type: "string", description: "Filtre optionnel : 'INDUSTRIE' ou 'DIGITAL'" },
        industrie_label: { type: "string", description: "Filtre optionnel : sous-secteur (ex. 'Aéronautique')" },
        fonction_contient: {
          type: "string",
          description: "Filtre optionnel : mot-clé de fonction (ex. 'DSI', 'qualité', 'ingénierie')",
        },
        taille_lot: { type: "integer", description: "Taille d'un lot d'envoi (défaut 35, max 50)" },
      },
      required: ["nom", "objet", "corps"],
    },
  },
  {
    name: "lister_campagnes_prospection",
    description:
      "Liste les campagnes de mailing de masse déjà créées par l'utilisateur, avec leur statut et leur progression (envoyés / en attente). Utilise cet outil quand l'utilisateur demande où en sont ses campagnes.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "preparer_lot_suivant_campagne",
    description:
      "Prépare l'envoi du prochain lot d'une campagne déjà créée, SANS rien envoyer. Utilise cet outil quand l'utilisateur demande d'envoyer la suite d'une campagne en cours.",
    input_schema: {
      type: "object",
      properties: {
        campagne_nom: { type: "string", description: "Nom (ou fragment du nom) de la campagne" },
      },
      required: ["campagne_nom"],
    },
  },
];

export async function executeAgentTool(name: string, input: unknown, user: SessionUser): Promise<unknown> {
  const params = (input ?? {}) as Record<string, unknown>;
  switch (name) {
    case "rechercher_candidats":
      return rechercherCandidats(
        {
          requete: typeof params.requete === "string" ? params.requete : undefined,
          disponibilite_immediate: Boolean(params.disponibilite_immediate),
          ville: typeof params.ville === "string" ? params.ville : undefined,
          limite: typeof params.limite === "number" ? params.limite : undefined,
        },
        user
      );
    case "sourcer_candidats_pour_poste":
      if (typeof params.descriptif_poste !== "string" || !params.descriptif_poste.trim()) {
        return { ok: false, erreur: "descriptif_poste manquant." };
      }
      return sourcerPourPoste(
        {
          descriptif_poste: params.descriptif_poste,
          limite: typeof params.limite === "number" ? params.limite : undefined,
        },
        user
      );
    case "recap_rdv_a_venir":
      return recapRdvAVenir({ jours: typeof params.jours === "number" ? params.jours : undefined }, user);
    case "relances_push_sans_reponse":
      return relancesPushSansReponse(user);
    case "relances_appels_sans_reponse":
      return relancesAppelsSansReponse(user);
    case "preparer_push_candidat":
      if (typeof params.entreprise_nom !== "string") {
        return { ok: false, erreur: "entreprise_nom requis." };
      }
      return preparerPushCandidat(
        {
          candidat_id: typeof params.candidat_id === "string" ? params.candidat_id : undefined,
          candidat_nom: typeof params.candidat_nom === "string" ? params.candidat_nom : undefined,
          entreprise_nom: params.entreprise_nom,
          contact_nom: typeof params.contact_nom === "string" ? params.contact_nom : undefined,
          message: typeof params.message === "string" ? params.message : undefined,
        },
        user
      );
    case "relances_prospection_sans_reponse":
      return relancesProspectionSansReponse(user);
    case "preparer_email_prospection":
      if (typeof params.entreprise_nom !== "string") {
        return { ok: false, erreur: "entreprise_nom requis." };
      }
      if (typeof params.objet !== "string" || typeof params.corps !== "string") {
        return { ok: false, erreur: "objet et corps requis." };
      }
      return preparerEmailProspection(
        {
          entreprise_nom: params.entreprise_nom,
          contact_nom: typeof params.contact_nom === "string" ? params.contact_nom : undefined,
          objet: params.objet,
          corps: params.corps,
        },
        user
      );
    case "analyser_segments_prospection":
      return analyserSegmentsProspection(user);
    case "proposer_campagne_prospection":
      if (typeof params.nom !== "string" || typeof params.objet !== "string" || typeof params.corps !== "string") {
        return { ok: false, erreur: "nom, objet et corps requis." };
      }
      return proposerCampagneProspection(
        {
          nom: params.nom,
          objet: params.objet,
          corps: params.corps,
          secteur_categorie: typeof params.secteur_categorie === "string" ? params.secteur_categorie : undefined,
          industrie_label: typeof params.industrie_label === "string" ? params.industrie_label : undefined,
          fonction_contient: typeof params.fonction_contient === "string" ? params.fonction_contient : undefined,
          taille_lot: typeof params.taille_lot === "number" ? params.taille_lot : undefined,
        },
        user
      );
    case "lister_campagnes_prospection":
      return listerCampagnesProspection(user);
    case "preparer_lot_suivant_campagne":
      if (typeof params.campagne_nom !== "string") {
        return { ok: false, erreur: "campagne_nom requis." };
      }
      return preparerLotSuivantCampagne({ campagne_nom: params.campagne_nom }, user);
    default:
      return { ok: false, erreur: `Outil inconnu : ${name}.` };
  }
}
