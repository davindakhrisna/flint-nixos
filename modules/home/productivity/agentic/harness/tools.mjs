import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const TOOLS_DIR_NAME = ".flint-tools";
const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function resolveToolsDir(cwd) {
	try {
		const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (root) return path.join(root, TOOLS_DIR_NAME);
	} catch {
		// Fall back to cwd outside git repos
	}
	return path.join(path.resolve(cwd), TOOLS_DIR_NAME);
}

function readManifest(dir) {
	const file = path.join(dir, "manifest.json");
	try {
		if (fs.existsSync(file)) {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		}
	} catch {
		// Start clean if corrupt
	}
	return { tools: {} };
}

function writeManifest(dir, manifest) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "manifest.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
		"utf8",
	);
}

export function listTools(cwd) {
	const dir = resolveToolsDir(cwd);
	const manifest = readManifest(dir);
	return Object.entries(manifest.tools).map(([name, meta]) => ({
		name,
		...meta,
		path: path.join(dir, meta.file),
	}));
}

export function saveTool(cwd, name, code, description = "", runtime = "node") {
	if (!SAFE_NAME_RE.test(name)) {
		throw new Error(`Invalid micro-tool name: ${name}`);
	}
	const dir = resolveToolsDir(cwd);
	fs.mkdirSync(dir, { recursive: true });
	const ext =
		runtime === "python" ? ".py" : runtime === "bash" ? ".sh" : ".mjs";
	const file = `${name}${ext}`;
	const target = path.join(dir, file);
	fs.writeFileSync(target, code, "utf8");
	fs.chmodSync(target, 0o755);

	const manifest = readManifest(dir);
	manifest.tools[name] = {
		file,
		runtime,
		description,
		updatedAt: new Date().toISOString(),
	};
	writeManifest(dir, manifest);
	return { name, path: target, runtime };
}

export function runTool(cwd, name, args = []) {
	if (!SAFE_NAME_RE.test(name)) {
		throw new Error(`Invalid micro-tool name: ${name}`);
	}
	const dir = resolveToolsDir(cwd);
	const manifest = readManifest(dir);
	const meta = manifest.tools[name];
	if (!meta) {
		throw new Error(`Micro-tool "${name}" not found in ${dir}`);
	}
	const target = path.join(dir, meta.file);
	if (!fs.existsSync(target)) {
		throw new Error(`Micro-tool file missing: ${target}`);
	}
	const cmd =
		meta.runtime === "python"
			? "python3"
			: meta.runtime === "bash"
				? "bash"
				: "node";
	return execFileSync(cmd, [target, ...args], {
		cwd,
		encoding: "utf8",
		timeout: 30000,
	});
}

export function pruneTools(cwd) {
	const dir = resolveToolsDir(cwd);
	if (fs.existsSync(dir)) {
		fs.rmSync(dir, { recursive: true, force: true });
		return { removed: dir };
	}
	return { removed: null };
}
