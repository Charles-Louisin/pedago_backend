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
