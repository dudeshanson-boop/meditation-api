require("dotenv").config();
const express  = require("express");
const cors     = require("cors");
const rateLimit = require("express-rate-limit");
const multer   = require("multer");
const FormData = require("form-data");
const fs       = require("fs");
const path     = require("path");

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: "50mb" }));
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",")
    : "*",
}));

// Multer — audio uploads stored in /tmp (works on Railway/Render)
const upload = multer({
  dest: "/tmp/meditation-uploads/",
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
});

const limiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  message: { error: "Too many requests — please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const MOCK_MODE = process.env.MOCK_MODE === "true";
if (MOCK_MODE) console.log("⚠  MOCK MODE — no real API calls");

// ── Health check ─────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "AI Meditation Studio API",
    provider: process.env.AI_PROVIDER || "openai",
    model: process.env.AI_MODEL || (process.env.AI_PROVIDER === "anthropic" ? "claude-sonnet-4-6" : "gpt-4o-mini"),
    voiceCloning: !!process.env.ELEVENLABS_API_KEY,
    mockMode: MOCK_MODE,
  });
});

// ══════════════════════════════════════════════════════════════════════════════
//  SCRIPT GENERATION
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/generate", limiter, async (req, res) => {
  const { practice, duration, context, goals, notes } = req.body;
  if (!practice || !duration || !context) {
    return res.status(400).json({ error: "practice, duration, and context are required." });
  }
  try {
    const script = await callAI(buildPrompt({ practice, duration, context, goals, notes }));
    res.json({ script, title: `${practice} — ${context} (${duration})` });
  } catch (err) {
    console.error("Generate error:", err.message);
    res.status(500).json({ error: "Script generation failed. Please try again." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//  VOICE CLONING  (ElevenLabs)
// ══════════════════════════════════════════════════════════════════════════════

// POST /api/voices/clone
// Multipart: audio file + name
// Returns: { voiceId, name, previewUrl }
app.post("/api/voices/clone", upload.single("audio"), async (req, res) => {
  const { name, description } = req.body;
  if (!req.file) return res.status(400).json({ error: "Audio file required." });
  if (!name)     return res.status(400).json({ error: "Voice name required." });

  const elKey = process.env.ELEVENLABS_API_KEY;
  if (!elKey) return res.status(503).json({ error: "Voice cloning not configured on this server. Add ELEVENLABS_API_KEY." });

  try {
    const form = new FormData();
    form.append("name", name);
    form.append("description", description || "Cloned via AI Meditation Studio");
    form.append("files", fs.createReadStream(req.file.path), {
      filename: req.file.originalname || "voice_sample.m4a",
      contentType: req.file.mimetype || "audio/m4a",
    });

    const elRes = await fetch("https://api.elevenlabs.io/v1/voices/add", {
      method: "POST",
      headers: { "xi-api-key": elKey, ...form.getHeaders() },
      body: form,
    });

    // Clean up temp file
    fs.unlink(req.file.path, () => {});

    if (!elRes.ok) {
      const err = await elRes.text();
      throw new Error(`ElevenLabs ${elRes.status}: ${err}`);
    }

    const data = await elRes.json();
    res.json({
      voiceId: data.voice_id,
      name,
      message: "Voice cloned successfully",
    });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    console.error("Clone error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/voices
// Returns all cloned voices in this ElevenLabs account
app.get("/api/voices", async (req, res) => {
  const elKey = process.env.ELEVENLABS_API_KEY;
  if (!elKey) return res.json({ voices: [] });

  try {
    const elRes = await fetch("https://api.elevenlabs.io/v1/voices", {
      headers: { "xi-api-key": elKey },
    });
    const data = await elRes.json();
    // Return only cloned voices (not pre-made)
    const cloned = (data.voices || [])
      .filter(v => v.category === "cloned")
      .map(v => ({
        voiceId: v.voice_id,
        name: v.name,
        description: v.description,
        previewUrl: v.preview_url,
        createdAt: v.created_at_unix,
      }));
    res.json({ voices: cloned });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/voices/:voiceId
app.delete("/api/voices/:voiceId", async (req, res) => {
  const elKey = process.env.ELEVENLABS_API_KEY;
  if (!elKey) return res.status(503).json({ error: "Not configured." });

  try {
    const elRes = await fetch(`https://api.elevenlabs.io/v1/voices/${req.params.voiceId}`, {
      method: "DELETE",
      headers: { "xi-api-key": elKey },
    });
    if (!elRes.ok) throw new Error(`ElevenLabs ${elRes.status}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/speak
// Body: { text, voiceId, stability, similarityBoost }
// Streams back MP3 audio
app.post("/api/speak", limiter, async (req, res) => {
  const { text, voiceId, stability = 0.5, similarityBoost = 0.85 } = req.body;
  if (!text)    return res.status(400).json({ error: "text required" });
  if (!voiceId) return res.status(400).json({ error: "voiceId required" });

  const elKey = process.env.ELEVENLABS_API_KEY;
  if (!elKey) return res.status(503).json({ error: "Voice cloning not configured." });

  // Mock mode — return silence indicator
  if (MOCK_MODE) {
    return res.json({ mock: true, message: "Mock mode — no audio generated" });
  }

  try {
    const elRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`, {
      method: "POST",
      headers: {
        "xi-api-key": elKey,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
      },
      body: JSON.stringify({
        text,
        model_id: "eleven_turbo_v2",
        voice_settings: {
          stability,
          similarity_boost: similarityBoost,
          style: 0.3,
          use_speaker_boost: true,
        },
      }),
    });

    if (!elRes.ok) {
      const err = await elRes.text();
      throw new Error(`ElevenLabs ${elRes.status}: ${err}`);
    }

    res.set("Content-Type", "audio/mpeg");
    res.set("Transfer-Encoding", "chunked");
    elRes.body.pipe(res);
  } catch (err) {
    console.error("Speak error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/speak-full
// Generates the ENTIRE script as one audio file (for download)
// Body: { script, voiceId }
// Returns: { audioUrl } — base64 encoded MP3
app.post("/api/speak-full", limiter, async (req, res) => {
  const { script, voiceId } = req.body;
  if (!script || !voiceId) return res.status(400).json({ error: "script and voiceId required" });

  const elKey = process.env.ELEVENLABS_API_KEY;
  if (!elKey) return res.status(503).json({ error: "Not configured." });

  // Strip production notes and parse clean text
  const notesIdx = script.search(/(PRODUCTION NOTES:|PRODUCTION TIPS:)/i);
  const clean = (notesIdx > -1 ? script.slice(0, notesIdx) : script)
    .replace(/\(PAUSE\s*\d+(?:\.\d+)?s?\)/gi, "...") // pauses → ellipsis
    .replace(/[#*_`]/g, "")
    .trim();

  if (clean.length > 5000) {
    return res.status(400).json({ error: "Script too long for full generation. Use segment mode instead." });
  }

  try {
    const elRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
      method: "POST",
      headers: {
        "xi-api-key": elKey,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
      },
      body: JSON.stringify({
        text: clean,
        model_id: "eleven_turbo_v2",
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.85,
          style: 0.3,
          use_speaker_boost: true,
        },
      }),
    });

    if (!elRes.ok) {
      const err = await elRes.text();
      throw new Error(`ElevenLabs ${elRes.status}: ${err}`);
    }

    const buffer = await elRes.arrayBuffer();
    const base64 = Buffer.from(buffer).toString("base64");
    res.json({ audio: base64, mimeType: "audio/mpeg" });
  } catch (err) {
    console.error("Speak-full error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//  WEEKLY INSIGHT
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/weekly-insight", limiter, async (req, res) => {
  const { sessions, avgMood, streak } = req.body;
  if (!sessions || sessions.length === 0) {
    return res.json({ insight: "Complete some sessions this week to get your personalised insight." });
  }
  const sessionSummary = sessions.slice(-7)
    .map(s => `- ${s.title} (before: ${s.preRating||"?"}/10, after: ${s.postRating||"?"}/10)`)
    .join("\n");

  const prompt = `You are a warm, evidence-informed wellness coach. A user has shared their week of meditation practice. Write a brief, personal, non-sycophantic 3-4 sentence reflection. Note patterns, acknowledge effort, offer one specific suggestion. Be honest.

Their week:
- Sessions: ${sessions.length}
- Avg mood: ${avgMood || "not tracked"}
- Streak: ${streak} days
${sessionSummary}

Second person ("You..."). No headers. Just a warm direct paragraph.`;

  try {
    const text = await callAI(prompt);
    res.json({ insight: text.trim() });
  } catch (err) {
    res.status(500).json({ insight: "Couldn't generate your insight right now." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//  AI PROVIDER
// ══════════════════════════════════════════════════════════════════════════════

// ── AI Provider — swap by setting AI_PROVIDER env var ────────────────────────
// AI_PROVIDER=openai   → uses OPENAI_API_KEY  (GPT-4o Mini by default, cheapest)
// AI_PROVIDER=anthropic → uses ANTHROPIC_API_KEY (Claude)
// Default: openai

async function callAI(prompt) {
  if (MOCK_MODE) return mockScript();

  const provider = (process.env.AI_PROVIDER || "openai").toLowerCase();

  if (provider === "anthropic") {
    return callAnthropic(prompt);
  } else {
    return callOpenAI(prompt);
  }
}

async function callOpenAI(prompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not set. Add it in Railway Variables.");

  const model = process.env.AI_MODEL || "gpt-4o-mini"; // cheapest good model

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: 1200,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.7,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`OpenAI ${res.status}: ${err}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

async function callAnthropic(prompt) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set.");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: process.env.AI_MODEL || "claude-sonnet-4-6",
      max_tokens: 1200,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Anthropic ${res.status}: ${err}`);
  }
  const data = await res.json();
  return data.content?.map(b => b.text || "").join("") || "";
}

function buildPrompt({ practice, duration, context, goals, notes }) {
  const goalsLine = goals ? `What they hope to get: ${goals}` : "";
  const notesLine = notes ? `Avoid: ${notes}` : "";
  return `You are an evidence-informed mindfulness guide writing a personalized guided meditation script for text-to-speech playback.

ABOUT THIS PERSON:
- What's going on for them: "${context}"
${goalsLine ? `- ${goalsLine}` : ""}
${notesLine ? `- ${notesLine}` : ""}
- Practice: ${practice}
- Duration: ${duration}

Write a complete, ready-to-speak script that feels written specifically for this person.

PERSONALIZATION RULES:
- Reference what they shared in your own words early — show you heard them
- If they named physical sensations, address that body area specifically
- Match emotional tone to their goals
- Close with one concrete action relevant to their situation

SCRIPT RULES:
- Begin IMMEDIATELY — NO title, NO header, NO exercise name
- Warm, non-spiritual 2-sentence opening
- Normalize mind-wandering explicitly and early
- Non-evaluative language: "notice", "whatever you find is fine", "gently return"
- Pauses: (PAUSE 2s), (PAUSE 3s), (PAUSE 5s) — use generously
- Count breathing cycles slowly
- Check in at least twice mid-session
- Close: 0-10 rating + one offline action
- NEVER "should feel". No markdown. No headers. No jargon.

After the script add:
PRODUCTION NOTES: [3 TTS tips]`;
}

function mockScript() {
  return new Promise(resolve => setTimeout(() => resolve(`Find a comfortable position and let your eyes close, or soften your gaze downward.
Take a moment to arrive here — you don't need to be anywhere else right now.

(PAUSE 3s)

It's completely normal for your mind to wander during this practice.
That's not a problem — every time you notice, that moment of noticing is the practice working.

(PAUSE 2s)

Let's take three breaths together to settle in.
Breathe in slowly... and out.

(PAUSE 3s)

Breathe in... and out.

(PAUSE 3s)

One more time, breathe in... and out.

(PAUSE 5s)

Notice the weight of your body wherever you're sitting or lying.
Feel the surface beneath you — whatever that contact feels like right now, that's fine.

(PAUSE 3s)

Bring your attention to your breath, not trying to change it, just noticing it.

(PAUSE 5s)

Breathe in for a count of four — one, two, three, four.
Hold gently — one, two, three, four.
Breathe out slowly — one, two, three, four.

(PAUSE 3s)

Let's do that two more times at your own pace.

(PAUSE 10s)

Checking in — notice where you are on a scale of zero to ten right now.

(PAUSE 3s)

We're about halfway through. You're doing well.

(PAUSE 2s)

Breathe in — one, two, three, four.
Hold — one, two, three, four.
Breathe out — one, two, three, four.

(PAUSE 10s)

As we close, take one full breath in through your nose.

(PAUSE 2s)

And a long, slow exhale through your mouth.

(PAUSE 3s)

Before you move on, pick one small thing you can do in the next hour
to carry this quality of attention with you.

(PAUSE 2s)

When you're ready, gently bring your awareness back to the room.

PRODUCTION NOTES: Speak slowly. Pause generously. Keep tone warm.`), 800));
}

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✦ Meditation Studio API running on port ${PORT}`);
  console.log(`  AI provider:   ${process.env.AI_PROVIDER || "openai"}`);
  console.log(`  AI model:      ${process.env.AI_MODEL || (process.env.AI_PROVIDER === "anthropic" ? "claude-sonnet-4-6" : "gpt-4o-mini")}`);
  console.log(`  Voice cloning: ${process.env.ELEVENLABS_API_KEY ? "✓ enabled" : "✗ add ELEVENLABS_API_KEY"}`);
  console.log(`  Mock mode: ${MOCK_MODE ? "✓ on" : "✗ off"}`);
});
