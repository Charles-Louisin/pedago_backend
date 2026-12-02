import { z } from "zod";

/**
 * Schéma du contenu structuré d'une ressource. L'IA ne peut jamais publier un JSON arbitraire :
 * toute sortie de génération est validée ici avant enregistrement.
 */
/**
 * Texte trop long : raccourci (avec « … ») au lieu de faire échouer toute la génération — une fiche entière
 * ne doit pas être perdue (et repayée) pour un intitulé de domaine trop bavard.
 */
const cut = (n: number) => z.string().transform((v) => (v.length > n ? `${v.slice(0, n - 1).trimEnd()}…` : v));
/** Liste trop longue : les premiers éléments sont gardés ; éléments vides (ou trop courts) écartés. */
const list = <T extends z.ZodTypeAny>(item: T, n: number, min = 1) =>
  z.array(item).transform((a) => a.filter((x) => typeof x !== "string" || x.trim().length >= min).slice(0, n) as z.output<T>[]);

const exercise = z.object({
  prompt: z.string().min(3).pipe(cut(2000)),
  // Un corrigé absent ne fait pas échouer la génération (une relance coûte un nouvel appel au modèle) :
  // il est signalé comme erreur bloquante par deterministicChecks, et la relecture humaine le complète.
  answer: cut(2000).nullish().transform((v) => v ?? ""),
  explanation: cut(2000).optional(),
  points: z.number().min(0).max(100).optional(),
  competency: cut(300).optional(),
  illustration: cut(400).optional(),
});

export const lessonContentSchema = z.object({
  generalInfo: z
    .object({
      domain: cut(200).optional(),
      durationMin: z.number().int().min(5).max(240),
      period: cut(80).optional(),
    })
    .optional(),
  competency: cut(600).optional(),
  objectives: list(cut(400), 12, 3).default([]),
  prerequisites: list(cut(300), 12).default([]),
  materials: list(cut(300), 20).default([]),
  /** Méthode alternative sans électricité, projecteur, imprimante… */
  lowResourceAlternatives: list(cut(500), 10).default([]),
  largeClassTips: list(cut(500), 10).default([]),
  steps: list(
    z.object({
      name: z.string().min(2).pipe(cut(160)),
      durationMin: z.number().int().min(1).max(120),
      teacherActivities: list(cut(800), 15).default([]),
      learnerActivities: list(cut(800), 15).default([]),
    }),
    12
  ).default([]),
  writtenTrace: cut(4000).optional(),
  exercises: list(exercise, 30).default([]),
  assessment: list(exercise, 30).default([]),
  localContext: list(cut(400), 10).default([]),
  body: cut(20000).optional(),
  /** Rubriques propres à la méthode de préparation suivie (« Méthodes et techniques »…), avec leur intitulé exact. */
  extraSections: list(z.object({ label: z.string().trim().min(1).pipe(cut(120)), lines: list(cut(1500), 20).default([]) }), 10).default([]),
});
export type LessonContent = z.infer<typeof lessonContentSchema>;

export type DeterministicIssue = { severity: "error" | "warning"; area: string; message: string };

/** Contrôles programmatiques (avant toute relecture IA ou humaine). */
export function deterministicChecks(content: LessonContent, expectedDuration?: number): DeterministicIssue[] {
  const issues: DeterministicIssue[] = [];
  const stepsTotal = content.steps.reduce((s, x) => s + x.durationMin, 0);
  const duration = content.generalInfo?.durationMin ?? expectedDuration;
  if (duration && content.steps.length && Math.abs(stepsTotal - duration) > Math.max(5, duration * 0.15)) {
    issues.push({ severity: "warning", area: "durée", message: `Les étapes totalisent ${stepsTotal} min pour une séance de ${duration} min` });
  }
  [...content.exercises, ...content.assessment].forEach((ex, i) => {
    if (!ex.answer.trim()) issues.push({ severity: "error", area: "corrigé", message: `Question ${i + 1} sans corrigé` });
    // Vérifie les opérations simples « a op b = c » présentes dans les corrigés.
    // Nombres écrits à la française : « 1 200 » (espace, insécable ou fine entre les milliers).
    for (const m of ex.answer.matchAll(/(\d{1,3}(?:[   ]\d{3})+(?!\d)|\d+)\s*([+\-x×*:÷/])\s*(\d{1,3}(?:[   ]\d{3})+(?!\d)|\d+)\s*=\s*(\d{1,3}(?:[   ]\d{3})+(?!\d)|\d+)/g)) {
      const num = (x: string) => Number(x.replace(/[   ]/g, ""));
      const [a, op, b, c] = [num(m[1]), m[2], num(m[3]), num(m[4])];
      const r = op === "+" ? a + b : op === "-" ? a - b : "x×*".includes(op) ? a * b : b ? a / b : NaN;
      if (r !== c) issues.push({ severity: "error", area: "calcul", message: `Calcul faux dans le corrigé : ${m[0]} (attendu ${r})` });
    }
  });
  if (content.assessment.length) {
    const missing = content.assessment.filter((q) => q.points === undefined).length;
    if (missing) issues.push({ severity: "warning", area: "barème", message: `${missing} question(s) d'évaluation sans barème` });
    const noCompetency = content.assessment.filter((q) => !q.competency).length;
    if (noCompetency) issues.push({ severity: "warning", area: "compétence", message: `${noCompetency} question(s) non reliée(s) à une compétence` });
  }
  if (!content.objectives.length) issues.push({ severity: "warning", area: "objectifs", message: "Aucun objectif pédagogique" });
  // Fiche imprimée en noir et blanc, polices sans emoji : un pictogramme sortirait illisible sur le PDF.
  const emoji = /\p{Extended_Pictographic}/u;
  const texts = [content.competency, content.writtenTrace, content.body, ...content.objectives, ...content.materials, ...content.steps.flatMap((s) => [s.name, ...s.teacherActivities, ...s.learnerActivities]), ...[...content.exercises, ...content.assessment].flatMap((e) => [e.prompt, e.answer])];
  if (texts.some((t) => t && emoji.test(t))) issues.push({ severity: "error", area: "impression", message: "Emoji ou pictogramme dans le texte : à remplacer par des mots ou une illustration décrite" });
  return issues;
}
