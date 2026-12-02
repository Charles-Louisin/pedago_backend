import PDFDocument from "pdfkit";
import { itemName, pointsText, type ExamLayout } from "./exam-layout.js";

/**
 * Épreuve d'évaluation et son corrigé, en deux PDF distincts, présentés comme une épreuve officielle
 * du primaire camerounais : en-tête bilingue République du Cameroun / MINEDUB, cadre de l'élève,
 * barème en marge de chaque exercice, lignes de réponse ; le corrigé reprend le barème et les critères
 * de correction de l'approche par compétences (pertinence, outils de la discipline, cohérence, règle des 2/3).
 */
export type ExamItem = { prompt: string; answer?: string; explanation?: string; points?: number; competency?: string; illustration?: string };
export type ExamDoc = {
  /** Leçon ou thème évalué. */
  title: string;
  classLabel: string;
  subjectLabel: string;
  durationMin?: number | null;
  competency?: string | null;
  items: ExamItem[];
  school?: string | null;
  teacher?: string | null;
  /** Date de l'évaluation (AAAA-MM-JJ) : sert aussi à l'année scolaire. */
  date?: string | null;
  sources?: string[];
  draftNote?: string;
  lowInk?: boolean;
  /** Corrigé des exercices d'application de la leçon (absents de la fiche de préparation). */
  practice?: ExamItem[];
  /** Modèle d'épreuve de l'enseignant ; absent : présentation PEDAGO (épreuve officielle MINEDUB). */
  layout?: ExamLayout | null;
  /** Trimestre de l'épreuve (pour {term} dans le titre du modèle). */
  term?: string | null;
};

const L = 50;
const W = 495.28;
const BOTTOM = 770;

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(".", ","));

/** Barème : celui de la ressource ; sans aucun barème, 20 points répartis également (arrondis au demi-point), signalé comme indicatif. */
export function scaleOf(items: ExamItem[], target = 20) {
  const given = items.every((i) => typeof i.points === "number" && i.points > 0);
  if (given) return { points: items.map((i) => i.points!), total: items.reduce((s, i) => s + i.points!, 0), indicative: false };
  const has = (i: ExamItem) => typeof i.points === "number" && i.points > 0;
  const known = items.filter(has);
  if (known.length) {
    // Barème partiel : les questions sans points se partagent ce qui manque pour arriver à 20 (sinon la moyenne des autres).
    const knownSum = known.reduce((s, i) => s + i.points!, 0);
    const missing = items.length - known.length;
    const share = Math.floor(((target - knownSum) / missing) * 2) / 2;
    const avg = Math.max(0.5, Math.round((knownSum / known.length) * 2) / 2);
    const each = share >= 0.5 ? share : avg;
    const points = items.map((i) => (has(i) ? i.points! : each));
    let rest = share >= 0.5 ? target - points.reduce((s, p) => s + p, 0) : 0;
    for (let k = 0; rest >= 0.5 && k < items.length; k++) if (!has(items[k])) (points[k] += 0.5), (rest -= 0.5);
    return { points, total: points.reduce((s, p) => s + p, 0), indicative: true };
  }
  const n = items.length || 1;
  const base = Math.floor((target / n) * 2) / 2;
  const points = items.map(() => base);
  let rest = target - base * n;
  for (let i = 0; rest >= 0.5 && i < n; i++, rest -= 0.5) points[i] += 0.5;
  return { points, total: points.reduce((s, p) => s + p, 0), indicative: true };
}

export function schoolYear(date?: string | null) {
  const d = date ? new Date(`${date}T12:00:00`) : new Date();
  const y = d.getFullYear();
  return d.getMonth() >= 7 ? `${y} – ${y + 1}` : `${y - 1} – ${y}`;
}

/** Nombre de lignes de réponse : selon la longueur de la réponse attendue ; un texte à trous n'en a qu'une. */
export function answerLinesFor(item: ExamItem) {
  if (/(\.{4,}|…{2,}|_{3,})/.test(item.prompt)) return 1;
  const len = (item.answer ?? "").length;
  return Math.min(7, Math.max(2, Math.ceil(len / 70) + 1));
}

/** Le numéro est déjà donné par « Exercice N » : « Question 3. » ou « Exercice 3 : » en tête de consigne est retiré. */
export function promptText(p: string) {
  // « Exercice 1 (vrai ou faux). Lis… » → « (vrai ou faux) Lis… » : le type d'exercice reste.
  return p.replace(/^\s*(?:question|exercice|ex\.?|q)\s*\d+\s*(\([^)]{1,40}\))?\s*[.:)\-–—]?\s+/i, (_m, label?: string) => (label ? `${label} ` : "")).trim();
}

/** Polices : celles du modèle (à empattements si l'épreuve d'origine l'est), sinon Helvetica. */
function fontsOf(d: ExamDoc) {
  const serif = d.layout?.style?.font === "serif";
  return serif ? { r: "Times-Roman", b: "Times-Bold", i: "Times-Italic" } : { r: "Helvetica", b: "Helvetica-Bold", i: "Helvetica-Oblique" };
}
const scaleFor = (d: ExamDoc, items: ExamItem[]) => scaleOf(items, d.layout?.scoreTotal ?? 20);
const dots = "……………………………";

function newPdf(title: string) {
  return new PDFDocument({ size: "A4", bufferPages: true, margins: { top: 40, bottom: 40, left: L, right: L }, info: { Title: title, Producer: "PEDAGO" } });
}

function collect(pdf: PDFKit.PDFDocument) {
  const chunks: Buffer[] = [];
  return new Promise<Buffer>((resolve, reject) => {
    pdf.on("data", (c) => chunks.push(c));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });
}

/** En-tête recopié du modèle : colonnes gauche et droite, puis lignes centrées. */
function modelHeader(pdf: PDFKit.PDFDocument, d: ExamDoc, l: ExamLayout) {
  const F = fontsOf(d);
  const top = 40;
  const colW = l.headerRight.length ? 220 : W;
  const col = (x: number, lines: string[], align: "left" | "center") => {
    let y = top;
    for (const t of lines) {
      const bold = t === t.toUpperCase() && /[A-ZÀ-Ý]/.test(t);
      pdf.font(bold ? F.b : F.r).fontSize(bold ? 8.5 : 8).fillColor("#000").text(t, x, y, { width: colW, align, lineBreak: false });
      y += 10.8;
    }
    return y;
  };
  const yl = col(L, l.headerLeft, l.headerRight.length ? "center" : "left");
  const yr = l.headerRight.length ? col(L + W - colW, l.headerRight, "center") : top;
  let y = Math.max(yl, yr) + (l.headerLeft.length || l.headerRight.length ? 4 : 0);
  for (const t of l.headerCenter) {
    pdf.font(F.b).fontSize(9).text(t, L, y, { width: W, align: "center", lineBreak: false });
    y += 12;
  }
  return y + 2;
}

/** En-tête officiel bilingue, école et année scolaire. Renvoie la hauteur occupée. */
function officialHeader(pdf: PDFKit.PDFDocument, d: ExamDoc) {
  if (d.layout) return modelHeader(pdf, d, d.layout);
  const top = 40;
  const colW = 200;
  const col = (x: number, lines: [string, boolean][]) => {
    let y = top;
    for (const [t, bold] of lines) {
      pdf.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 8.5 : 8).fillColor("#000").text(t, x, y, { width: colW, align: "center", lineBreak: false });
      y += bold ? 11 : 10.5;
    }
    return y;
  };
  const yl = col(L, [["RÉPUBLIQUE DU CAMEROUN", true], ["Paix – Travail – Patrie", false], ["*****", false], ["MINISTÈRE DE L'ÉDUCATION DE BASE", true], ["*****", false]]);
  const yr = col(L + W - colW, [["REPUBLIC OF CAMEROON", true], ["Peace – Work – Fatherland", false], ["*****", false], ["MINISTRY OF BASIC EDUCATION", true], ["*****", false]]);
  let y = Math.max(yl, yr) + 4;
  pdf.font("Helvetica").fontSize(9);
  pdf.text(`École : ${d.school?.trim() || "……………………………………………………"}`, L, y, { width: W / 2, lineBreak: false });
  pdf.text(`Année scolaire : ${schoolYear(d.date)}`, L + W / 2, y, { width: W / 2, align: "right", lineBreak: false });
  y += 14;
  if (d.teacher) {
    pdf.text(`Enseignant(e) : ${d.teacher}`, L, y, { width: W / 2, lineBreak: false });
    y += 14;
  }
  return y;
}

const fr = (iso?: string | null) => (iso ? iso.split("-").reverse().join("/") : "……/……/………");

/** Titre et ligne d'informations du modèle (intitulés de l'enseignant, valeurs de cette épreuve). */
function modelTitle(pdf: PDFKit.PDFDocument, d: ExamDoc, l: ExamLayout, prefix: string | null, total: number, y: number) {
  const F = fontsOf(d);
  const fill = (t: string) => t.replace(/\{subject\}/gi, d.subjectLabel).replace(/\{class\}/gi, d.classLabel).replace(/\{term\}/gi, d.term ?? "……");
  const base = l.title ? fill(l.title) : `ÉVALUATION DE ${d.subjectLabel.toUpperCase()}`;
  const title = prefix ? `${prefix} — ${base}` : base;
  const align = l.style?.titleAlign === "left" ? "left" : "center";
  pdf.font(F.b).fontSize(13.5).fillColor("#000").text(title, L, y + 4, { width: W, align, underline: !!l.style?.headingUnderline });
  pdf.font(F.r).fontSize(9.5).text(d.title, L, undefined, { width: W, align });
  const value = (field: string, v?: string | null) =>
    field === "class" ? d.classLabel : field === "subject" ? d.subjectLabel : field === "duration" ? (d.durationMin ? `${d.durationMin} min` : v || dots) : field === "date" ? fr(d.date) : field === "total" ? `${fmt(total)} pts` : field === "school" ? d.school || dots : field === "year" ? schoolYear(d.date) : field === "teacher" ? d.teacher || dots : field === "term" ? d.term || v || dots : v || dots;
  const info = l.info.length ? l.info.map((i) => `${i.label.replace(/\s*:?\s*$/, "")} : ${value(i.field, i.value)}`) : [`Classe : ${d.classLabel}`, `Total : ${fmt(total)} pts`];
  pdf.moveDown(0.3).fontSize(9.5).text(info.join("     "), L, undefined, { width: W, align });
  const bottom = pdf.y + 6;
  pdf.moveTo(L, bottom).lineTo(L + W, bottom).lineWidth(0.6).strokeColor("#000").stroke();
  pdf.x = L;
  return bottom + 10;
}

/** Cadre de titre de l'épreuve. */
function titleBox(pdf: PDFKit.PDFDocument, d: ExamDoc, kicker: string, total: number, y: number) {
  if (d.layout) return modelTitle(pdf, d, d.layout, kicker.startsWith("CORRIGÉ") ? kicker.replace(/ — ÉVALUATION$/, "") : null, total, y);
  const lines = [
    `Classe : ${d.classLabel}`,
    d.durationMin ? `Durée : ${d.durationMin} min` : null,
    `Total : ${fmt(total)} points`,
  ].filter(Boolean).join("     ·     ");
  pdf.font("Helvetica-Bold").fontSize(14);
  const heading = `${kicker} DE ${d.subjectLabel.toUpperCase()}`;
  const hH = pdf.heightOfString(heading, { width: W - 20 });
  if (!d.lowInk) pdf.rect(L, y, W, hH + 14).fill("#F1F1F1");
  pdf.fillColor("#000").font("Helvetica-Bold").fontSize(14).text(heading, L + 10, y + 8, { width: W - 20, align: "center" });
  pdf.y = y + hH + 18;
  pdf.font("Helvetica").fontSize(10).text(`Leçon / thème : ${d.title}`, L + 10, undefined, { width: W - 20, align: "center" });
  pdf.moveDown(0.15).fontSize(9.5).text(lines, L + 10, undefined, { width: W - 20, align: "center" });
  const bottom = pdf.y + 7;
  pdf.lineWidth(1.2).strokeColor("#000").rect(L, y, W, bottom - y).stroke();
  pdf.x = L;
  return bottom + 10;
}

function footer(pdf: PDFKit.PDFDocument, label: string, draftNote?: string) {
  const range = pdf.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    pdf.switchToPage(i);
    pdf.page.margins.bottom = 0;
    pdf.moveTo(L, 800).lineTo(L + W, 800).lineWidth(0.4).strokeColor("#999").stroke();
    pdf.font("Helvetica").fontSize(7.5).fillColor("#555").text(`${label} — page ${i + 1}/${range.count}`, L, 806, { width: W, align: "center", lineBreak: false });
    if (draftNote) {
      pdf.page.margins.top = 0;
      pdf.font("Helvetica-Bold").fontSize(8).fillColor("#B42318").text(draftNote, L, 18, { width: W, align: "center", lineBreak: false });
    }
  }
}

function ensureRoom(pdf: PDFKit.PDFDocument, h: number) {
  if (pdf.y + h > BOTTOM) {
    pdf.addPage();
    pdf.y = 50;
  }
}

/** Sujet remis à l'élève : aucune réponse, barème en marge, lignes pour répondre. */
export function renderEvaluationPdf(d: ExamDoc): Promise<Buffer> {
  const pdf = newPdf(`Évaluation — ${d.subjectLabel} — ${d.title}`);
  const done = collect(pdf);
  const scale = scaleFor(d, d.items);
  const l = d.layout;
  const F = fontsOf(d);
  let y = officialHeader(pdf, d);
  y = titleBox(pdf, d, "ÉVALUATION", scale.total, y + 4);
  if (l) {
    // Cadre de l'élève du modèle : ses champs, sa note, appréciation et visa s'ils y sont.
    const fields = l.pupilFields.length ? l.pupilFields : ["Nom et prénom(s) :"];
    const right = [`${(l.noteLabel ?? "Note").replace(/\s*:?\s*$/, "")} : …… / ${fmt(scale.total)}`, ...(l.appreciation ? ["Appréciation : ……………"] : [])];
    const rows = Math.max(fields.length + (l.parentVisa ? 1 : 0), right.length);
    pdf.font(F.r).fontSize(9.5).fillColor("#000");
    const left = [...fields.map((x) => `${x.replace(/\s*:?\s*$/, "")} : …………………………………………`), ...(l.parentVisa ? ["Visa du parent : ……………………"] : [])];
    left.forEach((t, k) => pdf.text(t, L, y + k * 15, { width: W - 170, lineBreak: false }));
    right.forEach((t, k) => pdf.font(k === 0 ? F.b : F.r).text(t, L + W - 160, y + k * 15, { width: 160, align: "right", lineBreak: false }));
    pdf.x = L;
    pdf.y = y + rows * 15 + 6;
    if (l.instruction) {
      pdf.font(F.i).fontSize(9.5).text(l.instruction, L, undefined, { width: W });
      pdf.moveDown(0.6);
    }
    d.items.forEach((item, i) => {
      pdf.font(F.r).fontSize(10.5);
      const prompt = promptText(item.prompt);
      const promptH = pdf.heightOfString(prompt, { width: W - 10 });
      const lines = l.answerLines ? answerLinesFor(item) : 0;
      ensureRoom(pdf, 18 + Math.min(promptH, 200) + lines * 20);
      const yy = pdf.y;
      const pts = pointsText(l, fmt(scale.points[i]), scale.points[i]);
      pdf.font(F.b).fontSize(11).fillColor("#000").text(`${itemName(l, i)}${pts && l.points !== "parenthesis" ? ` ${pts}` : ""}`, L, yy, { width: W - 80, underline: !!l.style?.headingUnderline, lineBreak: false });
      if (pts && l.points === "parenthesis") pdf.font(F.b).fontSize(10).text(pts, L, yy + 1, { width: W, align: "right", lineBreak: false });
      pdf.x = L;
      pdf.y = yy + 16;
      pdf.font(F.r).fontSize(10.5).text(prompt, L + 10, undefined, { width: W - 10, paragraphGap: 2 });
      if (item.illustration) pdf.moveDown(0.2).font(F.i).fontSize(9).fillColor("#444").text(`[Illustration : ${item.illustration}]`, L + 10, undefined, { width: W - 10 }).fillColor("#000");
      pdf.moveDown(0.4);
      for (let k = 0; k < lines; k++) {
        ensureRoom(pdf, 20);
        const ly = pdf.y + 14;
        pdf.save().lineWidth(0.5).dash(1.2, { space: 2.2 }).strokeColor(d.lowInk ? "#BBBBBB" : "#888").moveTo(L + 10, ly).lineTo(L + W, ly).stroke().restore();
        pdf.y = ly + 6;
      }
      pdf.x = L;
      pdf.moveDown(0.9);
    });
    footer(pdf, `${d.subjectLabel} · ${d.classLabel}`, d.draftNote);
    pdf.end();
    return done;
  }

  // Cadre de l'élève : identité à gauche, note et appréciation à droite.
  const boxH = 58;
  const noteW = 150;
  pdf.lineWidth(0.8).strokeColor("#000").rect(L, y, W - noteW - 8, boxH).stroke();
  pdf.rect(L + W - noteW, y, noteW, boxH).stroke();
  pdf.font("Helvetica").fontSize(9.5).fillColor("#000");
  pdf.text("Nom et prénom(s) : ………………………………………………………", L + 8, y + 9, { width: W - noteW - 24, lineBreak: false });
  pdf.text("N° : ………     Date : ……… / ……… / ………………", L + 8, y + 26, { width: W - noteW - 24, lineBreak: false });
  pdf.text("Visa du parent : ……………………………", L + 8, y + 42, { width: W - noteW - 24, lineBreak: false });
  pdf.font("Helvetica-Bold").fontSize(11).text(`Note : ……… / ${fmt(scale.total)}`, L + W - noteW + 8, y + 9, { width: noteW - 16, lineBreak: false });
  pdf.font("Helvetica").fontSize(9).text("Appréciation :", L + W - noteW + 8, y + 28, { width: noteW - 16, lineBreak: false });
  pdf.text("……………………………", L + W - noteW + 8, y + 42, { width: noteW - 16, lineBreak: false });
  y += boxH + 12;

  pdf.x = L;
  pdf.y = y;
  if (d.competency) {
    pdf.font("Helvetica-Oblique").fontSize(9.5).text(`Compétence évaluée : ${d.competency}`, L, undefined, { width: W });
    pdf.moveDown(0.3);
  }
  pdf.font("Helvetica-Bold").fontSize(9.5).text("Consigne générale : ", L, undefined, { width: W, continued: true }).font("Helvetica").text("lis attentivement chaque exercice avant de répondre. Écris lisiblement ; la propreté de la copie est prise en compte.");
  pdf.moveDown(0.8);

  d.items.forEach((item, i) => {
    pdf.font("Helvetica").fontSize(10.5);
    const prompt = promptText(item.prompt);
    const promptH = pdf.heightOfString(prompt, { width: W - 10 });
    const lines = answerLinesFor(item);
    ensureRoom(pdf, 18 + Math.min(promptH, 200) + lines * 20);
    const yy = pdf.y;
    pdf.font("Helvetica-Bold").fontSize(11).fillColor("#000").text(`Exercice ${i + 1}`, L, yy, { width: 120, underline: true, lineBreak: false });
    pdf.font("Helvetica-Bold").fontSize(10).text(`(${fmt(scale.points[i])} pt${scale.points[i] > 1 ? "s" : ""})`, L, yy + 1, { width: W, align: "right", lineBreak: false });
    pdf.x = L;
    pdf.y = yy + 16;
    pdf.font("Helvetica").fontSize(10.5).text(prompt, L + 10, undefined, { width: W - 10, paragraphGap: 2 });
    if (item.illustration) {
      pdf.moveDown(0.2).font("Helvetica-Oblique").fontSize(9).fillColor("#444").text(`[Illustration : ${item.illustration}]`, L + 10, undefined, { width: W - 10 });
      pdf.fillColor("#000");
    }
    pdf.moveDown(0.4);
    for (let k = 0; k < lines; k++) {
      ensureRoom(pdf, 20);
      const ly = pdf.y + 14;
      pdf.save().lineWidth(0.5).dash(1.2, { space: 2.2 }).strokeColor(d.lowInk ? "#BBBBBB" : "#888").moveTo(L + 10, ly).lineTo(L + W, ly).stroke().restore();
      pdf.y = ly + 6;
    }
    pdf.x = L;
    pdf.moveDown(0.9);
  });

  footer(pdf, `Évaluation · ${d.subjectLabel} · ${d.classLabel}`, d.draftNote);
  pdf.end();
  return done;
}

/** Corrigé et barème, réservé à l'enseignant : réponse attendue, détail, points, critères de correction. */
export function renderAnswerKeyPdf(d: ExamDoc): Promise<Buffer> {
  const pdf = newPdf(`Corrigé — ${d.subjectLabel} — ${d.title}`);
  const done = collect(pdf);
  const scale = scaleFor(d, d.items);
  let y = officialHeader(pdf, d);
  y = titleBox(pdf, d, d.items.length ? "CORRIGÉ ET BARÈME — ÉVALUATION" : "CORRIGÉ", scale.total, y + 4);
  pdf.x = L;
  pdf.y = y;
  pdf.font("Helvetica-Bold").fontSize(8.5).fillColor("#B42318").text("DOCUMENT RÉSERVÉ À L'ENSEIGNANT — NE PAS DISTRIBUER AUX ÉLÈVES", L, undefined, { width: W, align: "center" });
  pdf.fillColor("#000").moveDown(0.8);

  const table = (title: string, items: ExamItem[], points: (number | null)[], modelLabels = false) => {
    const widths = [62, W - 62 - 58, 58];
    ensureRoom(pdf, 60);
    pdf.font("Helvetica-Bold").fontSize(11.5).text(title, L, undefined, { width: W });
    pdf.moveDown(0.3);
    const row = (cells: string[], opts: { head?: boolean; sub?: string } = {}) => {
      pdf.font(opts.head ? "Helvetica-Bold" : "Helvetica").fontSize(9.5);
      const subH = opts.sub ? pdf.font("Helvetica-Oblique").fontSize(8.5).heightOfString(opts.sub, { width: widths[1] - 10 }) + 3 : 0;
      pdf.font(opts.head ? "Helvetica-Bold" : "Helvetica").fontSize(9.5);
      const h = Math.max(...cells.map((c, i) => pdf.heightOfString(c || " ", { width: widths[i] - 10 })), 0) + subH + 10;
      ensureRoom(pdf, h);
      const ry = pdf.y;
      let x = L;
      cells.forEach((c, i) => {
        if (opts.head && !d.lowInk) pdf.rect(x, ry, widths[i], h).fillAndStroke("#EEEEEE", "#777");
        else pdf.lineWidth(0.6).rect(x, ry, widths[i], h).stroke(d.lowInk ? "#AAAAAA" : "#777");
        pdf.fillColor("#000").font(opts.head ? "Helvetica-Bold" : "Helvetica").fontSize(9.5).text(c, x + 5, ry + 5, { width: widths[i] - 10, align: i === 1 ? "left" : "center" });
        if (i === 1 && opts.sub) pdf.font("Helvetica-Oblique").fontSize(8.5).fillColor("#444").text(opts.sub, x + 5, undefined, { width: widths[i] - 10 });
        x += widths[i];
      });
      pdf.fillColor("#000");
      pdf.x = L;
      pdf.y = ry + h;
    };
    row(["N°", "Réponse attendue", "Barème"], { head: true });
    items.forEach((it, i) => {
      const sub = [it.explanation, it.competency ? `Compétence : ${it.competency}` : null].filter(Boolean).join(" — ");
      row([modelLabels && d.layout ? itemName(d.layout, i) : `Ex. ${i + 1}`, it.answer?.trim() || "Réponse à compléter par l'enseignant", points[i] === null ? "—" : `${fmt(points[i]!)} pt${points[i]! > 1 ? "s" : ""}`], { sub: sub || undefined });
    });
    const sum = points.reduce<number>((s, p) => s + (p ?? 0), 0);
    if (points.some((p) => p !== null)) row(["", "TOTAL", `${fmt(sum)} pts`], { head: true });
    pdf.moveDown(0.8);
  };

  if (d.items.length) {
    table("Corrigé de l'évaluation", d.items, scale.points, true);
    if (scale.indicative) {
      pdf.font("Helvetica-Oblique").fontSize(8.5).fillColor("#555").text("Barème indicatif : la ressource ne fixait pas les points de toutes les questions ; ajustez-le si votre inspection en impose un autre.", L, undefined, { width: W });
      pdf.fillColor("#000").moveDown(0.6);
    }
    ensureRoom(pdf, 120);
    pdf.font("Helvetica-Bold").fontSize(11.5).text("Consignes de correction (approche par compétences)", L, undefined, { width: W });
    pdf.moveDown(0.3).font("Helvetica").fontSize(9.5);
    for (const line of [
      "• Critère 1 — Pertinence : la production de l'élève répond à la consigne posée.",
      "• Critère 2 — Utilisation correcte des outils de la discipline : règles, notions et techniques de la leçon bien employées.",
      "• Critère 3 — Cohérence : la démarche et la réponse sont logiques et vont jusqu'au bout.",
      "• Critère de perfectionnement — Présentation : copie propre et lisible (ne compte qu'une fois les critères minimaux atteints).",
      "• Règle des deux tiers : un critère est considéré comme maîtrisé quand l'élève le réussit dans au moins 2 occasions sur 3.",
      "• Accordez les points partiels prévus quand la démarche est juste mais le résultat incomplet ; remédiez aux erreurs récurrentes.",
    ])
      pdf.text(line, L, undefined, { width: W, paragraphGap: 2 });
    pdf.moveDown(0.8);
  }
  if (d.practice?.length) table("Corrigé des exercices d'application (fiche de préparation)", d.practice, d.practice.map((p) => (typeof p.points === "number" ? p.points : null)));
  if (d.sources?.length) {
    ensureRoom(pdf, 40);
    pdf.font("Helvetica-Bold").fontSize(9).text("Sources", L, undefined, { width: W });
    pdf.font("Helvetica").fontSize(8.5).fillColor("#444");
    for (const s of d.sources) pdf.text(s, L, undefined, { width: W });
    pdf.fillColor("#000");
  }

  footer(pdf, `Corrigé · ${d.subjectLabel} · ${d.classLabel} · réservé à l'enseignant`, d.draftNote);
  pdf.end();
  return done;
}
