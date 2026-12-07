"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireStaff, requireAdmin, requireAdminOrDirecteur } from "@/lib/guards";
import {
  STATUT_ENTREPRISE_LABELS,
  SUIVI_COMMERCIAL_TYPE,
  SECTEUR_CATEGORIE,
  CIVILITE,
  canReassignReferent,
} from "@/lib/constants";
import { canAccessEntreprise } from "@/lib/crm-access";
import { findContactDuplicates } from "@/lib/duplicate-detection";

function getMulti(formData: FormData, key: string): string[] {
  return formData.getAll(key).map(String).filter(Boolean);
}

/** Le sous-secteur (industrieId) n'a de sens que si la catégorie est "Industrie". */
function getSecteurActivite(formData: FormData): {
  secteurCategorie: string | null;
  industrieId: string | null;
} {
  const secteurCategorie = String(formData.get("secteurCategorie") ?? "") || null;
  const industrieId =
    secteurCategorie === SECTEUR_CATEGORIE.INDUSTRIE
      ? String(formData.get("industrieId") ?? "") || null
      : null;
  return { secteurCategorie, industrieId };
}

async function assertOwnership(entrepriseId: string) {
  const session = await requireStaff();
  const entreprise = await prisma.entreprise.findUnique({
    where: { id: entrepriseId },
  });
  if (!entreprise) redirect("/admin/crm");
  if (!canAccessEntreprise(session.user, entreprise)) {
    redirect("/admin/crm");
  }
  return { session, entreprise };
}

export async function createEntrepriseAction(formData: FormData) {
  const session = await requireStaff();

  const nom = String(formData.get("nom") ?? "").trim();
  if (!nom) return;

  // Qui crée la fiche en devient le référent — quel que soit son rôle.
  // Seul un transfert explicite (réservé à ADMIN/DIRECTEUR_BU, voir
  // transferEntrepriseAction) change le référent par la suite.
  const businessManagerId = session.user.id;

  const entreprise = await prisma.entreprise.create({
    data: {
      nom,
      ...getSecteurActivite(formData),
      siteWeb: String(formData.get("siteWeb") ?? "") || null,
      adresse: String(formData.get("adresse") ?? "") || null,
      ville: String(formData.get("ville") ?? "") || null,
      codePostal: String(formData.get("codePostal") ?? "") || null,
      tailleEffectif: String(formData.get("tailleEffectif") ?? "") || null,
      notes: String(formData.get("notes") ?? "") || null,
      businessManagerId,
    },
  });

  revalidatePath("/admin/crm");
  redirect(`/admin/crm/${entreprise.id}`);
}

export async function updateEntrepriseAction(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const { session, entreprise } = await assertOwnership(id);

  const statutCommercial = String(
    formData.get("statutCommercial") ?? entreprise.statutCommercial
  );

  const data = {
    nom: String(formData.get("nom") ?? "").trim() || entreprise.nom,
    ...getSecteurActivite(formData),
    siteWeb: String(formData.get("siteWeb") ?? "") || null,
    adresse: String(formData.get("adresse") ?? "") || null,
    ville: String(formData.get("ville") ?? "") || null,
    codePostal: String(formData.get("codePostal") ?? "") || null,
    tailleEffectif: String(formData.get("tailleEffectif") ?? "") || null,
    notes: String(formData.get("notes") ?? "") || null,
    statutCommercial,
    businessManagerId:
      canReassignReferent(session.user) && formData.get("businessManagerId")
        ? String(formData.get("businessManagerId"))
        : entreprise.businessManagerId,
  };

  const statutChange =
    statutCommercial !== entreprise.statutCommercial
      ? { from: entreprise.statutCommercial, to: statutCommercial }
      : null;

  const secteurRechercheIds = getMulti(formData, "secteurRechercheIds");
  const expertiseRechercheIds = getMulti(formData, "expertiseRechercheIds");

  await prisma.$transaction([
    prisma.entreprise.update({ where: { id }, data }),
    ...(statutChange
      ? [
          prisma.suiviCommercial.create({
            data: {
              entrepriseId: id,
              type: SUIVI_COMMERCIAL_TYPE.STATUT,
              titre: `Statut commercial : ${
                STATUT_ENTREPRISE_LABELS[
                  statutChange.from as keyof typeof STATUT_ENTREPRISE_LABELS
                ] ?? statutChange.from
              } → ${
                STATUT_ENTREPRISE_LABELS[
                  statutChange.to as keyof typeof STATUT_ENTREPRISE_LABELS
                ] ?? statutChange.to
              }`,
              fait: true,
              createdById: session.user.id,
            },
          }),
        ]
      : []),
    prisma.entrepriseSecteurRecherche.deleteMany({ where: { entrepriseId: id } }),
    prisma.entrepriseSecteurRecherche.createMany({
      data: secteurRechercheIds.map((secteurId) => ({ entrepriseId: id, secteurId })),
    }),
    prisma.entrepriseExpertiseRecherchee.deleteMany({ where: { entrepriseId: id } }),
    prisma.entrepriseExpertiseRecherchee.createMany({
      data: expertiseRechercheIds.map((expertiseId) => ({ entrepriseId: id, expertiseId })),
    }),
  ]);

  revalidatePath(`/admin/crm/${id}`);
  revalidatePath("/admin/crm");
}

/** Transfert d'un compte client à un autre BM référent, un par un — pas de
 * transfert en masse de portefeuille (cf. audit : trop risqué en un clic, un
 * départ de BM se traite compte par compte). */
export async function transferEntrepriseAction(formData: FormData) {
  const session = await requireAdminOrDirecteur();
  const id = String(formData.get("id") ?? "");
  const targetId = String(formData.get("targetId") ?? "");
  if (!id || !targetId) return;

  const entreprise = await prisma.entreprise.findUnique({ where: { id } });
  if (!entreprise || !canAccessEntreprise(session.user, entreprise)) return;

  await prisma.entreprise.update({ where: { id }, data: { businessManagerId: targetId } });
  revalidatePath(`/admin/crm/${id}`);
  revalidatePath("/admin/crm");
  revalidatePath("/admin");
}

export async function deleteEntrepriseAction(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  await prisma.entreprise.delete({ where: { id } });
  revalidatePath("/admin/crm");
  redirect("/admin/crm");
}

export async function createContactAction(formData: FormData) {
  const entrepriseId = String(formData.get("entrepriseId") ?? "");
  await assertOwnership(entrepriseId);

  const prenom = String(formData.get("prenom") ?? "").trim();
  const nom = String(formData.get("nom") ?? "").trim();
  if (!prenom || !nom) return;
  const email = String(formData.get("email") ?? "") || null;
  const civiliteRaw = String(formData.get("civilite") ?? "");
  const civilite = (Object.values(CIVILITE) as string[]).includes(civiliteRaw)
    ? civiliteRaw
    : null;

  const contact = await prisma.contact.create({
    data: {
      entrepriseId,
      civilite,
      prenom,
      nom,
      fonction: String(formData.get("fonction") ?? "") || null,
      email,
      telephone: String(formData.get("telephone") ?? "") || null,
      notes: String(formData.get("notes") ?? "") || null,
      principal: formData.get("principal") === "on",
    },
  });

  revalidatePath(`/admin/crm/${entrepriseId}`);

  const doublons = await findContactDuplicates(entrepriseId, nom, prenom, email, contact.id);
  if (doublons.length > 0) {
    redirect(`/admin/crm/${entrepriseId}?doublonContact=${doublons.map((d) => d.id).join(",")}`);
  }
}

export async function updateContactAction(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) return;
  await assertOwnership(contact.entrepriseId);

  const prenom = String(formData.get("prenom") ?? "").trim();
  const nom = String(formData.get("nom") ?? "").trim();
  if (!prenom || !nom) return;

  const civiliteRaw = String(formData.get("civilite") ?? "");
  const civilite = (Object.values(CIVILITE) as string[]).includes(civiliteRaw)
    ? civiliteRaw
    : null;

  await prisma.contact.update({
    where: { id },
    data: {
      civilite,
      prenom,
      nom,
      fonction: String(formData.get("fonction") ?? "") || null,
      email: String(formData.get("email") ?? "") || null,
      telephone: String(formData.get("telephone") ?? "") || null,
      notes: String(formData.get("notes") ?? "") || null,
      principal: formData.get("principal") === "on",
      nePlusSolliciter: formData.get("nePlusSolliciter") === "on",
    },
  });

  revalidatePath(`/admin/crm/${contact.entrepriseId}`);
}

/** Édition rapide depuis la fiche entreprise (popup bas-droite) — ne touche
 * volontairement qu'à l'identité/coordonnées, jamais à fonction/notes/
 * principal, pour ne jamais écraser ces champs quand ce mini-formulaire
 * n'en montre qu'une partie (contrairement à updateContactAction, complet). */
export async function quickUpdateContactAction(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) return;
  await assertOwnership(contact.entrepriseId);

  const prenom = String(formData.get("prenom") ?? "").trim();
  const nom = String(formData.get("nom") ?? "").trim();
  if (!prenom || !nom) return;
  const civiliteRaw = String(formData.get("civilite") ?? "");
  const civilite = (Object.values(CIVILITE) as string[]).includes(civiliteRaw)
    ? civiliteRaw
    : null;

  await prisma.contact.update({
    where: { id },
    data: {
      civilite,
      prenom,
      nom,
      email: String(formData.get("email") ?? "") || null,
      telephone: String(formData.get("telephone") ?? "") || null,
    },
  });

  revalidatePath(`/admin/crm/${contact.entrepriseId}`);
  revalidatePath(`/admin/crm/${contact.entrepriseId}/contacts/${id}`);
}

export async function deleteContactAction(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) return;
  await assertOwnership(contact.entrepriseId);

  await prisma.contact.delete({ where: { id } });

  revalidatePath(`/admin/crm/${contact.entrepriseId}`);
  // Supprimé depuis la fiche de l'interlocuteur lui-même — cette page
  // n'existe plus, on ramène vers la fiche entreprise.
  redirect(`/admin/crm/${contact.entrepriseId}`);
}
