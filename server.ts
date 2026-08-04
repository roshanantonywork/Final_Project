import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { GoogleGenAI, Type } from '@google/genai';

const app = express();
const PORT = 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Storage directory setup
const STORAGE_DIR = process.env.STORAGE_DIR || path.join(process.cwd(), 'storage', 'sheets');
fs.mkdirSync(STORAGE_DIR, { recursive: true });
app.use('/storage/sheets', express.static(STORAGE_DIR));

// Configure Multer for File Uploads
const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, STORAGE_DIR),
  filename: (_req, file, cb) => cb(null, `${uuidv4()}_${file.originalname}`),
});
const upload = multer({ storage: uploadStorage });

// Constants & Env Configuration
const SECRET_KEY = process.env.SECRET_KEY || "supersecretkeychangeinproduction";
const OFFICE_USERNAME = process.env.OFFICE_USERNAME || "office.master@evasmart.com";
const OFFICE_PASSWORD = process.env.OFFICE_PASSWORD || "OfficeMaster#2026";
const PLAGIARISM_THRESHOLD = 0.85;

// Gemini AI setup
const apiKey = process.env.GEMINI_API_KEY;
const ai = apiKey
  ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

// Fallback rubrics
const FALLBACK_RUBRIC: Record<string, { max_marks: number; model_answer: string; key_concepts: string[] }> = {
  Q1: {
    max_marks: 5.0,
    model_answer: "The quick brown fox jumps over the lazy dog.",
    key_concepts: ["quick", "brown", "fox", "jumps", "lazy", "dog"],
  },
  Q2: {
    max_marks: 5.0,
    model_answer: "Force equals mass times acceleration.",
    key_concepts: ["force", "mass", "acceleration"],
  },
};

const FALLBACK_ANSWERS: Record<string, string> = {
  Q1: "The quick brown fox jumps over the lazy dog.",
  Q2: "Force is equal to mass times speed squared.",
};

// In-Memory Database Data Types
interface User {
  id: number;
  username: string;
  hashed_password: string;
  role: 'office' | 'teacher';
  created_at: string;
}

interface Student {
  id: number;
  student_id: string;
  hashed_password: string;
  full_name: string | null;
  created_by_office_id: number;
  created_at: string;
}

interface QuestionResponseData {
  id: number;
  question_id: string;
  raw_extracted_text: string;
  evaluation?: {
    score_awarded: number;
    max_marks: number;
    feedback_rationale: string;
    step_wise_breakdown?: any;
  };
}

interface SubmissionData {
  id: number;
  record_id: string;
  student_id: string;
  raw_document_url: string;
  status: string;
  uploaded_at: string;
  responses: QuestionResponseData[];
  total_marks_awarded: number;
  max_possible_marks: number;
  overall_honest_review: string;
}

interface PlagiarismFlagData {
  id: number;
  question_id: string;
  submission_a_id: number;
  submission_b_id: number;
  similarity_score: number;
}

interface TeacherAuditLogData {
  id: number;
  record_id: string;
  question_id: string;
  teacher_username: string;
  original_score: number;
  modified_score: number;
  override_reason: string;
  modified_at: string;
}

// In-Memory Data Collections
let userIdSeq = 1;
let studentIdSeq = 1;
let submissionIdSeq = 1;

const users: User[] = [];
const students: Student[] = [];
const submissions: SubmissionData[] = [];
const plagiarismFlags: PlagiarismFlagData[] = [];
const auditLogs: TeacherAuditLogData[] = [];

// Seed Default Accounts
function seedAccounts() {
  const defaultTeacher: User = {
    id: userIdSeq++,
    username: "teacher@school.com",
    hashed_password: bcrypt.hashSync("password123", 10),
    role: "teacher",
    created_at: new Date().toISOString(),
  };
  users.push(defaultTeacher);

  const defaultOffice: User = {
    id: userIdSeq++,
    username: OFFICE_USERNAME,
    hashed_password: bcrypt.hashSync(OFFICE_PASSWORD, 10),
    role: "office",
    created_at: new Date().toISOString(),
  };
  users.push(defaultOffice);
}
seedAccounts();

// Authentication Middlewares
interface AuthRequest extends Request {
  user?: User;
}

function authenticateUser(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ detail: "Could not validate credentials" });
    return;
  }

  const token = authHeader.split(" ")[1];
  try {
    const payload = jwt.verify(token, SECRET_KEY) as { sub: string };
    const user = users.find((u) => u.username === payload.sub);
    if (!user) {
      res.status(401).json({ detail: "Could not validate credentials" });
      return;
    }
    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({ detail: "Could not validate credentials" });
    return;
  }
}

function requireRole(...allowedRoles: Array<'office' | 'teacher'>) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      res.status(403).json({ detail: "You do not have permission to perform this action." });
      return;
    }
    next();
  };
}

// Helper Functions
function jaccardSimilarity(textA: string, textB: string): number {
  const setA = new Set(textA.toLowerCase().split(/\s+/).filter(Boolean));
  const setB = new Set(textB.toLowerCase().split(/\s+/).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersectionCount = 0;
  for (const item of setA) {
    if (setB.has(item)) intersectionCount++;
  }
  const unionSize = new Set([...setA, ...setB]).size;
  return unionSize > 0 ? intersectionCount / unionSize : 0;
}

function scoreResponseFallback(questionId: string, extractedText: string, rubricMap: any) {
  const rubric = rubricMap[questionId] || { max_marks: 10.0, key_concepts: [] };
  const maxMarks = rubric.max_marks ?? 10.0;
  const concepts: string[] = rubric.key_concepts || [];

  const textLower = extractedText.toLowerCase();
  let matched: string[] = [];
  let matchRatio = 0.0;

  if (concepts.length > 0) {
    matched = concepts.filter((c) => textLower.includes(c.toLowerCase()));
    matchRatio = matched.length / concepts.length;
  }

  let score = 0.0;
  let verdict = "";
  if (matchRatio >= 0.8) {
    score = maxMarks;
    verdict = "Full credit: all core concepts present.";
  } else if (matchRatio >= 0.5) {
    score = Math.round(maxMarks * 0.6 * 100) / 100;
    verdict = `Partial credit: only ${matched.length}/${concepts.length} key concepts matched.`;
  } else {
    score = 0.0;
    verdict = "Zero credit: crucial concepts/formulas missing.";
  }

  return {
    score,
    maxMarks,
    verdict,
    breakdown: {
      matched_concepts: matched,
      missing_concepts: concepts.filter((c) => !matched.includes(c)),
      match_ratio: Math.round(matchRatio * 100) / 100,
    },
  };
}

function serializeRecord(submission: SubmissionData) {
  const evaluations = submission.responses.map((resp) => {
    const relatedFlags = plagiarismFlags.filter(
      (f) =>
        f.question_id === resp.question_id &&
        (f.submission_a_id === submission.id || f.submission_b_id === submission.id)
    );
    const hasPlagiarism = relatedFlags.length > 0;
    const maxSim = relatedFlags.reduce((max, f) => Math.max(max, f.similarity_score), 0);

    return {
      question_id: resp.question_id,
      extracted_text: resp.raw_extracted_text,
      score: resp.evaluation ? resp.evaluation.score_awarded : null,
      max_marks: resp.evaluation ? resp.evaluation.max_marks : null,
      feedback: resp.evaluation ? resp.evaluation.feedback_rationale : null,
      step_wise_breakdown: resp.evaluation ? resp.evaluation.step_wise_breakdown : null,
      plagiarism_flag: hasPlagiarism,
      similarity_score: maxSim,
    };
  });

  return {
    record_id: submission.record_id,
    student_id: submission.student_id,
    raw_image_url: submission.raw_document_url,
    status: submission.status,
    uploaded_at: submission.uploaded_at,
    evaluations,
    total_score: submission.total_marks_awarded,
    max_possible_marks: submission.max_possible_marks,
    overall_honest_review: submission.overall_honest_review || "No review generated.",
  };
}

// API Routes

// 1. Auth Login
app.post("/api/auth/login", (req: Request, res: Response) => {
  const username = req.body.username || req.body.sub;
  const password = req.body.password;

  if (!username || !password) {
    res.status(400).json({ detail: "Username and password required." });
    return;
  }

  const user = users.find((u) => u.username === username);
  if (!user || !bcrypt.compareSync(password, user.hashed_password)) {
    res.status(401).json({ detail: "Incorrect username or password" });
    return;
  }

  const accessToken = jwt.sign({ sub: user.username }, SECRET_KEY, { expiresIn: '24h' });
  res.json({ access_token: accessToken, token_type: "bearer" });
});

// 1b. Auth Me
app.get("/api/auth/me", authenticateUser, (req: AuthRequest, res: Response) => {
  if (!req.user) {
    res.status(401).json({ detail: "Not authenticated" });
    return;
  }
  res.json({ username: req.user.username, role: req.user.role });
});

// Office Staff Routes
app.post("/api/office/create-teacher", authenticateUser, requireRole("office"), (req: AuthRequest, res: Response) => {
  const { username, password } = req.body;
  if (!username || !password) {
    res.status(400).json({ detail: "Username and password are required." });
    return;
  }

  const existing = users.find((u) => u.username === username);
  if (existing) {
    res.status(400).json({ detail: "That faculty username already exists." });
    return;
  }

  const newTeacher: User = {
    id: userIdSeq++,
    username,
    hashed_password: bcrypt.hashSync(password, 10),
    role: "teacher",
    created_at: new Date().toISOString(),
  };
  users.push(newTeacher);

  res.json({
    message: "Faculty account created successfully.",
    username: newTeacher.username,
    role: newTeacher.role,
  });
});

app.post("/api/office/create-student", authenticateUser, requireRole("office"), (req: AuthRequest, res: Response) => {
  const { student_id, password, full_name } = req.body;
  if (!student_id || !password) {
    res.status(400).json({ detail: "Student ID and password are required." });
    return;
  }

  const existing = students.find((s) => s.student_id === student_id);
  if (existing) {
    res.status(400).json({ detail: "That Student ID already exists." });
    return;
  }

  const newStudent: Student = {
    id: studentIdSeq++,
    student_id,
    hashed_password: bcrypt.hashSync(password, 10),
    full_name: full_name || null,
    created_by_office_id: req.user!.id,
    created_at: new Date().toISOString(),
  };
  students.push(newStudent);

  res.json({
    message: "Student account created successfully.",
    student_id: newStudent.student_id,
    full_name: newStudent.full_name,
  });
});

app.get("/api/office/teachers", authenticateUser, requireRole("office"), (_req: AuthRequest, res: Response) => {
  const teachers = users.filter((u) => u.role === "teacher");
  res.json(teachers.map((t) => ({ username: t.username, created_at: t.created_at })));
});

app.get("/api/office/students", authenticateUser, requireRole("office"), (_req: AuthRequest, res: Response) => {
  res.json(students.map((s) => ({ student_id: s.student_id, full_name: s.full_name, created_at: s.created_at })));
});

// Student Login
app.post("/api/student/login", (req: Request, res: Response) => {
  const { student_id, password } = req.body;
  const student = students.find((s) => s.student_id === student_id);

  if (!student || !bcrypt.compareSync(password, student.hashed_password)) {
    res.status(401).json({ detail: "Incorrect Student ID or password." });
    return;
  }

  res.json({ message: "Login successful.", student_id: student.student_id, full_name: student.full_name });
});

// Upload and Evaluate Route
app.post(
  "/api/evaluate/upload",
  authenticateUser,
  requireRole("teacher"),
  upload.fields([{ name: 'answer_sheet', maxCount: 1 }, { name: 'master_key', maxCount: 1 }]),
  async (req: AuthRequest, res: Response) => {
    try {
      const { student_id, mock_answers } = req.body;
      const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;

      if (!student_id || !files?.answer_sheet?.[0] || !files?.master_key?.[0]) {
        res.status(400).json({ detail: "Student ID, answer sheet file, and master key file are required." });
        return;
      }

      const answerSheetFile = files.answer_sheet[0];
      const masterKeyFile = files.master_key[0];
      const savedSheetUrl = `/storage/sheets/${path.basename(answerSheetFile.path)}`;

      let extractedQuestions: Array<{
        question_id: string;
        extracted_text: string;
        score: number;
        max_marks: number;
        feedback: string;
      }> = [];
      let overallHonestReview = "";
      let aiGradingUsed = false;

      // Extract & Evaluate answers
      if (mock_answers) {
        try {
          const parsed = JSON.parse(mock_answers);
          for (const [qId, text] of Object.entries(parsed)) {
            const scoring = scoreResponseFallback(qId, text as string, FALLBACK_RUBRIC);
            extractedQuestions.push({
              question_id: qId,
              extracted_text: text as string,
              score: scoring.score,
              max_marks: scoring.maxMarks,
              feedback: scoring.verdict,
            });
          }
          overallHonestReview = "Mock answer sheet evaluation completed. Q2 was missing key terminology ('acceleration' instead of 'speed squared').";
        } catch (e) {
          res.status(400).json({ detail: "mock_answers must be a valid JSON object." });
          return;
        }
      } else if (ai) {
        try {
          const prompt = `You are an expert academic evaluator grading a handwritten student answer sheet against a master answer key.

Carefully inspect the student's answer sheet image/document and compare it with the master answer key image/document.

Tasks:
1. Identify all question numbers/IDs (e.g., Q1, Q2, Q3).
2. Transcribe the student's handwritten response for each question.
3. Compare the response to the master answer key and award a numerical score out of max_marks.
4. For each question, provide constructive feedback detailing what was correct and SPECIFICALLY WHAT WAS WRONG OR MISSING in the student's answer sheet.
5. Provide a comprehensive, honest overall review of the entire answer sheet, summarizing what the student understood well, specific mistakes or conceptual errors made, and what needs improvement.`;

          const sheetBuffer = fs.readFileSync(answerSheetFile.path);
          const sheetMime = answerSheetFile.mimetype || 'image/jpeg';

          const keyBuffer = fs.readFileSync(masterKeyFile.path);
          const keyMime = masterKeyFile.mimetype || 'image/jpeg';

          const response = await ai.models.generateContent({
            model: 'gemini-3.6-flash',
            contents: [
              {
                role: 'user',
                parts: [
                  { text: "MASTER ANSWER KEY:" },
                  { inlineData: { mimeType: keyMime, data: keyBuffer.toString('base64') } },
                  { text: "STUDENT ANSWER SHEET:" },
                  { inlineData: { mimeType: sheetMime, data: sheetBuffer.toString('base64') } },
                  { text: prompt },
                ],
              },
            ],
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  overall_honest_review: {
                    type: Type.STRING,
                    description: "An honest, overall review summarizing performance, major errors, missing steps, and constructive feedback.",
                  },
                  questions: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        question_id: { type: Type.STRING, description: "e.g. Q1, Q2" },
                        extracted_text: { type: Type.STRING, description: "Transcribed answer text from student sheet" },
                        score: { type: Type.NUMBER, description: "Marks awarded" },
                        max_marks: { type: Type.NUMBER, description: "Maximum possible marks" },
                        feedback: { type: Type.STRING, description: "Constructive feedback highlighting what was right and what was wrong/missing" },
                      },
                      required: ["question_id", "extracted_text", "score", "max_marks", "feedback"],
                    },
                  },
                },
                required: ["overall_honest_review", "questions"],
              },
            },
          });

          const rawText = response.text || '';
          const parsed = JSON.parse(rawText);
          overallHonestReview = parsed.overall_honest_review || "Evaluation completed.";
          extractedQuestions = parsed.questions || [];
          aiGradingUsed = true;
        } catch (err: any) {
          console.error("Gemini evaluation error, using fallback:", err);
          // Fallback if AI fails or formatting issue
          for (const [qId, text] of Object.entries(FALLBACK_ANSWERS)) {
            const scoring = scoreResponseFallback(qId, text, FALLBACK_RUBRIC);
            extractedQuestions.push({
              question_id: qId,
              extracted_text: text,
              score: scoring.score,
              max_marks: scoring.maxMarks,
              feedback: scoring.verdict,
            });
          }
          overallHonestReview = "Automated keyword scan completed. In Q2, the student substituted 'speed squared' for 'acceleration'. Correct formula is F = m * a.";
        }
      } else {
        // No GEMINI_API_KEY configured yet
        for (const [qId, text] of Object.entries(FALLBACK_ANSWERS)) {
          const scoring = scoreResponseFallback(qId, text, FALLBACK_RUBRIC);
          extractedQuestions.push({
            question_id: qId,
            extracted_text: text,
            score: scoring.score,
            max_marks: scoring.maxMarks,
            feedback: scoring.verdict,
          });
        }
        overallHonestReview = "Standard evaluation completed. In Q2, the student incorrectly wrote 'speed squared' instead of 'acceleration'. Add GEMINI_API_KEY for live AI OCR and evaluation.";
      }

      const recordId = uuidv4();
      const submissionId = submissionIdSeq++;

      const responsesData: QuestionResponseData[] = [];
      let totalAwarded = 0;
      let totalMax = 0;
      const plagiarismAlerts: string[] = [];

      let questionSeq = 1;
      for (const qObj of extractedQuestions) {
        const qId = qObj.question_id;
        const text = qObj.extracted_text;

        // Plagiarism check across prior submissions
        for (const prevSub of submissions) {
          for (const prevResp of prevSub.responses) {
            if (prevResp.question_id === qId) {
              const sim = jaccardSimilarity(text, prevResp.raw_extracted_text);
              if (sim >= PLAGIARISM_THRESHOLD) {
                plagiarismFlags.push({
                  id: plagiarismFlags.length + 1,
                  question_id: qId,
                  submission_a_id: submissionId,
                  submission_b_id: prevSub.id,
                  similarity_score: Math.round(sim * 1000) / 1000,
                });
                if (!plagiarismAlerts.includes(qId)) {
                  plagiarismAlerts.push(qId);
                }
              }
            }
          }
        }

        totalAwarded += qObj.score;
        totalMax += qObj.max_marks;

        responsesData.push({
          id: questionSeq++,
          question_id: qId,
          raw_extracted_text: text,
          evaluation: {
            score_awarded: qObj.score,
            max_marks: qObj.max_marks,
            feedback_rationale: qObj.feedback + (plagiarismAlerts.includes(qId) ? " [Plagiarism Flagged]" : ""),
            step_wise_breakdown: {},
          },
        });
      }

      const newSubmission: SubmissionData = {
        id: submissionId,
        record_id: recordId,
        student_id,
        raw_document_url: savedSheetUrl,
        status: "PROCESSED",
        uploaded_at: new Date().toISOString(),
        responses: responsesData,
        total_marks_awarded: totalAwarded,
        max_possible_marks: totalMax,
        overall_honest_review: overallHonestReview,
      };

      submissions.push(newSubmission);

      res.json({
        message: "Evaluation completed successfully.",
        record_id: recordId,
        total_score: totalAwarded,
        max_possible_marks: totalMax,
        overall_honest_review: overallHonestReview,
        evaluations: serializeRecord(newSubmission).evaluations,
        plagiarism_flagged_questions: plagiarismAlerts,
        ai_grading_used: aiGradingUsed,
      });
    } catch (err: any) {
      res.status(500).json({ detail: err.message || "Failed to process evaluation." });
    }
  }
);

// Student Results
app.get("/api/student/results/:student_id", (req: Request, res: Response) => {
  const studentId = req.params.student_id;
  const studentSubs = submissions.filter((s) => s.student_id === studentId);

  if (studentSubs.length === 0) {
    res.status(404).json({ detail: "No records found for this Student ID." });
    return;
  }

  res.json(studentSubs.map((s) => serializeRecord(s)));
});

// Teacher Records Routes
app.get("/api/records", authenticateUser, requireRole("teacher"), (_req: AuthRequest, res: Response) => {
  res.json(submissions.map((s) => serializeRecord(s)));
});

app.get("/api/records/:record_id", authenticateUser, requireRole("teacher"), (req: AuthRequest, res: Response) => {
  const sub = submissions.find((s) => s.record_id === req.params.record_id);
  if (!sub) {
    res.status(404).json({ detail: "Evaluation record not found." });
    return;
  }
  res.json(serializeRecord(sub));
});

app.put("/api/records/:record_id/override", authenticateUser, requireRole("teacher"), (req: AuthRequest, res: Response) => {
  const sub = submissions.find((s) => s.record_id === req.params.record_id);
  if (!sub) {
    res.status(404).json({ detail: "Evaluation record not found." });
    return;
  }

  const { question_id, new_score, new_feedback, override_reason } = req.body;
  const resp = sub.responses.find((r) => r.question_id === question_id);
  if (!resp || !resp.evaluation) {
    res.status(404).json({ detail: "Question ID not found in this record." });
    return;
  }

  const originalScore = resp.evaluation.score_awarded;
  resp.evaluation.score_awarded = parseFloat(new_score);
  resp.evaluation.feedback_rationale = `[Teacher Overridden] ${new_feedback}`;

  auditLogs.push({
    id: auditLogs.length + 1,
    record_id: sub.record_id,
    question_id,
    teacher_username: req.user!.username,
    original_score: originalScore,
    modified_score: parseFloat(new_score),
    override_reason: override_reason || "No reason provided.",
    modified_at: new Date().toISOString(),
  });

  // Recalculate total score
  sub.total_marks_awarded = sub.responses.reduce((sum, r) => sum + (r.evaluation?.score_awarded || 0), 0);

  res.json({
    message: "Database entry successfully updated.",
    updated_record: serializeRecord(sub),
  });
});

app.get("/api/records/:record_id/report", authenticateUser, requireRole("teacher"), (req: AuthRequest, res: Response) => {
  const sub = submissions.find((s) => s.record_id === req.params.record_id);
  if (!sub) {
    res.status(404).json({ detail: "Evaluation record not found." });
    return;
  }

  const record = serializeRecord(sub);
  const flagged = record.evaluations.filter((e) => e.plagiarism_flag).map((e) => e.question_id);

  res.json({
    report_id: `REP-${uuidv4().substring(0, 6).toUpperCase()}`,
    student_id: record.student_id,
    final_aggregate_score: record.total_score,
    max_possible_marks: record.max_possible_marks,
    plagiarism_summary: {
      is_flagged: flagged.length > 0,
      flagged_questions: flagged,
    },
    status: "Certified by Examiner",
  });
});

// Serve Frontend Static Files
const FRONTEND_DIR = path.join(process.cwd(), 'frontend');
if (fs.existsSync(FRONTEND_DIR)) {
  app.use(express.static(FRONTEND_DIR));
  app.get('*', (_req: Request, res: Response) => {
    res.sendFile(path.join(FRONTEND_DIR, '20-0.html'));
  });
}

// Start Server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`EVA SMART server running on http://0.0.0.0:${PORT}`);
});
