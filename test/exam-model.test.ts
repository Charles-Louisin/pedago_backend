import { test } from "node:test";
import assert from "node:assert/strict";
import PDFDocument from "pdfkit";
import { extractText, getDocumentProxy } from "unpdf";
import { itemName, lenientExamLayout, parseExamText, pointsText } from "../src/services/exam-layout.js";
import { renderAnswerKeyPdf, renderEvaluationPdf, scaleOf } from "../src/services/exam-pdf.js";

/** Épreuve d'un enseignant, tapée (PDF) : en-tête, titre, champs de l'élève, note, questions en chiffres romains. */
function teacherExam(): Promise<Buffer> {
  const pdf = new PDFDocument({ size: "A4" });
  const chunks: Buffer[] = [];
  pdf.on("data", (c) => chunks.push(c));
  const done = new Promise<Buffer>((r) => pdf.on("end", () => r(Buffer.concat(chunks))));
  for (const l of ["DÉLÉGATION RÉGIONALE DU CENTRE", "ÉCOLE PUBLIQUE DE MVOG-ADA", "COMPOSITION DU PREMIER TRIMESTRE", "Classe : CE2", "Durée : 1 h", "Nom :", "Prénom :", "Note : ...... / 20", "Question I (5 points)", "Calcule 12 + 7 = ............", "Question II (5 points)", "Écris 345 en lettres ................"])
    pdf.text(l);
  pdf.end();
  return done;
}

async function textOf(buf: Buffer) {
  const doc = await getDocumentProxy(new Uint8Array(buf));
  return String((await extractText(doc, { mergePages: true })).text);
}

test("modèle d'épreuve lu dans un PDF tapé : en-tête, titre, champs de l'élève, note, intitulé et numérotation", async () => {
  const l = parseExamText(await textOf(await teacherExam()));
  assert.ok(l, "modèle reconnu");
  assert.deepEqual(l!.headerLeft, ["DÉLÉGATION RÉGIONALE DU CENTRE", "ÉCOLE PUBLIQUE DE MVOG-ADA"]);
  assert.equal(l!.title, "COMPOSITION DU PREMIER TRIMESTRE");
  assert.deepEqual(l!.pupilFields, ["Nom :", "Prénom :"]);
  assert.equal(l!.scoreTotal, 20);
  assert.equal(l!.itemLabel, "Question");
  assert.equal(l!.numbering, "roman");
  assert.equal(l!.points, "words");
  assert.equal(itemName(l, 2), "Question III");
  assert.equal(pointsText(l, "5", 5), "5 points");
  assert.ok(l!.info.some((i) => i.field === "duration" && i.label === "Durée"));
});

test("épreuve et corrigé générés dans le modèle de l'enseignant, barème indicatif sur son total", async () => {
  const layout = lenientExamLayout({ headerLeft: ["DÉLÉGATION RÉGIONALE DU CENTRE"], title: "COMPOSITION DE {subject} — {class}", pupilFields: ["Nom :", "Prénom :"], noteLabel: "Note", scoreTotal: 10, itemLabel: "Question", numbering: "roman", points: "slash" })!;
  const items = [{ prompt: "Calcule 12 + 7.", answer: "19" }, { prompt: "Écris 345 en lettres.", answer: "trois cent quarante-cinq" }];
  assert.equal(scaleOf(items, 10).total, 10);
  const doc = { title: "Addition", classLabel: "CE2", subjectLabel: "Mathématiques", items, layout };
  const exam = await textOf(await renderEvaluationPdf(doc));
  assert.match(exam, /DÉLÉGATION RÉGIONALE DU CENTRE/);
  assert.match(exam, /COMPOSITION DE Mathématiques — CE2/);
  assert.match(exam, /Question II/);
  assert.match(exam, /\/ 5/);
  assert.match(exam, /Prénom/);
  assert.doesNotMatch(exam, /RÉPUBLIQUE DU CAMEROUN/, "pas d'en-tête par défaut quand l'enseignant a le sien");
  assert.doesNotMatch(exam, /trois cent quarante-cinq/, "aucune réponse sur l'épreuve");
  const key = await textOf(await renderAnswerKeyPdf(doc));
  assert.match(key, /CORRIGÉ/);
  assert.match(key, /trois cent quarante-cinq/);
  assert.match(key, /Question I/);
});

test("sans modèle : présentation PEDAGO (épreuve officielle)", async () => {
  const exam = await textOf(await renderEvaluationPdf({ title: "Addition", classLabel: "CE2", subjectLabel: "Mathématiques", items: [{ prompt: "Calcule 2 + 2.", answer: "4" }] }));
  assert.match(exam, /RÉPUBLIQUE DU CAMEROUN/);
  assert.match(exam, /Exercice 1/);
  assert.equal(lenientExamLayout({ nothing: true }), null, "rien de reconnaissable : pas de modèle");
});
