import { test } from "node:test";
import assert from "node:assert/strict";
import { answerLinesFor, promptText, renderAnswerKeyPdf, renderEvaluationPdf, scaleOf, schoolYear } from "../src/services/exam-pdf.js";
import { partsOf } from "../src/services/exports.js";
import { lessonContentSchema } from "../src/services/content-schema.js";

const items = [
  { prompt: "Question 1. Calcule 25 + 17.", answer: "42", points: 4 },
  { prompt: "Exercice 2 (vrai ou faux). 10 > 8 ?", answer: "Vrai" },
  { prompt: "Écris le nombre 345 en lettres.", answer: "trois cent quarante-cinq" },
];

test("barème : donné, complété jusqu'à 20, ou réparti également et signalé comme indicatif", () => {
  assert.deepEqual(scaleOf([{ prompt: "a", points: 5 }, { prompt: "b", points: 5 }]), { points: [5, 5], total: 10, indicative: false });
  const partial = scaleOf(items);
  assert.equal(partial.total, 20);
  assert.equal(partial.points[0], 4, "les points fixés sont gardés");
  assert.ok(partial.indicative);
  const none = scaleOf([{ prompt: "a" }, { prompt: "b" }, { prompt: "c" }]);
  assert.equal(none.total, 20);
  assert.ok(none.points.every((p) => p * 2 === Math.round(p * 2)), "demi-points au plus");
});

test("consigne : numéro en double retiré, type d'exercice gardé ; lignes de réponse ; année scolaire", () => {
  assert.equal(promptText("Question 1. Calcule 25 + 17."), "Calcule 25 + 17.");
  assert.equal(promptText("Exercice 2 (vrai ou faux). 10 > 8 ?"), "(vrai ou faux) 10 > 8 ?");
  assert.equal(promptText("Écris 345 en lettres."), "Écris 345 en lettres.");
  assert.equal(answerLinesFor({ prompt: "Complète : 3 + … = 5 ......" }), 1);
  assert.ok(answerLinesFor({ prompt: "Raconte.", answer: "x".repeat(400) }) <= 7);
  assert.equal(schoolYear("2026-10-05"), "2026 – 2027");
  assert.equal(schoolYear("2027-03-05"), "2026 – 2027");
});

test("épreuve et corrigé : deux PDF distincts, réponses seulement dans le corrigé", async () => {
  const doc = { title: "Addition", classLabel: "CE1", subjectLabel: "Mathématiques", durationMin: 30, items, practice: [{ prompt: "Calcule 2 + 2", answer: "4" }] };
  const exam = await renderEvaluationPdf(doc);
  const key = await renderAnswerKeyPdf(doc);
  assert.equal(exam.subarray(0, 4).toString(), "%PDF");
  assert.equal(key.subarray(0, 4).toString(), "%PDF");
  assert.notDeepEqual(exam, key);
});

test("parties proposées selon la ressource", () => {
  const plan = lessonContentSchema.parse({ exercises: [{ prompt: "Calcule 2 + 2", answer: "4" }], assessment: [{ prompt: "Calcule 3 + 3", answer: "6", points: 2 }] });
  assert.deepEqual(partsOf("lesson_plan", plan), ["fiche", "evaluation", "corrige"]);
  assert.deepEqual(partsOf("assessment", lessonContentSchema.parse({ exercises: [{ prompt: "Calcule 2 + 2", answer: "4" }] })), ["evaluation", "corrige"]);
  assert.deepEqual(partsOf("course_notes", lessonContentSchema.parse({ body: "texte" })), ["fiche"]);
});
