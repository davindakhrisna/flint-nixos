import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CONFIG_DIR = path.join(os.homedir(), ".config", "flint-harness");
const CACHE_DIR = path.join(os.homedir(), ".cache", "flint-harness");
const DATA_DIR = path.join(os.homedir(), ".local", "share", "flint-harness");

export const PATHS = {
	configDir: CONFIG_DIR,
	configFile: path.join(CONFIG_DIR, "config.json"),
	mcpServersFile: path.join(CONFIG_DIR, "mcp-servers.json"),
	sessionsDir: path.join(CACHE_DIR, "sessions"),
	cochangeDir: path.join(CACHE_DIR, "cochange"),
	spilloverDir: path.join(os.tmpdir(), "flint-harness"),
	tracesDir: path.join(DATA_DIR, "traces"),
	evalsDir: path.join(DATA_DIR, "evals"),
};

export const DEFAULT_CONFIG = {
	verifyLoop: "ask", // "ask" | "on" | "off"
	maxRounds: 2,
	maxRawReadLines: 200,
	maxSliceLines: 80,
	doomLoopErrorThreshold: 3,
	doomLoopEditThreshold: 4,
	blastRadiusThreshold: 0.4,
	outputMaxLines: 120,
	outputMaxChars: 6000,
	reviewerEffort: "medium",
};

export function ensureDir(dir) {
	fs.mkdirSync(dir, { recursive: true });
}

export function loadConfig() {
	try {
		if (fs.existsSync(PATHS.configFile)) {
			const parsed = JSON.parse(fs.readFileSync(PATHS.configFile, "utf8"));
			return { ...DEFAULT_CONFIG, ...parsed };
		}
	} catch {
		// Fall back to defaults on corrupt config
	}
	return { ...DEFAULT_CONFIG };
}

export function saveConfig(patch) {
	ensureDir(PATHS.configDir);
	const merged = { ...loadConfig(), ...patch };
	fs.writeFileSync(
		PATHS.configFile,
		`${JSON.stringify(merged, null, 2)}\n`,
		"utf8",
	);
	return merged;
}

export function resolveSessionId(rawId, cwd) {
	const seed =
		rawId ||
		process.env.FLINT_HARNESS_SESSION ||
		process.env.ANTIGRAVITY_CONVERSATION_ID ||
		process.env.OPENCODE_SESSION_ID ||
		process.env.PI_SESSION_ID ||
		cwd ||
		"default";
	return crypto
		.createHash("sha256")
		.update(String(seed))
		.digest("hex")
		.slice(0, 16);
}

export function loadSession(sessionId) {
	const file = path.join(PATHS.sessionsDir, `${sessionId}.json`);
	try {
		if (fs.existsSync(file)) {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		}
	} catch {
		// Re-initialize on corrupt state
	}
	return {
		id: sessionId,
		loopEnabled: null,
		loopPrompted: false,
		rounds: 0,
		editedFiles: [],
		fileHistory: {},
		errorCounts: {},
		doomResetCount: 0,
		originalSpec: "",
		lastUserInput: "",
		lastDenied: null,
		parentModel: "",
		parentProvider: "",
		updatedAt: Date.now(),
	};
}

export function saveSession(session) {
	ensureDir(PATHS.sessionsDir);
	session.updatedAt = Date.now();
	const file = path.join(PATHS.sessionsDir, `${session.id}.json`);
	fs.writeFileSync(file, JSON.stringify(session, null, 2), "utf8");
}

export function logTrace(event) {
	try {
		ensureDir(PATHS.tracesDir);
		const now = new Date();
		const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
		const file = path.join(PATHS.tracesDir, `${month}.jsonl`);
		const record = {
			ts: now.toISOString(),
			...event,
		};
		fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// Never fail agent execution due to telemetry I/O
	}
}

export function captureFailureFixture(fixture) {
	try {
		ensureDir(PATHS.evalsDir);
		const slug = crypto
			.createHash("sha256")
			.update(JSON.stringify({ kind: fixture.kind, key: fixture.key }))
			.digest("hex")
			.slice(0, 12);
		const file = path.join(PATHS.evalsDir, `captured-${slug}.json`);
		if (fs.existsSync(file)) return file;
		fs.writeFileSync(
			file,
			`${JSON.stringify({ capturedAt: new Date().toISOString(), ...fixture }, null, 2)}\n`,
			"utf8",
		);
		return file;
	} catch {
		return null;
	}
}
