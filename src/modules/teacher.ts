import { Router } from "express";
import multer from "multer";
import { analyzeExamModel, analyzeImport, IMPORT_MAX_BYTES } from "../services/imports.js";
import { z } from "zod";
import { exportAccount } from "../services/account.js";
import {
  ALL_CLASS_LEVELS,
  CatchUpItem,
  CLASS_LEVELS,
  CurriculumNode,
  CurriculumPosition,
  LessonInstance,
  ProgressEvent,
  Resource,
  Subject,
  TeacherProfile,
  TeacherPrep,
  TeacherUpload,
  Timetable,
  User,
  Notification,
  PushToken,
} from "../models/index.js";
import { requireAuth, requireVerifiedEmail, type AuthedRequest } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { ah, badRequest, HttpError, notFound } from "../utils/http-error.js";
import { addDays, isLocalDate, minutesBetween } from "../utils/dates.js";
import { applyCatchUp, ensurePlan, proposeCatchUp, saveTimetableVersion } from "../services/planning.js";
import {
  cancelImport,
  createProgramImport,
  draftPatchSchema,
  getImport,
  importView,
  listImports,
  patchDraft,
  PROGRAM_IMPORT_MAX_BYTES,
  PROGRAM_IMPORT_MAX_FILES,
  retryImport,
  validateImport,
} from "../services/program-import.js";
import { runJobNow } from "../ai/worker.js";
import { acceptLessonIllustration, createLessonIllustration, customizeLessonFile, discardIllustrationDraft, lessonFile, lessonFiles, lessonIllustration, postponeLesson, removeLessonIllustration } from "../services/lesson-files.js";
import { AiNotConfiguredError, BudgetExceededError } from "../ai/openrouter.js";
import { lessonsFor, parseProgression, resetTeacherCurriculum, saveTeacherCurriculum, setCurriculumPosition } from "../services/curriculum.js";
import { lessonUnits } from "../services/units.js";
import { buildLessonDocument, composeLessonDoc, partPreviews, previewOf, type ComposeOptions } from "../services/exports.js";
import { prepLayoutSchema, type PrepLayout } from "../services/layout.js";
import { isStoredUrl } from "../services/storage.js";
import { toMe } from "./auth.js";

export const teacherRouter = Router();
teacherRouter.use(requireAuth, requireVerifiedEmail);

const uid = (req: unknown) => (req as AuthedRequest).userId;
const localDate = z.string().refine(isLocalDate, "Date attendue au format AAAA-MM-JJ");

async function profileOf(userId: string) {
  const profile = await TeacherProfile.findOne({ userId }).lean();
  if (!profile) throw badRequest("PROFILE_REQUIRED", "Complète d'abord ton profil pédagogique");
  return profile;
}

function assertTeaches(profile: { assignments: { classLevel: string }[] }, classLevel: string) {
  if (!profile.assignments.some((a) => a.classLevel === classLevel)) {
    throw badRequest("CLASS_NOT_ASSIGNED", "Cette classe ne fait pas partie de ton profil");
  }
}

/* ───────────── Profil ───────────── */

/** Export complet de mes données (droit d'accès et de portabilité). */
teacherRouter.get(
  "/me/export",
  ah(async (req, res) => {
    const data = await exportAccount(uid(req));
    res.setHeader("Content-Disposition", `attachment; filename="pedago-mes-donnees-${new Date().toISOString().slice(0, 10)}.json"`);
    res.setHeader("Cache-Control", "no-store");
    res.json(data);
  })
);

teacherRouter.get(
  "/me",
  ah(async (req, res) => {
    const [user, profile] = await Promise.all([User.findById(uid(req)).lean(), TeacherProfile.findOne({ userId: uid(req) }).lean()]);
    if (!user) throw notFound();
    res.json(toMe(user, profile));
  })
);

const profileSchema = z
  .object({
    subsystem: z.enum(["francophone", "anglophone"]),
    teachingLanguage: z.enum(["fr", "en"]),
    schoolName: z.string().trim().max(160).nullish().transform((v) => v || undefined),
    region: z.string().trim().max(80).nullish().transform((v) => v || undefined),
    division: z.string().trim().max(80).nullish().transform((v) => v || undefined),
    schoolYear: z.string().regex(/^\d{4}-\d{4}$/),
    assignments: z
      .array(z.object({ classLevel: z.enum(ALL_CLASS_LEVELS), subjects: z.array(z.string().max(40)).min(1).max(20) }))
      .min(1)
      .max(6),
    preferences: z
      .object({
        difficulty: z.enum(["easy", "standard", "advanced"]).default("standard"),
        illustrationLevel: z.enum(["simple", "standard", "detailed"]).default("simple"),
        wifiOnlyDownloads: z.boolean().default(false),
        lowInkExports: z.boolean().default(true),
        pushReminders: z.boolean().default(true),
      })
      .partial()
      .optional(),
  })
  .refine((p) => p.assignments.every((a) => (CLASS_LEVELS[p.subsystem] as readonly string[]).includes(a.classLevel)), {
    message: "Les classes doivent appartenir au sous-système choisi",
  });

/** Langue de l'interface (choisie juste après la connexion, modifiable dans Moi). */
teacherRouter.put(
  "/me/language",
  validate(z.object({ uiLanguage: z.enum(["fr", "en"]) })),
  ah(async (req, res) => {
    await User.updateOne({ _id: uid(req) }, { uiLanguage: req.body.uiLanguage });
    res.json({ uiLanguage: req.body.uiLanguage });
  })
);

teacherRouter.put(
  "/me/profile",
  validate(profileSchema),
  ah(async (req, res) => {
    const body = req.body as z.infer<typeof profileSchema>;
    const existing = await TeacherProfile.findOne({ userId: uid(req) });
    // Valeurs par défaut explicites, puis préférences existantes, puis nouvelles (fusion sur des objets simples).
    const current = (existing?.toObject().preferences ?? {}) as Record<string, unknown>;
    const preferences = { difficulty: "standard", illustrationLevel: "simple", wifiOnlyDownloads: false, lowInkExports: true, ...current, ...(body.preferences ?? {}) };
    const profile = await TeacherProfile.findOneAndUpdate(
      { userId: uid(req) },
      { ...body, preferences, $setOnInsert: { userId: uid(req) }, onboardingCompletedAt: existing?.onboardingCompletedAt ?? new Date() },
      { upsert: true, new: true, runValidators: true }
    ).lean();
    const user = await User.findById(uid(req)).lean();
    res.json(toMe(user, profile));
  })
);

/* ───────────── Référentiel (lecture) ───────────── */

teacherRouter.get(
  "/subjects",
  validate(z.object({ subsystem: z.enum(["francophone", "anglophone"]) }), "query"),
  ah(async (req, res) => {
    const subjects = await Subject.find({ subsystem: req.query.subsystem }).sort({ order: 1 }).select("-__v").lean();
    res.set("Cache-Control", "public, max-age=3600").json(subjects);
  })
);

/* ───────────── Emploi du temps ───────────── */

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Heure attendue au format HH:MM");
const noOverlap = (items: { weekday: number; start: string; end: string }[]) => {
  for (const a of items) for (const b of items) if (a !== b && a.weekday === b.weekday && a.start < b.end && b.start < a.end) return false;
  return true;
};
const timetableSchema = z
  .object({
    classLevel: z.enum(ALL_CLASS_LEVELS),
    slots: z
      .array(
        z.object({
          weekday: z.number().int().min(1).max(6),
          start: hhmm,
          end: hhmm,
          subjectCode: z.string().max(40),
          room: z.string().trim().max(80).nullish(),
          label: z.string().trim().max(120).nullish(),
        })
      )
      .max(80)
      .refine((slots) => slots.every((s) => minutesBetween(s.start, s.end) > 0), "Chaque créneau doit finir après son début"),
    /** Pauses et séances particulières : facultatives (gardées telles quelles si absentes). */
    extras: z
      .array(z.object({ weekday: z.number().int().min(1).max(6), start: hhmm, end: hhmm, kind: z.enum(["break", "special"]), label: z.string().trim().min(1).max(120) }))
      .max(40)
      .optional(),
  })
  .refine((t) => noOverlap([...t.slots, ...(t.extras ?? [])]), "Deux créneaux se chevauchent");

teacherRouter.get(
  "/timetable/:classLevel",
  ah(async (req, res) => {
    const profile = await profileOf(uid(req));
    const tt = await Timetable.findOne({ teacherId: uid(req), classLevel: req.params.classLevel, schoolYear: profile.schoolYear }).lean();
    if (!tt) return res.json({ classLevel: req.params.classLevel, slots: [], extras: [], version: 0, source: null, history: [] });
    res.json({
      classLevel: tt.classLevel,
      schoolYear: tt.schoolYear,
      version: tt.version,
      source: tt.source ?? "manual",
      importId: tt.importId ?? null,
      slots: tt.slots,
      extras: tt.extras ?? [],
      updatedAt: tt.updatedAt,
      // Historique résumé (les créneaux des anciennes versions restent dans l'export des données).
      history: (tt.history ?? []).map((h) => ({ version: h.version, source: h.source, savedAt: h.savedAt, slots: h.slots?.length ?? 0 })).reverse(),
    });
  })
);

teacherRouter.put(
  "/timetable",
  validate(timetableSchema),
  ah(async (req, res) => {
    const profile = await profileOf(uid(req));
    const { classLevel, slots, extras } = req.body as z.infer<typeof timetableSchema>;
    assertTeaches(profile, classLevel);
    const today = typeof req.query.today === "string" && isLocalDate(req.query.today) ? req.query.today : new Date().toISOString().slice(0, 10);
    const current = extras ? null : await Timetable.findOne({ teacherId: uid(req), classLevel, schoolYear: profile.schoolYear }).select("extras").lean();
    // Nouvelle version (l'ancienne va dans l'historique) ; les séances futures « prévues » sont recalculées.
    const tt = await saveTimetableVersion(
      uid(req),
      classLevel,
      profile.schoolYear,
      { slots: slots.map((s) => ({ ...s, room: s.room ?? null, label: s.label ?? null })), extras: extras ?? current?.extras ?? [], source: "manual" },
      today
    );
    res.json(tt);
  })
);

/* ───────────── Importer mon programme (emploi du temps + curriculum) ───────────── */

const programUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PROGRAM_IMPORT_MAX_BYTES, files: PROGRAM_IMPORT_MAX_FILES, fields: 6, fieldSize: 4096 } });
const declaredSchema = z.enum(["timetable", "curriculum", "auto"]);
const importId = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, "Identifiant invalide") });
const todayQuery = z.object({ today: localDate.optional() });
const todayOf = (q: unknown) => (q as { today?: string }).today ?? new Date().toISOString().slice(0, 10);

/**
 * Envoi des documents (1 à 8 fichiers : photos, PDF, Word, Excel). Réponse immédiate (202) :
 * la lecture se fait en arrière-plan, l'app suit l'avancement avec GET /program-imports/:id.
 */
teacherRouter.post(
  "/program-imports",
  (req, res, next) =>
    programUpload.array("files", PROGRAM_IMPORT_MAX_FILES)(req, res, (err: unknown) => {
      const code = (err as { code?: string } | undefined)?.code;
      if (!err) return next();
      if (code === "LIMIT_FILE_SIZE") return next(badRequest("FILE_TOO_LARGE", "Un fichier est trop lourd (10 Mo maximum)"));
      if (code === "LIMIT_FILE_COUNT") return next(badRequest("TOO_MANY_FILES", `${PROGRAM_IMPORT_MAX_FILES} fichiers au plus par import`));
      next(badRequest("UPLOAD_INVALID", "Envoi invalide"));
    }),
  ah(async (req, res) => {
    const files = ((req as typeof req & { files?: Express.Multer.File[] }).files ?? []) as Express.Multer.File[];
    const body = z
      .object({
        classLevel: z.enum(ALL_CLASS_LEVELS),
        /** Catégorie annoncée pour chaque fichier, dans l'ordre (JSON), ou une seule pour tous. */
        declared: z
          .string()
          .max(400)
          .optional()
          .transform((v, ctx) => {
            if (!v) return [] as z.infer<typeof declaredSchema>[];
            try {
              const parsed = JSON.parse(v);
              return z.array(declaredSchema).max(PROGRAM_IMPORT_MAX_FILES).parse(Array.isArray(parsed) ? parsed : [parsed]);
            } catch {
              const one = declaredSchema.safeParse(v);
              if (one.success) return [one.data];
              ctx.addIssue({ code: "custom", message: "Catégorie de document inconnue" });
              return z.NEVER;
            }
          }),
      })
      .parse(req.body ?? {});
    const profile = await profileOf(uid(req));
    assertTeaches(profile, body.classLevel);
    const { imp, jobId } = await createProgramImport({
      teacherId: uid(req),
      classLevel: body.classLevel,
      schoolYear: profile.schoolYear,
      files: files.map((f, i) => ({ buffer: f.buffer, name: Buffer.from(f.originalname, "latin1").toString("utf8") || `document-${i + 1}`, declared: body.declared[i] ?? body.declared[0] ?? "auto" })),
    });
    runJobNow(jobId);
    res.status(202).json(await importView(imp, todayOf(req.query)));
  })
);

teacherRouter.get(
  "/program-imports",
  ah(async (req, res) => {
    res.json(await listImports(uid(req)));
  })
);

teacherRouter.get(
  "/program-imports/:id",
  validate(importId, "params"),
  validate(todayQuery, "query"),
  ah(async (req, res) => {
    res.set("Cache-Control", "no-store").json(await getImport(uid(req), String(req.params.id), todayOf(req.query)));
  })
);

teacherRouter.patch(
  "/program-imports/:id/draft",
  validate(importId, "params"),
  validate(todayQuery, "query"),
  validate(draftPatchSchema),
  ah(async (req, res) => {
    res.json(await patchDraft(uid(req), String(req.params.id), req.body, todayOf(req.query)));
  })
);

teacherRouter.post(
  "/program-imports/:id/validate",
  validate(importId, "params"),
  validate(z.object({ today: localDate })),
  ah(async (req, res) => {
    res.json(await validateImport(uid(req), String(req.params.id), req.body.today));
  })
);

teacherRouter.post(
  "/program-imports/:id/retry",
  validate(importId, "params"),
  ah(async (req, res) => {
    runJobNow(await retryImport(uid(req), String(req.params.id)));
    res.status(202).json(await getImport(uid(req), String(req.params.id), todayOf(req.query)));
  })
);

teacherRouter.delete(
  "/program-imports/:id",
  validate(importId, "params"),
  ah(async (req, res) => {
    await cancelImport(uid(req), String(req.params.id));
    res.status(204).end();
  })
);

/* ───────────── Programme du jour / plage ───────────── */

async function resourcesFor(nodeIds: unknown[], prefs: { difficulty?: string; illustrationLevel?: string }) {
  const fields = "_id nodeId type title difficulty illustrationLevel contentVersion assets.pdf.sizeBytes assets.docx.sizeBytes";
  // En parallèle : ressources des leçons elles-mêmes, et leçons personnelles rattachées au programme officiel.
  const [own, direct] = await Promise.all([
    CurriculumNode.find({ _id: { $in: nodeIds }, matchedNodeId: { $ne: null } }).select("_id matchedNodeId").lean(),
    Resource.find({ nodeId: { $in: nodeIds }, status: "PUBLISHED" }).select(fields).lean(),
  ]);
  const alias = new Map(own.map((n) => [String(n.matchedNodeId), String(n._id)]));
  // Seulement si l'enseignant a sa propre progression : ressources des leçons officielles correspondantes.
  const matched = own.length ? await Resource.find({ nodeId: { $in: own.map((n) => n.matchedNodeId) }, status: "PUBLISHED" }).select(fields).lean() : [];
  const resources = [...direct, ...matched];
  const byNode = new Map<string, typeof resources>();
  for (const r of resources) {
    const key = alias.get(String(r.nodeId)) ?? String(r.nodeId);
    const list = byNode.get(key) ?? [];
    list.push(r);
    byNode.set(key, list);
  }
  // Pour chaque type, on garde la variante la plus proche des préférences de l'enseignant.
  const score = (r: (typeof resources)[number]) =>
    (r.difficulty === prefs.difficulty ? 2 : r.difficulty === "standard" ? 1 : 0) +
    (r.illustrationLevel === prefs.illustrationLevel ? 1 : 0);
  const out = new Map<string, unknown[]>();
  for (const [node, list] of byNode) {
    const best = new Map<string, (typeof resources)[number]>();
    for (const r of list) {
      const cur = best.get(r.type);
      if (!cur || score(r) > score(cur)) best.set(r.type, r);
    }
    out.set(
      node,
      [...best.values()].map((r) => ({
        id: String(r._id),
        type: r.type,
        title: r.title,
        difficulty: r.difficulty,
        illustrationLevel: r.illustrationLevel,
        contentVersion: r.contentVersion,
        pdfBytes: r.assets?.pdf?.sizeBytes ?? null,
        docxBytes: r.assets?.docx?.sizeBytes ?? null,
      }))
    );
  }
  return out;
}

const rangeSchema = z.object({ from: localDate, to: localDate, classLevel: z.enum(ALL_CLASS_LEVELS).optional() });

teacherRouter.get(
  "/planning",
  validate(rangeSchema, "query"),
  ah(async (req, res) => {
    const { from, to, classLevel } = req.query as unknown as z.infer<typeof rangeSchema>;
    if (from > to || addDays(from, 120) < to) throw badRequest("BAD_RANGE", "Plage de dates invalide (120 jours maximum)");
    const profile = await profileOf(uid(req));
    const classes = classLevel ? [classLevel] : profile.assignments.map((a) => a.classLevel);
    for (const c of classes) {
      assertTeaches(profile, c);
      await ensurePlan(uid(req), c, profile.schoolYear, from, to);
    }
    const lessons = await LessonInstance.find({ teacherId: uid(req), classLevel: { $in: classes }, date: { $gte: from, $lte: to } })
      .sort({ date: 1, start: 1 })
      .lean();
    const nodeIds = [...new Set(lessons.map((l) => String(l.nodeId)))];
    const [nodes, resources, units] = await Promise.all([
      CurriculumNode.find({ _id: { $in: nodeIds } }).select("title objectives durationMin subjectCode term").lean(),
      resourcesFor(nodeIds, profile.preferences ?? {}),
      lessonUnits(nodeIds),
    ]);
    const nodeMap = new Map(nodes.map((n) => [String(n._id), n]));
    res.json({
      from,
      to,
      lessons: lessons.map((l) => {
        const node = nodeMap.get(String(l.nodeId));
        return {
          id: String(l._id),
          date: l.date,
          start: l.start,
          end: l.end,
          classLevel: l.classLevel,
          subjectCode: l.subjectCode,
          status: l.status,
          origin: l.origin,
          rev: l.rev,
          remainingObjectives: l.remainingObjectives ?? [],
          node: node
            ? { id: String(node._id), title: node.title, objectives: node.objectives, durationMin: node.durationMin, term: node.term, unit: units.get(String(node._id)) ?? null }
            : null,
          resources: resources.get(String(l.nodeId)) ?? [],
        };
      }),
    });
  })
);

/* ───────────── Synchronisation hors connexion (idempotente) ───────────── */

const eventSchema = z.object({
  opId: z.string().min(8).max(64),
  lessonId: z.string().regex(/^[a-f\d]{24}$/i),
  status: z.enum(["done", "partial", "missed"]),
  objectivesDone: z.array(z.number().int().min(0).max(50)).max(50).optional(),
  durationMin: z.number().int().min(0).max(600).optional(),
  difficulties: z.string().max(1000).optional(),
  toRedo: z.string().max(1000).optional(),
  note: z.string().max(2000).optional(),
  recordedAt: z.string().datetime(),
});

teacherRouter.post(
  "/sync/events",
  validate(z.object({ events: z.array(eventSchema).min(1).max(200) })),
  ah(async (req, res) => {
    const teacherId = uid(req);
    const events = (req.body.events as z.infer<typeof eventSchema>[]).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    // Autorisation par objet : seules les séances de l'enseignant sont acceptées.
    const owned = await LessonInstance.find({ _id: { $in: events.map((e) => e.lessonId) }, teacherId })
      .populate<{ nodeId: { _id: unknown; objectives: string[] } }>("nodeId", "objectives")
      .lean();
    const lessons = new Map(owned.map((l) => [String(l._id), l]));
    const acks: { opId: string; status: "applied" | "duplicate" | "rejected"; reason?: string }[] = [];

    const valid = events.filter((e) => {
      if (lessons.has(e.lessonId)) return true;
      acks.push({ opId: e.opId, status: "rejected", reason: "LESSON_NOT_FOUND" });
      return false;
    });

    // 1. Doublons : opId déjà reçu précédemment, ou répété dans ce même lot (seule la 1re occurrence compte).
    const known = new Set(
      (await ProgressEvent.find({ teacherId, opId: { $in: valid.map((e) => e.opId) } }).select("opId -_id").lean()).map((e) => e.opId)
    );
    const duplicates = new Set<number>();
    const fresh: typeof valid = [];
    const seen = new Set<string>();
    valid.forEach((e, i) => {
      if (known.has(e.opId) || seen.has(e.opId)) duplicates.add(i);
      else {
        seen.add(e.opId);
        fresh.push(e);
      }
    });
    if (fresh.length) {
      try {
        await ProgressEvent.insertMany(fresh.map((e) => ({ ...e, teacherId, recordedAt: new Date(e.recordedAt) })), { ordered: false });
      } catch (err: any) {
        // Course entre deux envois simultanés : la contrainte d'unicité garantit qu'aucun événement n'est compté deux fois.
        if (!(err?.writeErrors ?? []).every((we: any) => (we.code ?? we.err?.code) === 11000)) throw err;
      }
    }
    valid.forEach((e, i) => acks.push({ opId: e.opId, status: duplicates.has(i) ? "duplicate" : "applied" }));

    // 2. Pour chaque séance touchée, l'état reflète l'événement le plus récent (une seule requête).
    const touched = [...new Set(fresh.map((e) => e.lessonId))];
    if (touched.length) {
      const latest = await ProgressEvent.aggregate<{ _id: unknown; ev: { status: "done" | "partial" | "missed"; objectivesDone?: number[] } }>([
        { $match: { teacherId: owned[0].teacherId, lessonId: { $in: touched.map((id) => owned.find((l) => String(l._id) === id)!._id) } } },
        { $sort: { recordedAt: -1 } },
        { $group: { _id: "$lessonId", ev: { $first: "$$ROOT" } } },
      ]);
      const lessonOps: any[] = [];
      const catchOps: any[] = [];
      for (const { _id, ev } of latest) {
        const lesson = lessons.get(String(_id))!;
        const total = lesson.nodeId?.objectives?.length ?? 0;
        const all = [...Array(total).keys()];
        const remaining = ev.status === "partial" ? all.filter((i) => !(ev.objectivesDone ?? []).includes(i)) : ev.status === "missed" ? all : [];
        lessonOps.push({ updateOne: { filter: { _id, teacherId }, update: { status: ev.status, remainingObjectives: remaining, $inc: { rev: 1 } } } });
        if (ev.status === "done") {
          catchOps.push({ updateOne: { filter: { teacherId, lessonId: _id, status: "open" }, update: { status: "resolved" } } });
          // Une séance de rattrapage faite clôt l'élément d'origine.
          if (lesson.catchUpOf) catchOps.push({ updateOne: { filter: { teacherId, lessonId: lesson.catchUpOf }, update: { status: "resolved" } } });
        } else {
          catchOps.push({
            updateOne: {
              filter: { teacherId, lessonId: _id },
              update: {
                $set: { reason: ev.status, remainingObjectives: remaining, status: "open" },
                $setOnInsert: { nodeId: lesson.nodeId?._id, classLevel: lesson.classLevel, subjectCode: lesson.subjectCode },
              },
              upsert: true,
            },
          });
        }
      }
      await Promise.all([
        lessonOps.length ? LessonInstance.bulkWrite(lessonOps, { ordered: false }) : null,
        catchOps.length ? CatchUpItem.bulkWrite(catchOps, { ordered: false }) : null,
      ]);
    }
    res.json({ acks, serverTime: new Date().toISOString() });
  })
);

/* ───────────── Rattrapage ───────────── */

teacherRouter.get(
  "/catchup",
  ah(async (req, res) => {
    const items = await CatchUpItem.find({ teacherId: uid(req), status: "open" })
      .sort({ createdAt: 1 })
      .populate<{ nodeId: { title: string; objectives: string[] } }>("nodeId", "title objectives")
      .populate<{ lessonId: { date: string; start: string } }>("lessonId", "date start")
      .lean();
    const units = await lessonUnits(items.map((i) => String((i.nodeId as { _id?: unknown })?._id ?? "")).filter(Boolean));
    res.json(
      items.map((i) => ({
        unit: units.get(String((i.nodeId as { _id?: unknown })?._id ?? "")) ?? null,
        id: String(i._id),
        reason: i.reason,
        classLevel: i.classLevel,
        subjectCode: i.subjectCode,
        title: i.nodeId?.title,
        objectives: i.nodeId?.objectives ?? [],
        remainingObjectives: i.remainingObjectives ?? [],
        originalDate: i.lessonId?.date,
      }))
    );
  })
);

teacherRouter.get(
  "/catchup/:id/options",
  validate(z.object({ today: localDate }), "query"),
  ah(async (req, res) => {
    const out = await proposeCatchUp(uid(req), String(req.params.id), String(req.query.today));
    if (!out) throw notFound("Élément de rattrapage introuvable");
    res.json(out.options);
  })
);

teacherRouter.post(
  "/catchup/:id/apply",
  validate(
    z.object({ kind: z.enum(["insert_next_slot", "split_two_slots", "replace_low_priority", "drop"]), lessonId: z.string().regex(/^[a-f\d]{24}$/i).optional() })
  ),
  ah(async (req, res) => {
    const out = await applyCatchUp(uid(req), String(req.params.id), req.body.kind, req.body.lessonId);
    if (!out) throw badRequest("CATCHUP_NOT_APPLICABLE", "Cette proposition n'est plus valable, actualise la liste");
    res.json(out);
  })
);

/* ───────────── Progression annuelle & cahier de textes ───────────── */

teacherRouter.get(
  "/progress/coverage",
  validate(z.object({ classLevel: z.enum(ALL_CLASS_LEVELS), today: localDate }), "query"),
  ah(async (req, res) => {
    const { classLevel, today } = req.query as { classLevel: string; today: string };
    const profile = await profileOf(uid(req));
    assertTeaches(profile, classLevel);
    const subjects = profile.assignments.find((a) => a.classLevel === classLevel)?.subjects ?? [];
    const [bySubject, lessons] = await Promise.all([
      lessonsFor(uid(req), classLevel, subjects),
      LessonInstance.find({ teacherId: uid(req), classLevel }).select("nodeId status date subjectCode").lean(),
    ]);
    const nodes = [...bySubject.values()].flatMap((v) => v.nodes);
    const statusByNode = new Map<string, string>();
    for (const n of nodes) if ((n as { alreadyTaught?: boolean }).alreadyTaught) statusByNode.set(String(n._id), "done");
    const lateNodes = new Set<string>();
    for (const l of lessons) {
      const k = String(l.nodeId);
      const prev = statusByNode.get(k);
      if (l.status === "done" || (l.status === "partial" && prev !== "done") || !prev) statusByNode.set(k, l.status);
      if (l.date < today && l.status === "planned") lateNodes.add(k);
    }
    const summary = subjects.map((subjectCode) => {
      const list = nodes.filter((n) => n.subjectCode === subjectCode);
      const count = (s: string) => list.filter((n) => statusByNode.get(String(n._id)) === s).length;
      const done = count("done");
      const plannedUntilToday = lessons.filter((l) => l.subjectCode === subjectCode && l.date <= today && l.status !== "cancelled").length;
      return {
        subjectCode,
        total: list.length,
        done,
        partial: count("partial"),
        missed: count("missed"),
        notStarted: list.filter((n) => !statusByNode.has(String(n._id)) || statusByNode.get(String(n._id)) === "planned").length,
        unreported: list.filter((n) => lateNodes.has(String(n._id))).length,
        /** positif = en retard sur sa propre progression, en nombre de séances */
        delay: Math.max(0, plannedUntilToday - done - count("partial")),
        byTerm: [1, 2, 3].map((term) => {
          const t = list.filter((n) => n.term === term);
          return { term, total: t.length, done: t.filter((n) => statusByNode.get(String(n._id)) === "done").length };
        }),
      };
    });
    res.json({ classLevel, subjects: summary });
  })
);

teacherRouter.get(
  "/progress/logbook",
  validate(rangeSchema, "query"),
  ah(async (req, res) => {
    const { from, to } = req.query as unknown as z.infer<typeof rangeSchema>;
    const lessons = await LessonInstance.find({ teacherId: uid(req), date: { $gte: from, $lte: to }, status: { $in: ["done", "partial", "missed"] } })
      .sort({ date: 1, start: 1 })
      .populate<{ nodeId: { title: string; objectives: string[] } }>("nodeId", "title objectives")
      .lean();
    const events = await ProgressEvent.find({ teacherId: uid(req), lessonId: { $in: lessons.map((l) => l._id) } })
      .sort({ recordedAt: -1 })
      .lean();
    const lastEvent = new Map<string, (typeof events)[number]>();
    for (const e of events) if (!lastEvent.has(String(e.lessonId))) lastEvent.set(String(e.lessonId), e);
    res.json(
      lessons.map((l) => {
        const e = lastEvent.get(String(l._id));
        return {
          date: l.date,
          start: l.start,
          end: l.end,
          classLevel: l.classLevel,
          subjectCode: l.subjectCode,
          title: l.nodeId?.title,
          status: l.status,
          objectives: (l.nodeId?.objectives ?? []).map((o, i) => ({ text: o, done: e?.objectivesDone?.includes(i) ?? l.status === "done" })),
          durationMin: e?.durationMin ?? null,
          note: e?.note ?? null,
          difficulties: e?.difficulties ?? null,
          toRedo: e?.toRedo ?? null,
        };
      })
    );
  })
);

/** Grille de progression : chaque leçon de l'année et son état (pour l'affichage en tuiles). */
teacherRouter.get(
  "/progress/grid",
  validate(z.object({ classLevel: z.enum(ALL_CLASS_LEVELS) }), "query"),
  ah(async (req, res) => {
    const classLevel = String(req.query.classLevel);
    const profile = await profileOf(uid(req));
    assertTeaches(profile, classLevel);
    const subjects = profile.assignments.find((a) => a.classLevel === classLevel)?.subjects ?? [];
    const [bySubject, lessons] = await Promise.all([
      lessonsFor(uid(req), classLevel, subjects),
      LessonInstance.find({ teacherId: uid(req), classLevel }).select("nodeId status").lean(),
    ]);
    const nodes = [...bySubject.values()].flatMap((v) => v.nodes);
    const rank: Record<string, number> = { done: 4, partial: 3, missed: 2, planned: 1 };
    const best = new Map<string, string>();
    for (const n of nodes) if ((n as { alreadyTaught?: boolean }).alreadyTaught) best.set(String(n._id), "done");
    for (const l of lessons) {
      const k = String(l.nodeId);
      if ((rank[l.status] ?? 0) > (rank[best.get(k) ?? ""] ?? 0)) best.set(k, l.status);
    }
    res.json(
      subjects.map((subjectCode) => ({
        subjectCode,
        source: bySubject.get(subjectCode)?.source ?? "official",
        lessons: nodes
          .filter((n) => n.subjectCode === subjectCode)
          .map((n) => ({ id: String(n._id), title: n.title, order: n.order, term: n.term ?? null, status: best.get(String(n._id)) ?? "none" })),
      }))
    );
  })
);


/* ───────────── Ma progression (curriculum personnel) ───────────── */

const classSubject = z.object({ classLevel: z.enum(ALL_CLASS_LEVELS), subjectCode: z.string().max(40) });

teacherRouter.get(
  "/curriculum",
  validate(classSubject, "query"),
  ah(async (req, res) => {
    const { classLevel, subjectCode } = req.query as { classLevel: string; subjectCode: string };
    const profile = await profileOf(uid(req));
    assertTeaches(profile, classLevel);
    const entry = (await lessonsFor(uid(req), classLevel, [subjectCode])).get(subjectCode)!;
    const [units, position] = await Promise.all([
      lessonUnits(entry.nodes.map((n) => String(n._id))),
      CurriculumPosition.findOne({ teacherId: uid(req), classLevel, subjectCode }).select("nodeId history").lean(),
    ]);
    res.json({
      source: entry.source,
      position: entry.position ? { nodeId: entry.position.nodeId, canUndo: true, previous: position?.history.length ?? 0 } : null,
      lessons: entry.nodes.map((n) => ({
        unit: units.get(String(n._id)) ?? null,
        id: String(n._id),
        title: n.title,
        objectives: n.objectives ?? [],
        order: n.order,
        term: n.term ?? null,
        alreadyTaught: Boolean((n as { alreadyTaught?: boolean }).alreadyTaught),
        hasLibrary: entry.source === "official" || Boolean((n as { matchedNodeId?: unknown }).matchedNodeId),
      })),
    });
  })
);

/** Aperçu sans enregistrement : l'enseignant vérifie la liste lue avant de valider. */
teacherRouter.post(
  "/curriculum/parse",
  validate(z.object({ text: z.string().min(3).max(60_000) })),
  ah(async (req, res) => {
    res.json({ lessons: parseProgression(req.body.text) });
  })
);

teacherRouter.put(
  "/curriculum",
  validate(
    classSubject.extend({
      lessons: z
        .array(z.object({ title: z.string().trim().min(2).max(200), objectives: z.array(z.string().max(300)).max(10).default([]), term: z.number().int().min(1).max(3).nullable().default(null), week: z.number().int().min(1).max(60).nullable().default(null) }))
        .min(1)
        .max(400),
      startAt: z.number().int().min(0).max(400).default(0),
      today: localDate,
    })
  ),
  ah(async (req, res) => {
    const { classLevel, subjectCode, lessons, startAt, today } = req.body;
    const profile = await profileOf(uid(req));
    assertTeaches(profile, classLevel);
    res.json(await saveTeacherCurriculum(uid(req), classLevel, subjectCode, lessons, today, startAt));
  })
);

/**
 * « Où j'en suis » : la leçon où l'enseignant se trouve dans une matière (tout ce qui précède compte comme fait,
 * sans bilan). `nodeId: null` revient à la position précédente. Recalcul déterministe, sans IA.
 */
teacherRouter.put(
  "/curriculum/position",
  validate(
    classSubject.extend({
      nodeId: z.string().regex(/^[a-f\d]{24}$/i).nullable(),
      today: localDate,
      now: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    })
  ),
  ah(async (req, res) => {
    const { classLevel, subjectCode, nodeId, today, now } = req.body;
    const profile = await profileOf(uid(req));
    assertTeaches(profile, classLevel);
    const out = await setCurriculumPosition({ teacherId: uid(req), classLevel, subjectCode, nodeId, today, now });
    if (!out) throw badRequest("BAD_POSITION", "Cette leçon ne fait pas partie de ton programme");
    res.json(out);
  })
);

/** Résumé de l'espace de l'enseignant (page de préparation après la configuration) : classes, matières, leçons, unités. */
teacherRouter.get(
  "/workspace",
  ah(async (req, res) => {
    const profile = await profileOf(uid(req));
    const classes = await Promise.all(
      profile.assignments.map(async (a) => {
        const [bySubject, timetable] = await Promise.all([
          lessonsFor(uid(req), a.classLevel, a.subjects),
          Timetable.findOne({ teacherId: uid(req), classLevel: a.classLevel, schoolYear: profile.schoolYear }).select("slots").lean(),
        ]);
        const subjects = await Promise.all(
          a.subjects.map(async (code) => {
            const e = bySubject.get(code)!;
            const units = await lessonUnits(e.nodes.map((n) => String(n._id)));
            return {
              subjectCode: code,
              source: e.source,
              lessons: e.nodes.length,
              taught: e.nodes.filter((n) => n.alreadyTaught).length,
              units: new Set([...units.values()].map((u) => u.id)).size,
              weeklySlots: timetable?.slots.filter((s) => s.subjectCode === code).length ?? 0,
            };
          })
        );
        return { classLevel: a.classLevel, subjects };
      })
    );
    res.json({ schoolYear: profile.schoolYear, subsystem: profile.subsystem, classes });
  })
);

teacherRouter.delete(
  "/curriculum",
  validate(classSubject.extend({ today: localDate }), "query"),
  ah(async (req, res) => {
    const { classLevel, subjectCode, today } = req.query as { classLevel: string; subjectCode: string; today: string };
    const profile = await profileOf(uid(req));
    assertTeaches(profile, classLevel);
    await resetTeacherCurriculum(uid(req), classLevel, subjectCode, today);
    res.status(204).end();
  })
);

/* ───────────── Mes fiches de préparation ───────────── */

const prepContent = z.object({
  objectives: z.array(z.string().max(400)).max(12).optional(),
  materials: z.array(z.string().max(300)).max(20).optional(),
  steps: z
    .array(z.object({ name: z.string().max(160), durationMin: z.number().int().min(1).max(120), teacherActivities: z.array(z.string().max(800)).max(15).default([]), learnerActivities: z.array(z.string().max(800)).max(15).default([]) }))
    .max(12)
    .optional(),
  writtenTrace: z.string().max(4000).optional(),
  exercises: z.array(z.object({ prompt: z.string().min(1).max(2000), answer: z.string().max(2000).default("") })).max(30).optional(),
  notes: z.string().max(6000).optional(),
  /** Rubriques propres à l'enseignant (« Domaine », « Prérequis »…), dans son vocabulaire. */
  extra: z.array(z.object({ label: z.string().trim().min(1).max(120), lines: z.array(z.string().max(800)).max(40) })).max(12).optional(),
});

async function ownNode(teacherId: string, nodeId: string) {
  // Une fiche se rattache à une leçon du programme officiel ou de la progression de l'enseignant lui-même.
  const node = await CurriculumNode.findOne({ _id: nodeId, $or: [{ ownerId: null }, { ownerId: teacherId }] }).lean();
  if (!node) throw notFound("Leçon introuvable");
  return node;
}

/** Liste des fiches de l'enseignant (titre et matière de la leçon), la plus récente d'abord. */
teacherRouter.get(
  "/preps",
  ah(async (req, res) => {
    const preps = await TeacherPrep.find({ teacherId: uid(req) }, { nodeId: 1, fileName: 1, updatedAt: 1 }).sort({ updatedAt: -1 }).limit(300).lean();
    const nodes = await CurriculumNode.find({ _id: { $in: preps.map((p) => p.nodeId) } }, { title: 1, subjectCode: 1, classLevel: 1, order: 1 }).lean();
    const byId = new Map(nodes.map((n) => [String(n._id), n]));
    res.json(
      preps.flatMap((p) => {
        const n = byId.get(String(p.nodeId));
        return n ? [{ nodeId: String(n._id), title: n.title, subjectCode: n.subjectCode, classLevel: n.classLevel, order: n.order, updatedAt: p.updatedAt }] : [];
      })
    );
  })
);

/**
 * Import d'une progression ou d'une fiche (PDF ou photo) : renvoie les données lues, sans rien enregistrer.
 * L'enseignant vérifie, puis valide avec PUT /curriculum ou PUT /preps/:nodeId.
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 4 } });
teacherRouter.post(
  "/imports",
  (req, res, next) =>
    upload.single("file")(req, res, (err: unknown) => {
      if (err) return next((err as { code?: string }).code === "LIMIT_FILE_SIZE" ? badRequest("FILE_TOO_LARGE", "Fichier trop lourd (10 Mo maximum)") : badRequest("UPLOAD_INVALID", "Envoi invalide"));
      next();
    }),
  ah(async (req, res) => {
    const kind = z.enum(["curriculum", "prep"]).safeParse(req.body?.kind);
    if (!kind.success) throw badRequest("IMPORT_KIND", "Type d'import inconnu");
    const file = (req as typeof req & { file?: Express.Multer.File }).file;
    if (!file) throw badRequest("FILE_REQUIRED", "Ajoute un PDF ou une photo");
    res.json(await analyzeImport({ teacherId: uid(req), kind: kind.data, buffer: file.buffer, name: file.originalname }));
  })
);

/* ───────────── Modèles de l'enseignant : sa fiche de préparation et son épreuve ───────────── */

/** Ce qui est enregistré : de quoi afficher « modèle enregistré » et son titre. */
function modelsOf(profile: { prepLayout?: unknown; examLayout?: unknown }) {
  const prep = profile.prepLayout as PrepLayout | null;
  const exam = profile.examLayout as { title?: string | null; itemLabel?: string } | null;
  return {
    prep: prep ? { title: prep.title ?? null, sections: prep.sections?.length ?? 0 } : null,
    exam: exam ? { title: exam.title ?? null, itemLabel: exam.itemLabel ?? "Exercice" } : null,
  };
}

teacherRouter.get(
  "/models",
  ah(async (req, res) => {
    res.json(modelsOf(await profileOf(uid(req))));
  })
);

/** Fiche ou épreuve de l'enseignant (PDF ou photo) : sa mise en page devient le modèle de ses documents. */
teacherRouter.post(
  "/models/:kind",
  (req, res, next) =>
    upload.single("file")(req, res, (err: unknown) => {
      if (err) return next((err as { code?: string }).code === "LIMIT_FILE_SIZE" ? badRequest("FILE_TOO_LARGE", "Fichier trop lourd (10 Mo maximum)") : badRequest("UPLOAD_INVALID", "Envoi invalide"));
      next();
    }),
  ah(async (req, res) => {
    const kind = z.enum(["prep", "exam"]).safeParse(req.params.kind);
    if (!kind.success) throw badRequest("MODEL_KIND", "Modèle inconnu");
    const file = (req as typeof req & { file?: Express.Multer.File }).file;
    if (!file) throw badRequest("FILE_REQUIRED", "Ajoute un PDF ou une photo");
    if (kind.data === "exam") {
      const out = await analyzeExamModel({ teacherId: uid(req), buffer: file.buffer, name: file.originalname });
      await TeacherProfile.updateOne({ userId: uid(req) }, { examLayout: out.layout });
    } else {
      const out = await analyzeImport({ teacherId: uid(req), kind: "prep", buffer: file.buffer, name: file.originalname });
      if (!out.layout?.sections?.length && !out.layout?.header?.length) throw new HttpError(422, "IMPORT_UNREADABLE", "Mise en page non reconnue. Essaie une photo plus nette ou un PDF.");
      // Seules les images d'en-tête (logo, armoiries) font partie du modèle ; les dessins de la leçon d'origine non.
      const headerImages = out.layout.images?.filter((i) => !i.anchor);
      await TeacherProfile.updateOne({ userId: uid(req) }, { prepLayout: { ...out.layout, images: headerImages?.length ? headerImages : undefined } });
    }
    res.json(modelsOf(await profileOf(uid(req))));
  })
);

/** Retire un modèle : la présentation par défaut reprend. */
teacherRouter.delete(
  "/models/:kind",
  ah(async (req, res) => {
    const kind = z.enum(["prep", "exam"]).safeParse(req.params.kind);
    if (!kind.success) throw badRequest("MODEL_KIND", "Modèle inconnu");
    await TeacherProfile.updateOne({ userId: uid(req) }, { [kind.data === "exam" ? "examLayout" : "prepLayout"]: null });
    res.json(modelsOf(await profileOf(uid(req))));
  })
);

teacherRouter.get(
  "/preps/:nodeId/preview",
  ah(async (req, res) => {
    const node = await ownNode(uid(req), String(req.params.nodeId));
    const [profile, user] = await Promise.all([profileOf(uid(req)), User.findById(uid(req)).lean()]);
    const today = new Date().toISOString().slice(0, 10);
    const { doc, usedPrep, usedLayout } = await composeLessonDoc({
      teacherId: uid(req),
      teacherName: user?.fullName ?? "",
      schoolName: profile.schoolName ?? "",
      lesson: { _id: node._id, nodeId: node._id, classLevel: node.classLevel, subjectCode: node.subjectCode, date: today, start: null, end: null },
      difficulty: "standard",
      illustrationLevel: profile.preferences?.illustrationLevel ?? "simple",
      includeAnswers: true,
      defaultLayout: (profile.prepLayout as PrepLayout | null) ?? null,
    lowInk: profile.preferences?.lowInkExports ?? true,
    });
    res.json({ ...previewOf(doc), usedPrep, usedLayout, adaptation: "not_needed", difficulty: "standard" });
  })
);

teacherRouter.get(
  "/preps/:nodeId",
  ah(async (req, res) => {
    await ownNode(uid(req), String(req.params.nodeId));
    const prep = await TeacherPrep.findOne({ teacherId: uid(req), nodeId: req.params.nodeId }).lean();
    res.json(prep ? { content: prep.content, layout: prep.layout ?? null, fileName: prep.fileName ?? null, fileUrl: prep.fileUrl ?? null, updatedAt: prep.updatedAt } : null);
  })
);

teacherRouter.put(
  "/preps/:nodeId",
  // Le fichier d'origine se désigne par l'identifiant de son dépôt : seul un fichier de l'enseignant lui-même est accepté.
  validate(z.object({ content: prepContent, uploadId: z.string().regex(/^[a-f\d]{24}$/i).optional(), layout: prepLayoutSchema.nullish() })),
  ah(async (req, res) => {
    await ownNode(uid(req), String(req.params.nodeId));
    const upload = req.body.uploadId ? await TeacherUpload.findOne({ _id: req.body.uploadId, teacherId: uid(req), kind: "prep" }).lean() : null;
    if (req.body.uploadId && !upload) throw notFound("Fichier introuvable");
    // Dessins de la fiche : seulement des fichiers stockés de l'enseignant lui-même (jamais une adresse libre).
    let layout = req.body.layout as PrepLayout | null | undefined;
    if (layout?.images?.length) {
      const urls = layout.images.map((i) => i.url);
      const own = new Set((await TeacherUpload.find({ teacherId: uid(req), url: { $in: urls } }).select("url").lean()).map((u) => u.url));
      const images = layout.images.filter((i) => own.has(i.url) && isStoredUrl(i.url));
      layout = { ...layout, images: images.length ? images : undefined };
    }
    const prep = await TeacherPrep.findOneAndUpdate(
      { teacherId: uid(req), nodeId: req.params.nodeId },
      { content: req.body.content, ...(layout !== undefined ? { layout } : {}), ...(upload ? { fileUrl: upload.url, fileName: upload.name ?? "fiche", fileMime: upload.mime } : {}) },
      { upsert: true, new: true }
    ).lean();
    // Le modèle de la dernière fiche importée devient celui de toutes les fiches de l'enseignant :
    // cartouche, rubriques, style et images d'en-tête (logo) — pas les dessins propres à cette leçon.
    if (layout) {
      const headerImages = layout.images?.filter((i) => !i.anchor);
      await TeacherProfile.updateOne({ userId: uid(req) }, { prepLayout: { ...layout, images: headerImages?.length ? headerImages : undefined } });
    }
    res.json({ content: prep.content, fileName: prep.fileName ?? null, updatedAt: prep.updatedAt });
  })
);

teacherRouter.delete(
  "/preps/:nodeId",
  ah(async (req, res) => {
    await TeacherPrep.deleteOne({ teacherId: uid(req), nodeId: req.params.nodeId });
    res.status(204).end();
  })
);

/**
 * Document de la séance : la fiche de l'enseignant d'abord, complétée par la bibliothèque
 * (variante la plus proche du niveau et des illustrations choisis), avec l'en-tête de la classe.
 */
const documentOptions = z.object({
  difficulty: z.enum(["easy", "standard", "advanced"]).optional(),
  illustrationLevel: z.enum(["simple", "standard", "detailed"]).optional(),
  includeAnswers: z.boolean().default(true),
});

/** Options de composition d'une séance (aperçu et PDF identiques) : modèle de l'enseignant compris. */
async function composeOptions(req: AuthedRequest, body: z.infer<typeof documentOptions>): Promise<ComposeOptions> {
  const lesson = await LessonInstance.findOne({ _id: req.params.lessonId, teacherId: uid(req) }).lean();
  if (!lesson) throw notFound("Séance introuvable");
  const [profile, user] = await Promise.all([profileOf(uid(req)), User.findById(uid(req)).lean()]);
  return {
    teacherId: uid(req),
    teacherName: user?.fullName ?? "",
    schoolName: profile.schoolName ?? "",
    lesson,
    // Réglages propres à la séance (modifiée avec l'IA) d'abord, puis préférences du profil.
    difficulty: body.difficulty ?? lesson.docOptions?.difficulty ?? profile.preferences?.difficulty ?? "standard",
    illustrationLevel: body.illustrationLevel ?? lesson.docOptions?.illustrationLevel ?? profile.preferences?.illustrationLevel ?? "simple",
    includeAnswers: body.includeAnswers,
    instruction: lesson.docOptions?.instruction ?? null,
    illustration: lesson.docOptions?.illustration?.url ? { url: lesson.docOptions.illustration.url, aspect: lesson.docOptions.illustration.aspect } : null,
    defaultLayout: (profile.prepLayout as PrepLayout | null) ?? null,
    examLayout: profile.examLayout ?? null,
  };
}

/* ───────────── Fiches prêtes des séances (téléchargement depuis chaque carte) ───────────── */

/** État des fiches d'une plage : taille exacte quand elle est prête ; les 7 prochains jours se préparent seuls. */
teacherRouter.get(
  "/lessons/files",
  validate(rangeSchema.extend({ today: localDate }), "query"),
  ah(async (req, res) => {
    const { from, to, today } = req.query as unknown as { from: string; to: string; today: string };
    if (from > to || addDays(from, 62) < to) throw badRequest("BAD_RANGE", "Plage de dates invalide (62 jours maximum)");
    res.set("Cache-Control", "no-store").json(await lessonFiles(uid(req), from, to, today));
  })
);

const lessonIdParam = z.object({ lessonId: z.string().regex(/^[a-f\d]{24}$/i, "Identifiant invalide") });

/** Fiche d'une séance : composée tout de suite si elle n'est pas encore prête. */
teacherRouter.post(
  "/lessons/:lessonId/file",
  validate(lessonIdParam, "params"),
  ah(async (req, res) => {
    res.json(await lessonFile(uid(req), String(req.params.lessonId)));
  })
);

/** Modifier la fiche de cette séance avec l'IA (niveau, illustrations, corrigés, demande libre) ou revenir au réglage du profil. */
teacherRouter.put(
  "/lessons/:lessonId/file/options",
  validate(lessonIdParam, "params"),
  validate(
    z.object({
      difficulty: z.enum(["easy", "standard", "advanced"]).optional(),
      illustrationLevel: z.enum(["simple", "standard", "detailed"]).optional(),
      includeAnswers: z.boolean().optional(),
      instruction: z.string().trim().max(400).nullish(),
      reset: z.boolean().optional(),
    })
  ),
  ah(async (req, res) => {
    res.json(await customizeLessonFile(uid(req), String(req.params.lessonId), req.body));
  })
);

/* ───────────── Notifications (cloche et push) ───────────── */

/** Enregistre le téléphone pour recevoir les notifications push (jeton Expo). */
teacherRouter.post(
  "/me/push-token",
  validate(z.object({ token: z.string().regex(/^(Exponent|Expo)PushToken\[[\w-]+\]$/, "Jeton de notification invalide"), platform: z.enum(["android", "ios"]) })),
  ah(async (req, res) => {
    await PushToken.updateOne({ token: req.body.token }, { userId: uid(req), platform: req.body.platform }, { upsert: true });
    res.status(204).end();
  })
);

/** Ce téléphone ne reçoit plus de notifications (déconnexion). */
teacherRouter.delete(
  "/me/push-token",
  validate(z.object({ token: z.string().max(200) })),
  ah(async (req, res) => {
    await PushToken.deleteOne({ token: req.body.token, userId: uid(req) });
    res.status(204).end();
  })
);

teacherRouter.get(
  "/notifications",
  ah(async (req, res) => {
    const items = await Notification.find({ userId: uid(req) }).sort({ createdAt: -1 }).limit(60).select("key kind title body href readAt createdAt").lean();
    res.json(items.map((n) => ({ id: String(n._id), key: n.key, kind: n.kind, title: n.title, body: n.body, href: n.href ?? null, read: !!n.readAt, at: n.createdAt })));
  })
);

teacherRouter.post(
  "/notifications/read",
  ah(async (req, res) => {
    await Notification.updateMany({ userId: uid(req), readAt: null }, { readAt: new Date() });
    res.status(204).end();
  })
);

teacherRouter.delete(
  "/notifications",
  ah(async (req, res) => {
    await Notification.deleteMany({ userId: uid(req) });
    res.status(204).end();
  })
);

/** Illustration de la fiche : celle en place et les brouillons à valider. */
teacherRouter.get(
  "/lessons/:lessonId/illustration",
  validate(lessonIdParam, "params"),
  ah(async (req, res) => {
    res.json(await lessonIllustration(uid(req), String(req.params.lessonId)));
  })
);

/** Nouveau brouillon d'illustration (l'IA lit la leçon et l'image actuelle ; la fiche ne change pas avant validation). */
teacherRouter.post(
  "/lessons/:lessonId/illustration",
  validate(lessonIdParam, "params"),
  validate(
    z.object({
      kind: z.enum(["schema", "color", "bw", "photo", "map"]),
      level: z.enum(["simple", "standard", "legend"]),
      color: z.boolean().default(true),
      legends: z.boolean().default(true),
      description: z.string().trim().min(10, "Décris l'illustration en une ou deux phrases").max(600),
      /** Retoucher ce brouillon plutôt que l'illustration actuelle. */
      fromDraftId: z.string().regex(/^[a-f\d]{12}$/).optional(),
    })
  ),
  ah(async (req, res) => {
    try {
      res.json(await createLessonIllustration(uid(req), String(req.params.lessonId), req.body));
    } catch (err) {
      if (err instanceof BudgetExceededError) throw new HttpError(503, "AI_BUDGET", "La création d'images est indisponible pour aujourd'hui. Réessaie demain.");
      if (err instanceof AiNotConfiguredError) throw new HttpError(503, "AI_NOT_CONFIGURED", "La création d'images demande l'IA, pas encore activée.");
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "AI_FAILED", "L'illustration n'a pas pu être créée. Réessaie avec une description plus simple.");
    }
  })
);

const draftParam = z.object({ lessonId: z.string().regex(/^[a-f\d]{24}$/i), draftId: z.string().regex(/^[a-f\d]{12}$/) });

/** Valider un brouillon : il entre dans la fiche (seule l'image change). */
teacherRouter.post(
  "/lessons/:lessonId/illustration/:draftId/accept",
  validate(draftParam, "params"),
  ah(async (req, res) => {
    res.json(await acceptLessonIllustration(uid(req), String(req.params.lessonId), String(req.params.draftId)));
  })
);

teacherRouter.delete(
  "/lessons/:lessonId/illustration/:draftId",
  validate(draftParam, "params"),
  ah(async (req, res) => {
    res.json(await discardIllustrationDraft(uid(req), String(req.params.lessonId), String(req.params.draftId)));
  })
);

teacherRouter.delete(
  "/lessons/:lessonId/illustration",
  validate(lessonIdParam, "params"),
  ah(async (req, res) => {
    res.json(await removeLessonIllustration(uid(req), String(req.params.lessonId)));
  })
);

/** Reporter une séance à une date ultérieure (sa leçon prend le premier créneau de la matière à partir de cette date). */
teacherRouter.post(
  "/lessons/:lessonId/postpone",
  validate(lessonIdParam, "params"),
  validate(z.object({ to: localDate, today: localDate })),
  ah(async (req, res) => {
    res.json(await postponeLesson(uid(req), String(req.params.lessonId), req.body.to, req.body.today));
  })
);

/** Aperçu fidèle : les blocs exacts que le PDF dessinera, au niveau demandé (adapté par l'IA si besoin). */
teacherRouter.post(
  "/lessons/:lessonId/preview",
  validate(documentOptions),
  ah(async (req, res) => {
    const opts = await composeOptions(req as AuthedRequest, req.body);
    const { doc, usedPrep, usedLibrary, usedLayout, adaptation } = await composeLessonDoc(opts);
    // Vignette et taille de l'épreuve et du corrigé : gardées avec l'aperçu dans le téléphone.
    const parts = await partPreviews(doc, { school: opts.schoolName, teacher: opts.teacherName, date: opts.lesson.date });
    res.json({ ...previewOf(doc), partPreviews: parts, usedPrep, usedLibrary, usedLayout, adaptation, difficulty: doc.difficulty });
  })
);

teacherRouter.post(
  "/lessons/:lessonId/document",
  validate(documentOptions.extend({ format: z.enum(["pdf", "docx"]).default("pdf"), part: z.enum(["fiche", "evaluation", "corrige"]).default("fiche") })),
  ah(async (req, res) => {
    if (req.body.part !== "fiche" && req.body.format !== "pdf") throw badRequest("BAD_FORMAT", "L'épreuve et le corrigé sont fournis en PDF");
    res.json(await buildLessonDocument({ ...(await composeOptions(req as AuthedRequest, req.body)), format: req.body.format, part: req.body.part }));
  })
);
