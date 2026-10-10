// routes/exam-extract.js — admin uploads a PDF/Word doc of questions + answers they've already
// written, we extract the raw text and PARSE it directly into {question, options, correct_answer}
// JSON using pattern matching — no AI provider involved at all. This only reformats what's
// already on the page; it can never invent a question. Admin reviews/edits the result before
// anything is saved to the exam.
//
// Works reliably when the document follows a consistent numbered-question format:
//   1. Question text here?
//   A) First option
//   B) Second option
//   C) Third option
//   D) Fourth option
//   Answer: B
// — question numbering can be "1.", "1)", "Q1.", "Question 1:"; options can be "A.", "A)", "(A)",
// lowercase too; the correct answer can be an "Answer:"/"Correct:" line, a "(correct)" suffix on
// an option, **bold**/*italic* markdown around an option, or a separate "Answer Key" section at
// the end (e.g. "1. B  2. A  3. D"). Anything that doesn't match a recognizable pattern is left
// for the admin to add manually — there's no AI fallback trying to guess at messy formatting.
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { adminMiddleware } = require('../middleware/auth');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB — plenty for a text-based question doc
  fileFilter: (req, file, cb) => {
    const allowed = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Please upload a PDF or Word (.doc/.docx) file.'), false);
  },
});

async function extractText(file) {
  if (file.mimetype === 'application/pdf') {
    const pdfParse = require('pdf-parse');
    const data = await pdfParse(file.buffer);
    return data.text;
  }
  // .doc and .docx both route through mammoth, which handles the modern .docx XML format;
  // legacy binary .doc has much weaker support, so we tell the admin to re-save as .docx if that fails.
  const mammoth = require('mammoth');
  const result = await mammoth.extractRawText({ buffer: file.buffer });
  return result.value;
}

const Q_START_RE = /^\s*(?:Q(?:uestion)?\s*)?(\d{1,3})\s*[\.\)\:]\s+(.*)$/i;
const OPT_RE = /^\s*[\(\[]?([A-Da-d])[\.\)\]]\s+(.*)$/;
const ANSWER_LINE_RE = /^\s*(?:Correct\s*)?Answer\s*[:\-]?\s*\(?([A-Da-d])\)?\s*$/i;
const ANSWER_KEY_HEADER_RE = /^\s*Answer\s*Key\b/i;
const ANSWER_KEY_ENTRY_RE = /(\d{1,3})[\.\)\:]?\s*[:\-]?\s*\(?([A-Da-d])\)?/g;

function parseQuestionsFromText(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const questions = [];   // { number, question, options: [], correct_answer }
  const answerKey = {};   // question number (string) -> letter
  let current = null;
  let inAnswerKey = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (ANSWER_KEY_HEADER_RE.test(line)) { inAnswerKey = true; continue; }

    if (inAnswerKey) {
      for (const m of line.matchAll(ANSWER_KEY_ENTRY_RE)) answerKey[m[1]] = m[2].toUpperCase();
      continue;
    }

    const qm = Q_START_RE.exec(line);
    if (qm) {
      if (current) questions.push(current);
      current = { number: qm[1], question: qm[2].trim(), options: [], correct_answer: null };
      continue;
    }

    const am = ANSWER_LINE_RE.exec(line);
    if (am && current) { current.correct_answer = am[1].toUpperCase(); continue; }

    // Strip **bold**/*italic* wrapping the WHOLE option line (letter included — e.g. a doc-to-text
    // conversion often emits "**C) option text**") before matching, so the letter-prefix regex
    // still sees a clean "C) option text" underneath. A bold-wrapped line is treated as correct.
    let optLine = line;
    let boldWrapped = false;
    const boldMatch = /^(\*{1,2})(.+?)\1$/.exec(optLine);
    if (boldMatch) { optLine = boldMatch[2].trim(); boldWrapped = true; }

    const om = OPT_RE.exec(optLine);
    if (om && current) {
      let optText = om[2].trim();
      let isCorrect = boldWrapped;
      if (/\(correct\)\s*$/i.test(optText)) { isCorrect = true; optText = optText.replace(/\(correct\)\s*$/i, '').trim(); }
      current.options.push(optText);
      if (isCorrect) current.correct_answer = om[1].toUpperCase();
      continue;
    }

    // Not a question start, answer line, or option — treat as a continuation of the question
    // text (for questions that wrap onto a second line before the options begin).
    if (current && current.options.length === 0) current.question += ' ' + line;
  }
  if (current) questions.push(current);

  questions.forEach(q => { if (!q.correct_answer && answerKey[q.number]) q.correct_answer = answerKey[q.number]; });

  return questions
    .filter(q => q.question.trim() && q.options.length >= 2)
    .map(q => ({
      question: q.question.replace(/\s+/g, ' ').trim().slice(0, 1000),
      options: Array.from({ length: 4 }, (_, i) => (q.options[i] || '').trim().slice(0, 500)),
      correct_answer: ['A', 'B', 'C', 'D'].includes(q.correct_answer) ? q.correct_answer : null,
    }));
}

router.post('/', adminMiddleware, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    let rawText;
    try {
      rawText = await extractText(req.file);
    } catch (e) {
      console.error('[exam-extract] text extraction failed:', e.message);
      let hint = '';
      if (/cannot find module/i.test(e.message)) {
        hint = ' (the server is missing a required package — it needs to be redeployed with the latest package.json)';
      } else if (/xref|fontdescriptor|bad.?pdf|invalid.*pdf/i.test(e.message)) {
        hint = ' — this PDF\'s internal structure is corrupted (common with some PDF export tools), not something we can parse around. Try re-exporting it fresh (e.g. open it and "Print to PDF" / "Save As" again), or upload it as a .docx instead.';
      }
      return res.status(400).json({ error: `Could not read that file: ${e.message}${hint}` });
    }
    if (!rawText || rawText.trim().length < 20) {
      return res.status(400).json({ error: 'No readable text found in that file — is it a scanned image rather than typed text?' });
    }

    const questions = parseQuestionsFromText(rawText);
    if (!questions.length) {
      return res.status(400).json({
        error: "Couldn't find any recognizable questions. Make sure each question starts with a number (e.g. \"1.\") and each option starts with a letter (e.g. \"A)\"), or enter them manually below.",
      });
    }

    res.json({ success: true, questions });
  } catch (err) {
    console.error('Exam extraction error:', err);
    if (err.message?.includes('Please upload a PDF')) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Failed to process that file.' });
  }
});

module.exports = router;
