"use client";

import { useState, useRef } from "react";
import {
  SUIVI_COMMERCIAL_TYPE_LABELS,
  SUIVI_COMMERCIAL_TYPE_SAISISSABLES,
  MODALITE_RDV_LABELS,
  SUIVI_COMMERCIAL_TYPE,
  MODALITE_RDV,
  type SuiviCommercialType,
  type ModaliteRdv,
} from "@/lib/constants";
import {
  createSuiviCommercialAction,
  toggleSuiviCommercialFaitAction,
  deleteSuiviCommercialAction,
  updateSuiviCommercialNotesAction,
  searchConsultantsAction,
} from "../../suivi-actions";

type Suivi = {
  id: string;
  type: string;
  modalite: string | null;
  adresse: string | null;
  titre: string;
  notes: string | null;
  fichierUrl: string | null;
  fichierNomOriginal: string | null;
  dateProgrammee: Date | null;
  fait: boolean;
  createdAt: Date;
  createdBy: { name: string };
};

type CandidatOption = { id: string; prenom: string; nom: string };

const TYPE_STYLES: Record<string, string> = {
  NOTE: "bg-slate-100 text-brand-body",
  APPEL: "bg-brand-blue-bg text-brand-blue-dark",
  EMAIL: "bg-brand-blue-bg text-brand-blue-dark",
  RDV: "bg-brand-blue/15 text-brand-blue-dark",
  RDV_TECHNIQUE: "bg-purple-100 text-purple-700",
  RAPPEL: "bg-amber-50 text-amber-700",
  PROPOSITION_ENVOYEE: "bg-purple-50 text-purple-700",
  CONTRAT_SIGNE: "bg-brand-green/10 text-brand-green",
  STATUT: "bg-brand-green/10 text-brand-green",
  PROSPECTION_ENVOYEE: "bg-indigo-50 text-indigo-700",
};

function candidatLabel(c: CandidatOption): string {
  return `${c.prenom} ${c.nom}`;
}

export default function SuiviSection({
  entrepriseId,
  contactId,
  contactEmail,
  entrepriseNom,
  suivis,
}: {
  entrepriseId: string;
  contactId: string;
  contactEmail?: string | null;
  entrepriseNom?: string;
  suivis: Suivi[];
}) {
  const now = new Date();
  const [type, setType] = useState<string>("NOTE");
  const [modalite, setModalite] = useState<string>("");
  const [titre, setTitre] = useState("");
  const [candidatQuery, setCandidatQuery] = useState("");
  const [consultantId, setConsultantId] = useState("");
  const [candidatSelectionne, setCandidatSelectionne] = useState<CandidatOption | null>(null);
  const [candidatResultats, setCandidatResultats] = useState<CandidatOption[]>([]);
  const [candidatRechercheOuverte, setCandidatRechercheOuverte] = useState(false);
  const candidatDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [editingNotesId, setEditingNotesId] = useState<string | null>(null);
  const [formOuvert, setFormOuvert] = useState(false);
  const [notesOuvertes, setNotesOuvertes] = useState<Set<string>>(new Set());
  function toggleNotesOuvertes(id: string) {
    setNotesOuvertes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const estRt = type === SUIVI_COMMERCIAL_TYPE.RDV_TECHNIQUE;
  const estRdvOuRt = type === SUIVI_COMMERCIAL_TYPE.RDV || estRt;
  const avecMeetPossible = estRdvOuRt && modalite === MODALITE_RDV.VISIO;
  const avecAdressePossible = estRdvOuRt && modalite === MODALITE_RDV.PHYSIQUE;
  // Propose automatiquement un titre (repris comme sujet de l'email
  // d'invitation) dès le passage en "RDV" + "Visio", ou dès qu'un candidat
  // est choisi pour un RT — reste librement modifiable, on ne touche jamais
  // à un titre déjà saisi par l'utilisateur. Déclenché directement depuis
  // les handlers qui changent type/modalité/candidat plutôt que via un
  // effet, pour éviter un rendu en cascade au chargement du formulaire.
  function suggestTitre(nextType: string, nextModalite: string, nextCandidat: CandidatOption | null) {
    if (titre) return;
    const rt = nextType === SUIVI_COMMERCIAL_TYPE.RDV_TECHNIQUE;
    if (rt) {
      if (nextCandidat) setTitre(`RT ${candidatLabel(nextCandidat)} x ${entrepriseNom ?? "client"}`);
      return;
    }
    const rdvOuRt = nextType === SUIVI_COMMERCIAL_TYPE.RDV || rt;
    if (rdvOuRt && nextModalite === MODALITE_RDV.VISIO && entrepriseNom) {
      setTitre(`Présentation Hyperion x ${entrepriseNom}`);
    }
  }

  function handleTypeChange(value: string) {
    setType(value);
    suggestTitre(value, modalite, candidatSelectionne);
  }

  function handleModaliteChange(value: string) {
    setModalite(value);
    suggestTitre(type, value, candidatSelectionne);
  }

  // Recherche de candidat au fil de la saisie (debounce) — plutôt qu'une
  // liste préchargée de tout le vivier ATS, qui ne tiendrait pas à l'échelle
  // (voir searchConsultantsAction).
  function handleCandidatQueryChange(value: string) {
    setCandidatQuery(value);
    setConsultantId("");
    setCandidatSelectionne(null);
    setCandidatRechercheOuverte(true);
    if (candidatDebounceRef.current) clearTimeout(candidatDebounceRef.current);
    if (value.trim().length < 2) {
      setCandidatResultats([]);
      return;
    }
    candidatDebounceRef.current = setTimeout(async () => {
      setCandidatResultats(await searchConsultantsAction(value));
    }, 250);
  }

  function handleCandidatSelect(c: CandidatOption) {
    setConsultantId(c.id);
    setCandidatSelectionne(c);
    setCandidatQuery(candidatLabel(c));
    setCandidatResultats([]);
    setCandidatRechercheOuverte(false);
    suggestTitre(type, modalite, c);
  }

  return (
    <div className="card p-4">
      <h2 className="mb-3 text-sm font-semibold text-brand-ink">
        Historique &amp; actions
      </h2>

      <button
        type="button"
        onClick={() => setFormOuvert((o) => !o)}
        className="btn btn-secondary w-full py-1.5 text-xs"
      >
        {formOuvert ? "✕ Fermer" : "+ Ajouter une action"}
      </button>

      {formOuvert && (
      <form
        action={createSuiviCommercialAction}
        onSubmit={() => setFormOuvert(false)}
        className="mt-2 space-y-2 border-b border-slate-100 pb-4"
      >
        <input type="hidden" name="entrepriseId" value={entrepriseId} />
        <input type="hidden" name="contactId" value={contactId} />
        <div className="grid grid-cols-2 gap-2">
          <select
            name="type"
            value={type}
            onChange={(e) => handleTypeChange(e.target.value)}
            className="input text-xs"
          >
            {SUIVI_COMMERCIAL_TYPE_SAISISSABLES.map((t) => (
              <option key={t} value={t}>
                {SUIVI_COMMERCIAL_TYPE_LABELS[t as SuiviCommercialType]}
              </option>
            ))}
          </select>
          <select
            name="modalite"
            value={modalite}
            onChange={(e) => handleModaliteChange(e.target.value)}
            className="input text-xs"
            title="Modalité (RDV / appel)"
          >
            <option value="">Modalité (RDV/appel)</option>
            {Object.entries(MODALITE_RDV_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        {estRt && (
          <div className="relative">
            <input type="hidden" name="consultantId" value={consultantId} />
            <label className="block text-[11px] text-brand-gray">
              Candidat (ATS) associé au RT
            </label>
            <input
              type="text"
              value={candidatQuery}
              onChange={(e) => handleCandidatQueryChange(e.target.value)}
              onFocus={() => setCandidatRechercheOuverte(true)}
              onBlur={() => setTimeout(() => setCandidatRechercheOuverte(false), 150)}
              placeholder="Rechercher un candidat par nom…"
              autoComplete="off"
              required
              className="input text-xs"
            />
            {candidatRechercheOuverte && candidatResultats.length > 0 && (
              <ul className="absolute z-10 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                {candidatResultats.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleCandidatSelect(c);
                      }}
                      className="block w-full px-2 py-1.5 text-left text-xs hover:bg-brand-blue-bg-soft"
                    >
                      {candidatLabel(c)}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {candidatQuery && !consultantId && !candidatRechercheOuverte && (
              <p className="mt-1 text-[10px] text-amber-700">
                Choisissez un candidat dans la liste proposée.
              </p>
            )}
          </div>
        )}
        <input
          type="datetime-local"
          name="dateProgrammee"
          required={estRdvOuRt}
          className="input text-xs"
          title="Échéance (RDV / rappel)"
        />
        {avecMeetPossible && (
          <label className="flex items-center gap-1.5 text-[11px] text-brand-body">
            <input
              type="checkbox"
              name="avecMeet"
              disabled={!contactEmail}
              className="rounded border-slate-300"
            />
            {estRt
              ? "Ajouter un lien Google Meet et envoyer la confirmation au client et au candidat"
              : "Ajouter un lien Google Meet et envoyer l'invitation par email à l'interlocuteur"}
            {!contactEmail && " (email interlocuteur manquant)"}
          </label>
        )}
        {avecAdressePossible && (
          <div className="space-y-1.5">
            <div>
              <label className="block text-[11px] text-brand-gray">
                Adresse du rendez-vous
              </label>
              <textarea
                name="adresse"
                rows={2}
                placeholder="Adresse complète (site, bâtiment, code d'accès…)"
                className="input text-xs"
              />
            </div>
            <label className="flex items-center gap-1.5 text-[11px] text-brand-body">
              <input type="checkbox" name="avecConfirmationAdresse" className="rounded border-slate-300" />
              {estRt
                ? "Envoyer la confirmation (avec cette adresse) au client et au candidat"
                : "Envoyer un email de confirmation à l'interlocuteur avec cette adresse"}
            </label>
          </div>
        )}
        <input
          type="text"
          name="titre"
          value={titre}
          onChange={(e) => setTitre(e.target.value)}
          required
          placeholder="Titre (ex. Relancer sur le devis)"
          className="input text-xs"
        />
        <textarea
          name="notes"
          rows={2}
          placeholder="Notes (optionnel)"
          className="input text-xs"
        />
        <div>
          <label className="block text-[11px] text-brand-gray">
            Pièce jointe (devis, proposition…)
          </label>
          <input
            type="file"
            name="fichier"
            accept=".pdf,.doc,.docx,.xls,.xlsx"
            className="mt-1 block w-full text-xs text-brand-gray file:mr-2 file:rounded-md file:border-0 file:bg-brand-blue file:px-2 file:py-1 file:text-[11px] file:font-medium file:text-white"
          />
        </div>
        <button type="submit" className="btn btn-primary w-full py-1.5 text-xs">
          Enregistrer l&apos;action
        </button>
      </form>
      )}

      {suivis.length === 0 ? (
        <p className="mt-3 text-xs text-brand-gray">Aucune action pour le moment.</p>
      ) : (
        <ul className="mt-3 max-h-[32rem] space-y-2 overflow-y-auto pr-1">
          {suivis.map((s) => {
            const overdue = s.dateProgrammee != null && !s.fait && s.dateProgrammee < now;
            const actionable = s.dateProgrammee != null && s.type !== "STATUT";
            return (
              <li
                key={s.id}
                className={`rounded-lg border px-2.5 py-2 text-xs ${
                  overdue
                    ? "border-red-200 bg-red-50"
                    : s.fait
                      ? "border-slate-100 bg-slate-50 opacity-70"
                      : "border-slate-200 bg-white"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${TYPE_STYLES[s.type] ?? ""}`}
                      >
                        {SUIVI_COMMERCIAL_TYPE_LABELS[s.type as SuiviCommercialType] ?? s.type}
                      </span>
                      {s.modalite && (
                        <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-brand-body">
                          {MODALITE_RDV_LABELS[s.modalite as ModaliteRdv] ?? s.modalite}
                        </span>
                      )}
                      {s.fait && (
                        <span className="rounded-full bg-brand-green/10 px-1.5 py-0.5 text-[10px] font-medium text-brand-green">
                          Fait
                        </span>
                      )}
                    </div>
                    <div className="mt-1 font-medium text-brand-ink">{s.titre}</div>
                    <div className="mt-0.5 text-[11px] font-medium text-brand-body">
                      {new Date(s.createdAt).toLocaleString("fr-FR", {
                        dateStyle: "short",
                        timeStyle: "short",
                      })}{" "}
                      · {s.createdBy.name}
                    </div>
                    {s.notes && editingNotesId !== s.id && (() => {
                      const seuil = 180;
                      const longue = s.notes.length > seuil;
                      const ouverte = notesOuvertes.has(s.id);
                      return (
                        <>
                          <div className="mt-1 whitespace-pre-line text-brand-body">
                            {longue && !ouverte ? `${s.notes.slice(0, seuil).trimEnd()}…` : s.notes}
                          </div>
                          {longue && (
                            <button
                              type="button"
                              onClick={() => toggleNotesOuvertes(s.id)}
                              className="link-underline mt-0.5 text-[11px] text-brand-blue-dark"
                            >
                              {ouverte ? "Voir moins" : "Voir plus"}
                            </button>
                          )}
                        </>
                      );
                    })()}
                    {editingNotesId === s.id ? (
                      <form
                        action={updateSuiviCommercialNotesAction}
                        className="mt-1 space-y-1"
                        onSubmit={() => setEditingNotesId(null)}
                      >
                        <input type="hidden" name="id" value={s.id} />
                        <textarea
                          name="notes"
                          rows={2}
                          defaultValue={s.notes ?? ""}
                          placeholder="Notes du rendez-vous…"
                          className="input text-xs"
                        />
                        <div className="flex gap-2">
                          <button type="submit" className="link-underline text-brand-blue-dark">
                            Enregistrer
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingNotesId(null)}
                            className="link-underline text-brand-gray"
                          >
                            Annuler
                          </button>
                        </div>
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setEditingNotesId(s.id)}
                        className="link-underline mt-1 text-[11px] text-brand-blue-dark"
                      >
                        {s.notes ? "Modifier les notes" : "+ Ajouter des notes"}
                      </button>
                    )}
                    {s.fichierUrl && (
                      <a
                        href={`/admin/crm/${entrepriseId}/fichiers/${s.id}`}
                        className="mt-0.5 inline-flex items-center gap-1 text-brand-blue-dark hover:underline"
                      >
                        📎 {s.fichierNomOriginal || "Télécharger la pièce jointe"}
                      </a>
                    )}
                    {s.dateProgrammee && (
                      <div
                        className={`mt-1 text-[10px] ${overdue ? "font-medium text-red-600" : "text-brand-gray"}`}
                      >
                        Échéance :{" "}
                        {new Date(s.dateProgrammee).toLocaleString("fr-FR", {
                          dateStyle: "short",
                          timeStyle: "short",
                        })}
                        {overdue ? " · en retard" : ""}
                      </div>
                    )}
                  </div>
                  {s.type !== "STATUT" && (
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {actionable && (
                        <form action={toggleSuiviCommercialFaitAction}>
                          <input type="hidden" name="id" value={s.id} />
                          <button type="submit" className="link-underline text-brand-blue-dark">
                            {s.fait ? "Rouvrir" : "Marquer fait"}
                          </button>
                        </form>
                      )}
                      <form action={deleteSuiviCommercialAction}>
                        <input type="hidden" name="id" value={s.id} />
                        <button type="submit" className="link-underline text-red-600">
                          Supprimer
                        </button>
                      </form>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
