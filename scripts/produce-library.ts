/**
 * Production de la bibliothèque d'une classe, lancée depuis ce poste (même pipeline que le worker) :
 * une génération par leçon validée qui n'a pas encore la ressource, dans l'ordre trimestre → matière → leçon.
 *
 *  - chaque tâche est verrouillée par ce script : le worker en ligne ne la prend pas (ni avec un autre modèle) ;
 *  - erreur passagère (crédit momentanément réservé, 429/5xx, délai, JSON coupé) : nouvelle tentative temporisée ;
 *  - plafond de dépense (--max-usd) et arrêt si le crédit OpenRouter restant passe sous 0,30 $ ;
 *  - journal de progression : backups/production-<classe>.json (relu par le suivi).
 *
 * Usage : npx tsx scripts/produce-library.ts --class CE1 [--type lesson_plan] [--model google/gemini-2.5-flash]
 *         [--limit 5] [--max-usd 8] [--concurrency 3] [--subject MATHEM] [--redo]
 *  --redo : régénère aussi les ressources pas encore validées (brouillon, en relecture), par ex. des fiches coupées.
 */
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { env } from "../src/config/env.js";
import { uriDbName } from "../src/db/connect.js";
import { AiJob, CurriculumNode, Resource, User } from "../src/models/index.js";
import { runJob, STEPS } from "../src/ai/pipeline.js";

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const classLevel = arg("class");
if (!classLevel) throw new Error("--class requis (ex. CE1)");
const type = arg("type", "lesson_plan")!;
const model = arg("model");
const limit = Number(arg("limit", "100000"));
const maxUsd = Number(arg("max-usd", "5"));
const concurrency = Math.max(1, Math.min(6, Number(arg("concurrency", "3"))));
const subject = arg("subject");
const redoAll = process.argv.includes("--redo");
const redo = redoAll || process.argv.includes("--redo-weak");
const WORKER = `local-production-${process.pid}`;
const LOCK_MS = 3 * 3600_000;

await mongoose.connect(env.mongoUri, { dbName: uriDbName(env.mongoUri) ?? env.mongoDb, serverSelectionTimeoutMS: 10_000 });
const admin = await User.findOne({ role: "admin" }).select("_id").lean();
fs.mkdirSync("backups", { recursive: true });
const logFile = path.join("backups", `production-${classLevel}.json`);

async function creditLeft() {
  try {
    const r = await fetch("https://openrouter.ai/api/v1/credits", { headers: { Authorization: `Bearer ${env.openrouterApiKey}` } });
    const d = ((await r.json()) as { data?: { total_credits?: number; total_usage?: number } }).data ?? {};
    return (d.total_credits ?? 0) - (d.total_usage ?? 0);
  } catch {
    return null;
  }
}

// Leçons à produire : validées, sans ressource de ce type (rejetées et archivées exceptées).
const nodes = await CurriculumNode.find({ classLevel, kind: "lesson", status: "validated", ownerId: null, ...(subject ? { subjectCode: subject } : {}) })
  .select("_id title subjectCode term order")
  .lean();
// Avec --redo, seules les ressources validées ou publiées comptent comme faites : le reste est régénéré.
const keep = redoAll ? ["APPROVED", "PUBLISHED"] : null;
const existing = await Resource.find({ nodeId: { $in: nodes.map((n) => n._id) }, type, status: keep ? { $in: keep } : { $nin: ["REJECTED", "ARCHIVED"] } })
  .select("nodeId status content.exercises content.assessment")
  .lean();
// --redo-weak : seules les fiches non validées incomplètes (sans évaluation, ou moins de 2 exercices — fiches coupées) sont refaites.
const redoWeak = process.argv.includes("--redo-weak");
const weak = (r: (typeof existing)[number]) => {
  const c = r.content as { exercises?: unknown[]; assessment?: unknown[] } | undefined;
  return ["DRAFT", "HUMAN_REVIEW"].includes(r.status) && (!c?.assessment?.length || (c?.exercises?.length ?? 0) < 2);
};
const have = new Set(existing.filter((r) => !(redoWeak && weak(r))).map((r) => String(r.nodeId)));
const todo = nodes
  .filter((n) => !have.has(String(n._id)))
  .sort((a, b) => (a.term ?? 9) - (b.term ?? 9) || a.subjectCode.localeCompare(b.subjectCode) || a.order - b.order)
  .slice(0, limit);

const startCredit = await creditLeft();
console.log(`${classLevel} · ${type} · ${model ?? env.aiModelWrite} — ${nodes.length} leçons validées, ${have.size} déjà faites, ${todo.length} à produire · plafond ${maxUsd} $ · crédit ${startCredit?.toFixed(2) ?? "?"} $`);

type Row = { nodeId: string; title: string; subject: string; jobId?: string; status: string; costUsd: number; attempts: number; score?: number; issues?: string[]; error?: string };
const rows: Row[] = [];
let spent = 0;
let stop = "";
const save = () => fs.writeFileSync(logFile, JSON.stringify({ classLevel, type, model: model ?? env.aiModelWrite, startedAt: started, spentUsd: spent, stop, rows }, null, 1));
const started = new Date().toISOString();

const transient = (m: string) => /OpenRouter (402|408|429|5\d\d)|aborted|timeout|fetch failed|ECONNRESET|JSON|Réponse vide|Unexpected end|Unterminated/i.test(m);

async function produce(n: (typeof todo)[number]) {
  const row: Row = { nodeId: String(n._id), title: n.title, subject: n.subjectCode, status: "running", costUsd: 0, attempts: 0 };
  rows.push(row);
  const job = await AiJob.create({
    kind: "generate_resource",
    status: "running",
    params: { nodeId: String(n._id), type, difficulty: "standard", illustrationLevel: "simple", sourceIds: [], force: redo, ...(model ? { model } : {}) },
    steps: STEPS.generate_resource.map((name) => ({ name })),
    budgetUsd: 0.6,
    createdBy: admin?._id,
    lockedBy: WORKER,
    lockedUntil: new Date(Date.now() + LOCK_MS),
  });
  row.jobId = String(job._id);
  for (let attempt = 1; attempt <= 3; attempt++) {
    row.attempts = attempt;
    try {
      await runJob(job);
      break;
    } catch (err) {
      const msg = (err as Error).message ?? "Erreur";
      const step = job.steps[job.currentStep];
      if (step) (step.status = "failed"), (step.error = msg.slice(0, 1000));
      job.lastError = msg.slice(0, 1000);
      if (attempt < 3 && transient(msg)) {
        if (step) step.status = "pending";
        await job.save();
        await new Promise((r) => setTimeout(r, 15_000 * attempt));
        continue;
      }
      job.status = "failed";
      row.error = msg.slice(0, 200);
      break;
    }
  }
  job.lockedBy = undefined;
  job.lockedUntil = undefined;
  await job.save();
  const fresh = await AiJob.findById(job._id).lean();
  row.costUsd = fresh?.spentUsd ?? 0;
  row.status = fresh?.status ?? job.status;
  spent += row.costUsd;
  const res = await Resource.findOne({ nodeId: n._id, type }).sort({ createdAt: -1 }).select("aiReview aiJobId").lean();
  // Régénération réussie : l'ancienne version non validée est archivée (jamais une version validée ou publiée).
  if (redo && res && String(res.aiJobId) === String(job._id))
    await Resource.updateMany({ nodeId: n._id, type, _id: { $ne: res._id }, status: { $in: ["DRAFT", "HUMAN_REVIEW"] } }, { status: "ARCHIVED" });
  if (res?.aiReview) (row.score = res.aiReview.score), (row.issues = (res.aiReview.issues ?? []).slice(0, 4).map((i) => `${i.severity}: ${i.message}`.slice(0, 160)));
  save();
  console.log(`${rows.filter((r) => r.status !== "running").length}/${todo.length} · ${row.status} · ${row.costUsd.toFixed(3)} $ · ${n.subjectCode} · ${n.title.slice(0, 60)}${row.error ? ` · ${row.error}` : ""}`);
}

let next = 0;
let checked = 0;
async function lane() {
  while (next < todo.length && !stop) {
    if (spent >= maxUsd) {
      stop = `plafond de ${maxUsd} $ atteint`;
      break;
    }
    // Crédit vérifié toutes les 20 générations : arrêt propre avant d'être à sec.
    if (++checked % 20 === 0) {
      const left = await creditLeft();
      if (left !== null && left < 0.3) {
        stop = `crédit OpenRouter presque épuisé (${left.toFixed(2)} $)`;
        break;
      }
    }
    await produce(todo[next++]);
  }
}
await Promise.all(Array.from({ length: concurrency }, lane));
save();
const done = rows.filter((r) => r.status === "waiting_review" || r.status === "done").length;
console.log(`\nTerminé : ${done} produite(s), ${rows.filter((r) => r.status === "failed").length} en échec, ${spent.toFixed(2)} $ dépensés${stop ? ` · arrêt : ${stop}` : ""} · journal ${logFile}`);
await mongoose.disconnect();
