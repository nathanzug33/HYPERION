"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireStaff } from "@/lib/guards";
import { canAccessEntreprise } from "@/lib/crm-access";
import { getValidAccessToken } from "@/lib/google-oauth";
import { sendGmailMessage } from "@/lib/google-gmail";
import { DISPONIBILITE_LABELS, SUIVI_COMMERCIAL_TYPE, type Disponibilite } from "@/lib/constants";
import { buildDcForConsultant, resolveSenderInfo, sendPushEmailAndLog } from "@/lib/push-core";
import { competencesKeywords, formatLocalisation } from "@/lib/push-format";
import { personnaliserTexte, resolveCiblesEligibles, type CibleEligible } from "@/lib/campagne-prospection";

/** Formule d'appel calculée à partir de la civilité réelle du contact,
 * jamais laissée au modèle (qui utilisait le prénom, trop familier pour un
 * prospect inconnu) : "Bonjour M./Mme Nom," ou "Bonjour," si la civilité
 * n'est pas renseignée. */
function buildGreeting(civilite: string | null | undefined, nom: string): string {
  if (civilite === "M") return `Bonjour M. ${nom},`;
  if (civilite === "MME") return `Bonjour Mme ${nom},`;
  return "Bonjour,";
}

/** Construit le corps HTML d'un email de prospection : formule d'appel +
 * signature + mention de désinscription obligatoire, toutes ajoutées ici
 * (jamais laissées à la charge du modèle ni d'une saisie manuelle) — voir
 * confirmAgentProspectionEmailAction. */
function buildProspectionEmailHtml(
  corps: string,
  contact: { civilite: string | null; nom: string },
  sender: { name: string; poste: string | null; email: string; telephone: string | null }
): string {
  const corpsHtml = corps
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`)
    .join("");
  const signatureLigne = [sender.poste, sender.telephone].filter(Boolean).join(" · ");
  return `<p>${buildGreeting(contact.civilite, contact.nom)}</p>
    ${corpsHtml}
    <p>Cordialement,<br/>${sender.name}${signatureLigne ? `<br/>${signatureLigne}` : ""}${
      sender.email ? `<br/>${sender.email}` : ""
    }</p>
    <p style="font-size:11px;color:#888;margin-top:24px;">Hyperion Group vous contacte dans le cadre d'une prospection commerciale B2B. Pour ne plus recevoir de sollicitation de notre part, répondez simplement "STOP" à cet email.</p>`;
}

/** Exécute réellement l'envoi d'une proposition préparée par l'agent IA
 * (outil preparer_push_candidat) — appelé uniquement après confirmation
 * explicite de l'utilisateur dans le chat, jamais par le modèle lui-même.
 * Réutilise exactement le même cœur d'envoi que les formulaires de push
 * classiques (src/lib/push-core.ts). */
export async function confirmAgentPushAction(params: {
  consultantId: string;
  entrepriseId: string;
  contactId: string;
  message: string | null;
}): Promise<{ ok: boolean; erreur?: string }> {
  const session = await requireStaff();

  const entreprise = await prisma.entreprise.findUnique({ where: { id: params.entrepriseId } });
  if (!entreprise || !canAccessEntreprise(session.user, entreprise)) {
    return { ok: false, erreur: "Entreprise introuvable ou inaccessible." };
  }
  const contact = await prisma.contact.findUnique({ where: { id: params.contactId } });
  if (!contact || contact.entrepriseId !== params.entrepriseId || !contact.email) {
    return { ok: false, erreur: "Interlocuteur introuvable ou sans email." };
  }
  const dc = await buildDcForConsultant(params.consultantId);
  if (!dc) return { ok: false, erreur: "Candidat introuvable." };

  const [googleAccessToken, sender] = await Promise.all([
    getValidAccessToken(session.user.id),
    resolveSenderInfo(session.user.id),
  ]);

  const dispoCode = dc.consultant.disponibilite;
  const ok = await sendPushEmailAndLog({
    consultant: dc.consultant,
    docxBuffer: dc.docxBuffer,
    docxFilename: dc.docxFilename,
    entrepriseId: params.entrepriseId,
    contact,
    disponibilite: dispoCode ? (DISPONIBILITE_LABELS[dispoCode as Disponibilite] ?? null) : null,
    localisation: formatLocalisation(dc.consultant.villeRattachement, dc.consultant.rayonKm),
    competences: competencesKeywords(dc.consultant.competences),
    message: params.message,
    bmUserId: session.user.id,
    sender,
    googleAccessToken,
  });

  if (!ok) return { ok: false, erreur: "Échec de l'envoi (email manquant ou erreur technique)." };

  revalidatePath(`/admin/consultants/${params.consultantId}`);
  revalidatePath(`/admin/crm/${params.entrepriseId}`);
  revalidatePath(`/admin/crm/${params.entrepriseId}/contacts/${params.contactId}`);
  revalidatePath("/admin/crm/activites");

  return { ok: true };
}

/** Envoie l'email de prospection préparé par l'agent IA (outil
 * preparer_email_prospection) — appelé uniquement après confirmation
 * explicite (et relecture/modification possible) de l'utilisateur dans le
 * chat. La mention de désinscription est ajoutée ici, systématiquement,
 * jamais laissée à la charge du modèle (CPCE art. L34-5 : obligatoire sur
 * toute prospection commerciale par email). */
export async function confirmAgentProspectionEmailAction(params: {
  entrepriseId: string;
  contactId: string;
  objet: string;
  corps: string;
}): Promise<{ ok: boolean; erreur?: string }> {
  const session = await requireStaff();

  const entreprise = await prisma.entreprise.findUnique({ where: { id: params.entrepriseId } });
  if (!entreprise || !canAccessEntreprise(session.user, entreprise)) {
    return { ok: false, erreur: "Entreprise introuvable ou inaccessible." };
  }
  const contact = await prisma.contact.findUnique({ where: { id: params.contactId } });
  if (!contact || contact.entrepriseId !== params.entrepriseId || !contact.email) {
    return { ok: false, erreur: "Interlocuteur introuvable ou sans email." };
  }
  // Re-vérifié ici (pas seulement à la préparation par l'outil) : l'opt-out
  // a pu être coché entre temps.
  if (contact.nePlusSolliciter) {
    return { ok: false, erreur: "Cet interlocuteur a demandé à ne plus être sollicité." };
  }

  const [googleAccessToken, sender] = await Promise.all([
    getValidAccessToken(session.user.id),
    resolveSenderInfo(session.user.id),
  ]);
  if (!googleAccessToken) {
    return { ok: false, erreur: "Compte Google non connecté — voir /admin/profil." };
  }

  const sent = await sendGmailMessage(googleAccessToken, {
    to: contact.email,
    subject: params.objet,
    bodyHtml: buildProspectionEmailHtml(params.corps, contact, sender),
  });
  if (!sent) return { ok: false, erreur: "Échec de l'envoi (erreur technique Gmail)." };

  await prisma.suiviCommercial.create({
    data: {
      entrepriseId: params.entrepriseId,
      contactId: params.contactId,
      type: SUIVI_COMMERCIAL_TYPE.PROSPECTION_ENVOYEE,
      titre: params.objet,
      notes: params.corps,
      fait: true,
      createdById: session.user.id,
    },
  });

  revalidatePath(`/admin/crm/${params.entrepriseId}`);
  revalidatePath(`/admin/crm/${params.entrepriseId}/contacts/${params.contactId}`);
  revalidatePath("/admin/crm/activites");

  return { ok: true };
}

/** Envoie le prochain lot EN_ATTENTE d'une campagne déjà créée — réutilisée
 * à la fois pour le premier lot (juste après création) et les suivants.
 * Chaque cible est re-vérifiée (opt-out, email) au moment même de l'envoi,
 * pas seulement à la création de la campagne ni à sa proposition. */
async function envoyerLotCampagne(
  campagneId: string,
  session: Awaited<ReturnType<typeof requireStaff>>
): Promise<{ ok: boolean; erreur?: string; envoyes?: number; echecs?: number; restants?: number }> {
  const campagne = await prisma.campagneProspection.findUnique({ where: { id: campagneId } });
  if (!campagne || campagne.createdById !== session.user.id) {
    return { ok: false, erreur: "Campagne introuvable." };
  }
  if (campagne.statut === "TERMINEE" || campagne.statut === "ANNULEE") {
    return { ok: false, erreur: `Cette campagne est déjà ${campagne.statut === "TERMINEE" ? "terminée" : "annulée"}.` };
  }

  const lot = await prisma.campagneProspectionCible.findMany({
    where: { campagneId, statut: "EN_ATTENTE" },
    take: campagne.tailleLot,
    include: { contact: { include: { entreprise: { select: { nom: true } } } } },
  });
  if (lot.length === 0) {
    await prisma.campagneProspection.update({ where: { id: campagneId }, data: { statut: "TERMINEE" } });
    return { ok: false, erreur: "Plus aucune cible en attente — campagne déjà terminée." };
  }

  const [googleAccessToken, sender] = await Promise.all([
    getValidAccessToken(session.user.id),
    resolveSenderInfo(session.user.id),
  ]);
  if (!googleAccessToken) {
    return { ok: false, erreur: "Compte Google non connecté — voir /admin/profil." };
  }

  let envoyes = 0;
  let echecs = 0;
  for (const cible of lot) {
    if (!cible.contact.email || cible.contact.nePlusSolliciter) {
      await prisma.campagneProspectionCible.update({
        where: { id: cible.id },
        data: { statut: "EXCLU", erreur: "Opt-out ou email manquant au moment de l'envoi." },
      });
      echecs++;
      continue;
    }
    const cibleEligible: CibleEligible = {
      contactId: cible.contactId,
      prenom: cible.contact.prenom,
      nom: cible.contact.nom,
      fonction: cible.contact.fonction,
      email: cible.contact.email,
      entrepriseId: cible.contact.entrepriseId,
      entrepriseNom: cible.contact.entreprise.nom,
    };
    const objet = personnaliserTexte(campagne.objet, cibleEligible);
    const corps = personnaliserTexte(campagne.corps, cibleEligible);

    const sent = await sendGmailMessage(googleAccessToken, {
      to: cibleEligible.email,
      subject: objet,
      bodyHtml: buildProspectionEmailHtml(corps, cible.contact, sender),
    });

    if (sent) {
      await prisma.$transaction([
        prisma.campagneProspectionCible.update({
          where: { id: cible.id },
          data: { statut: "ENVOYE", envoyeLe: new Date() },
        }),
        prisma.suiviCommercial.create({
          data: {
            entrepriseId: cibleEligible.entrepriseId,
            contactId: cibleEligible.contactId,
            type: SUIVI_COMMERCIAL_TYPE.PROSPECTION_ENVOYEE,
            titre: objet,
            notes: corps,
            fait: true,
            createdById: session.user.id,
          },
        }),
      ]);
      envoyes++;
    } else {
      await prisma.campagneProspectionCible.update({
        where: { id: cible.id },
        data: { statut: "ECHEC", erreur: "Échec technique Gmail." },
      });
      echecs++;
    }
  }

  const restants = await prisma.campagneProspectionCible.count({
    where: { campagneId, statut: "EN_ATTENTE" },
  });
  await prisma.campagneProspection.update({
    where: { id: campagneId },
    data: { statut: restants === 0 ? "TERMINEE" : "EN_COURS" },
  });

  revalidatePath("/admin/crm/activites");

  return { ok: true, envoyes, echecs, restants };
}

/** Crée réellement la campagne (fige la liste des cibles éligibles au
 * moment de la confirmation — re-résolue ici, pas réutilisée depuis la
 * proposition de l'outil, pour rester à jour) et envoie immédiatement son
 * premier lot — appelé uniquement après confirmation explicite de
 * l'utilisateur dans le chat (outil proposer_campagne_prospection). */
export async function confirmLancerCampagneProspectionAction(params: {
  nom: string;
  objet: string;
  corps: string;
  secteurCategorie?: string;
  industrieLabel?: string;
  fonctionContient?: string;
  tailleLot: number;
}): Promise<{
  ok: boolean;
  erreur?: string;
  campagneId?: string;
  envoyes?: number;
  echecs?: number;
  restants?: number;
}> {
  const session = await requireStaff();

  const cibles = await resolveCiblesEligibles(
    {
      secteurCategorie: params.secteurCategorie,
      industrieLabel: params.industrieLabel,
      fonctionContient: params.fonctionContient,
    },
    session.user
  );
  if (cibles.length === 0) {
    return { ok: false, erreur: "Aucun contact éligible pour ce filtre au moment de la confirmation." };
  }

  const campagne = await prisma.campagneProspection.create({
    data: {
      nom: params.nom,
      objet: params.objet,
      corps: params.corps,
      tailleLot: Math.min(Math.max(params.tailleLot, 5), 50),
      createdById: session.user.id,
      cibles: { create: cibles.map((c) => ({ contactId: c.contactId })) },
    },
  });

  const resultat = await envoyerLotCampagne(campagne.id, session);
  return { ...resultat, campagneId: campagne.id };
}

/** Envoie le prochain lot d'une campagne déjà en cours — appelé uniquement
 * après confirmation explicite de l'utilisateur (outil
 * preparer_lot_suivant_campagne). */
export async function confirmEnvoyerLotCampagneAction(params: {
  campagneId: string;
}): Promise<{ ok: boolean; erreur?: string; envoyes?: number; echecs?: number; restants?: number }> {
  const session = await requireStaff();
  return envoyerLotCampagne(params.campagneId, session);
}
