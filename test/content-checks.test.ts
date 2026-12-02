import { test } from "node:test";
import assert from "node:assert/strict";
import { deterministicChecks, lessonContentSchema } from "../src/services/content-schema.js";

const calc = (answer: string) =>
  deterministicChecks(lessonContentSchema.parse({ exercises: [{ prompt: "Calcule.", answer }] }))
    .filter((i) => i.area === "calcul")
    .map((i) => i.message);

test("contrôle des calculs : milliers écrits à la française, vraies erreurs signalées", () => {
  assert.deepEqual(calc("4 x 300 = 1 200 FCFA"), [], "espace des milliers");
  assert.deepEqual(calc("4 x 300 = 1 200"), [], "espace fine");
  assert.deepEqual(calc("2 x 500 = 1 000"), [], "espace insécable");
  assert.deepEqual(calc("12 + 7 = 19"), []);
  assert.equal(calc("5 + 3 = 9").length, 1, "erreur réelle détectée");
  assert.equal(calc("1 500 - 300 = 1 300").length, 1, "erreur réelle avec milliers");
});

test("contenu trop long raccourci au lieu de faire échouer la fiche", () => {
  const c = lessonContentSchema.parse({
    generalInfo: { domain: "D".repeat(260), durationMin: 45 },
    objectives: Array.from({ length: 15 }, (_, i) => `Objectif ${i + 1}`).concat([""]),
    exercises: [{ prompt: "Calcule 2 + 2.", answer: "4", competency: "C".repeat(400) }],
  });
  assert.equal(c.generalInfo!.domain!.length, 200);
  assert.ok(c.generalInfo!.domain!.endsWith("…"));
  assert.equal(c.objectives.length, 12, "les 12 premiers objectifs gardés");
  assert.equal(c.exercises[0].competency!.length, 300);
  assert.throws(() => lessonContentSchema.parse({ exercises: [{ prompt: "?" }] }), "consigne vide toujours refusée");
});

test("nombres hors bornes ramenés dans les bornes", () => {
  const c = lessonContentSchema.parse({ generalInfo: { durationMin: 2 }, steps: [{ name: "Rappel", durationMin: 0 }], assessment: [{ prompt: "Calcule.", answer: "4", points: 1.3 }] });
  assert.equal(c.generalInfo!.durationMin, 5);
  assert.equal(c.steps[0].durationMin, 1);
  assert.equal(c.assessment[0].points, 1.5);
});

test("valeurs null du modèle traitées comme absentes", () => {
  const c = lessonContentSchema.parse({ competency: null, exercises: [{ prompt: "Compte jusqu'à 250.", answer: "…", illustration: null, explanation: null }, null], materials: null });
  assert.equal(c.exercises.length, 1);
  assert.equal(c.exercises[0].illustration, undefined);
  assert.deepEqual(c.materials, []);
});

test("calculs des corrigés : suites d'opérations, fractions, division avec reste", async () => {
  const { wrongCalculations } = await import("../src/services/content-schema.js");
  const ok = ["5 × 2 = 2 × 5", "50 ÷ 12 = 4,166", "1 000 : 150 = 6,67", "6 + 7 + 9 = 22 pages", "1 200 FCFA (4 x 300 = 1 200)", "45/60 = 3/4, soit 75 %", "64 : 8 = 8 groupes", "63 : 5 = 12 reste 3", "2 + 3 x 4 = 14", "2,5 + 1,5 = 4", "24 - 6 = 18"];
  for (const t of ok) assert.deepEqual(wrongCalculations(t), [], t);
  assert.equal(wrongCalculations("6 + 7 + 9 = 21")[0]?.expected, 22);
  assert.equal(wrongCalculations("3 x 50 = 100 FCFA")[0]?.expected, 150);
  assert.equal(wrongCalculations("45/60 = 2/4").length, 1);
});
