import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";
import { createServer as createViteServer } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "10mb" }));

// In-memory room store for online collaboration
interface RoomNote {
  id: string;
  title: string;
  content: string;
  updatedAt: string;
  updatedBy: string;
  tags: string[];
  folderId?: string;
  icon?: string;
}

interface RoomMember {
  id: string;
  name: string;
  color: string;
  activeNoteId?: string;
  lastSeen: number;
}

interface RoomComment {
  id: string;
  noteId: string;
  blockId?: string;
  author: string;
  text: string;
  createdAt: string;
}

interface RoomData {
  id: string;
  name: string;
  notes: Record<string, RoomNote>;
  members: Record<string, RoomMember>;
  comments: RoomComment[];
  clients: Array<{ res: express.Response; memberId: string }>;
}

const rooms: Record<string, RoomData> = {};

function getOrCreateRoom(roomId: string, name = "Shared Workspace"): RoomData {
  if (!rooms[roomId]) {
    rooms[roomId] = {
      id: roomId,
      name,
      notes: {},
      members: {},
      comments: [],
      clients: [],
    };
  }
  return rooms[roomId];
}

function broadcastToRoom(room: RoomData, eventType: string, payload: any) {
  const data = `data: ${JSON.stringify({ type: eventType, payload })}\n\n`;
  room.clients.forEach((client) => {
    try {
      client.res.write(data);
    } catch (err) {
      // client disconnected
    }
  });
}

// Clean up stale members every 30 seconds
setInterval(() => {
  const now = Date.now();
  Object.values(rooms).forEach((room) => {
    let changed = false;
    Object.keys(room.members).forEach((memberId) => {
      if (now - room.members[memberId].lastSeen > 45000) {
        delete room.members[memberId];
        changed = true;
      }
    });
    if (changed) {
      broadcastToRoom(room, "members_update", Object.values(room.members));
    }
  });
}, 15000);

// API Routes
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// AI Assistant endpoint using Gemini
app.post("/api/ai/ask", async (req, res) => {
  try {
    const { prompt, contextNote, action } = req.body;
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      res.status(400).json({
        error: "Missing GEMINI_API_KEY environment variable.",
        details: "Please add GEMINI_API_KEY in secrets to use AI capabilities.",
      });
      return;
    }

    const ai = new GoogleGenAI({ apiKey });

    let systemInstruction =
      "You are an AI assistant for a hybrid Obsidian & Notion note-taking app. Format output using clean Markdown, including headers, task checkboxes `- [ ]`, callouts `> [!NOTE]`, code blocks, or bidirectional links `[[Note Title]]` when relevant.";

    let userPrompt = prompt;

    if (action === "summarize") {
      userPrompt = `Please summarize the following note concisely with bullet points and key takeaways:\n\nTitle: ${contextNote?.title}\nContent:\n${contextNote?.content}`;
    } else if (action === "extract_links") {
      userPrompt = `Analyze this note and suggest relevant topic concepts or note titles that could be linked using Obsidian [[WikiLink]] syntax.\n\nNote Content:\n${contextNote?.content}`;
    } else if (action === "expand") {
      userPrompt = `Expand on this draft topic into a well-structured Notion/Obsidian style page with sections, headers, and key actionable points:\n\n${prompt}`;
    } else if (action === "database") {
      userPrompt = `Organize the key items from this note into a structured JSON database table format with properties like Title, Status, Priority, Tags, and Due Date:\n\n${contextNote?.content}`;
    }

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: userPrompt,
      config: {
        systemInstruction,
      },
    });

    res.json({ result: response.text });
  } catch (error: any) {
    console.error("AI Error:", error);
    res.status(500).json({ error: error?.message || "Failed to call Gemini API" });
  }
});

// Collaboration SSE Endpoint
app.get("/api/sync/room/stream/:roomId", (req, res) => {
  const { roomId } = req.params;
  const memberId = (req.query.memberId as string) || `user_${Math.random().toString(36).substring(2, 7)}`;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const room = getOrCreateRoom(roomId);
  const clientObj = { res, memberId };
  room.clients.push(clientObj);

  // Send initial room snapshot
  res.write(
    `data: ${JSON.stringify({
      type: "init",
      payload: {
        roomId: room.id,
        roomName: room.name,
        notes: Object.values(room.notes),
        members: Object.values(room.members),
        comments: room.comments,
      },
    })}\n\n`
  );

  req.on("close", () => {
    room.clients = room.clients.filter((c) => c.res !== res);
    if (room.members[memberId]) {
      delete room.members[memberId];
      broadcastToRoom(room, "members_update", Object.values(room.members));
    }
  });
});

// Join Room / Update Presence
app.post("/api/sync/room/join", (req, res) => {
  const { roomId, roomName, member } = req.body;
  if (!roomId || !member?.id) {
    res.status(400).json({ error: "Missing roomId or member details" });
    return;
  }

  const room = getOrCreateRoom(roomId, roomName || "Shared Workspace");
  room.members[member.id] = {
    ...member,
    lastSeen: Date.now(),
  };

  broadcastToRoom(room, "members_update", Object.values(room.members));
  res.json({
    success: true,
    roomName: room.name,
    notes: Object.values(room.notes),
    members: Object.values(room.members),
    comments: room.comments,
  });
});

// Update presence heartbeat
app.post("/api/sync/room/presence", (req, res) => {
  const { roomId, memberId, activeNoteId } = req.body;
  const room = rooms[roomId];
  if (room && room.members[memberId]) {
    room.members[memberId].lastSeen = Date.now();
    if (activeNoteId !== undefined) {
      room.members[memberId].activeNoteId = activeNoteId;
    }
    broadcastToRoom(room, "members_update", Object.values(room.members));
  }
  res.json({ ok: true });
});

// Sync Note Updates across online collaborators
app.post("/api/sync/room/update-note", (req, res) => {
  const { roomId, note } = req.body;
  if (!roomId || !note?.id) {
    res.status(400).json({ error: "Missing roomId or note" });
    return;
  }

  const room = getOrCreateRoom(roomId);
  room.notes[note.id] = note;

  broadcastToRoom(room, "note_updated", note);
  res.json({ success: true, note });
});

// Delete Note in Room
app.post("/api/sync/room/delete-note", (req, res) => {
  const { roomId, noteId } = req.body;
  const room = rooms[roomId];
  if (room && room.notes[noteId]) {
    delete room.notes[noteId];
    broadcastToRoom(room, "note_deleted", { noteId });
  }
  res.json({ success: true });
});

// Add Collaboration Comment
app.post("/api/sync/room/comment", (req, res) => {
  const { roomId, comment } = req.body;
  if (!roomId || !comment) {
    res.status(400).json({ error: "Invalid comment" });
    return;
  }

  const room = getOrCreateRoom(roomId);
  const newComment: RoomComment = {
    id: `cmt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    ...comment,
    createdAt: new Date().toISOString(),
  };

  room.comments.push(newComment);
  broadcastToRoom(room, "comment_added", newComment);
  res.json({ success: true, comment: newComment });
});

async function start() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Obsidian-Notion Workspace] Server listening on port ${PORT}`);
  });
}

start();
