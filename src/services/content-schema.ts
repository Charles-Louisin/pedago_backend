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

/** Nombre hors bornes (durée de 0 min, 300 points…) : ramené dans les bornes et arrondi au pas, au lieu d’échouer. */
const bounded = (min: number, max: number, step = 1) => z.number().transform((v) => Math.min(max, Math.max(min, Math.round(v / step) * step)));

const exercise = z.object({
  prompt: z.string().min(3).pipe(cut(2000)),
  // Un corrigé absent ne fait pas échouer la génération (une relance coûte un nouvel appel au modèle) :
  // il est signalé comme erreur bloquante par deterministicChecks, et la relecture humaine le complète.
  answer: cut(2000).nullish().transform((v) => v ?? ""),
  explanation: cut(2000).optional(),
  points: bounded(0, 100, 0.5).optional(),
  competency: cut(300).optional(),
  illustration: cut(400).optional(),
});

const lessonContentObject = z.object({
  generalInfo: z
    .object({
      domain: cut(200).optional(),
      durationMin: bounded(5, 240),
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
      durationMin: bounded(1, 120),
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

/** Le modèle écrit parfois « null » pour un champ facultatif : traité comme absent (au lieu de rejeter la fiche). */
function stripNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => x !== null).map(stripNulls);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)]));
  return v;
}
export const lessonContentSchema = z.preprocess(stripNulls, lessonContentObject);
export type LessonContent = z.infer<typeof lessonContentSchema>;

export type DeterministicIssue = { severity: "error" | "warning"; area: string; message: string };

/* ───────── Vérification des calculs écrits dans les corrigés ───────── */

// Nombre à la française : « 1 200 » (espace, insécable ou fine entre les milliers), « 2,5 ».
const NUM = String.raw`\d{1,3}(?:[   ]\d{3})+(?![\d,])|\d+(?:,\d+)?`;
const OP = String.raw`[+\-x×*:÷/]`;
// Expression complète (« 6 + 7 + 9 = 22 ») ; à droite, un nombre ou une expression (« = 3/4 », « = 2 × 5 »).
const CALC = new RegExp(String.raw`(?<![\d,/:])((?:${NUM})(?:\s*${OP}\s*(?:${NUM}))+)\s*=\s*((?:${NUM})(?:\s*${OP}\s*(?:${NUM}))*)`, "g");
const toNum = (x: string) => Number(x.replace(/[   ]/g, "").replace(",", "."));

/** Évalue « a op b op c… » avec les priorités usuelles (× et ÷ avant + et −). */
function evaluate(expr: string): { value: number; divides: boolean } | null {
  const tokens = expr.match(new RegExp(`${NUM}|${OP}`, "g"));
  if (!tokens || tokens.length % 2 === 0) return null;
  const nums: number[] = [toNum(tokens[0])];
  const adds: string[] = [];
  let divides = false;
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    const op = tokens[i];
    const n = toNum(tokens[i + 1]);
    if ("x×*".includes(op)) nums[nums.length - 1] *= n;
    else if (":÷/".includes(op)) {
      if (!n) return null;
      nums[nums.length - 1] /= n;
      divides = true;
    } else {
      adds.push(op);
      nums.push(n);
    }
  }
  let value = nums[0];
  adds.forEach((op, i) => (value = op === "+" ? value + nums[i + 1] : value - nums[i + 1]));
  return { value, divides };
}

/** Calculs faux d'un corrigé. Une division euclidienne (« 63 : 5 = 12 reste 3 ») est acceptée. */
export function wrongCalculations(text: string) {
  const out: { text: string; expected: number }[] = [];
  for (const m of text.matchAll(CALC)) {
    const r = evaluate(m[1]);
    const rhs = evaluate(m[2]);
    if (!r || !rhs) continue;
    const single = !new RegExp(OP).test(m[2]);
    // Arrondi ou troncature au nombre de décimales écrites (« 50 ÷ 12 = 4,166 »).
    const decimals = single ? (m[2].split(",")[1]?.length ?? 0) : 6;
    const tolerance = decimals ? 10 ** -decimals : 1e-6;
    const close = Math.abs(r.value - rhs.value) < tolerance + 1e-9;
    // Division euclidienne : « 63 : 5 = 12 reste 3 ».
    const euclid = r.divides && single && !decimals && Math.floor(r.value) === rhs.value;
    if (!close && !euclid) out.push({ text: m[0].trim(), expected: Math.round(r.value * 1000) / 1000 });
  }
  return out;
}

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
    for (const wrong of wrongCalculations(ex.answer)) issues.push({ severity: "error", area: "calcul", message: `Calcul faux dans le corrigé : ${wrong.text} (attendu ${wrong.expected})` });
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
