import {
	Dirent,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { backupConfig, cleanupManagedConfig } from "./install.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "oh-pi-install-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("backupConfig", () => {
	it.skipIf(process.platform === "win32")("skips non-regular entries but preserves files and links", () => {
		const home = makeTempDir();
		const agent = join(home, ".pi", "agent");
		const intercom = join(agent, "intercom");
		mkdirSync(intercom, { recursive: true });
		writeFileSync(join(intercom, "config.json"), "{}");
		symlinkSync("config.json", join(intercom, "link"));
		writeFileSync(join(intercom, "broker.sock"), "");
		const isFile = Dirent.prototype.isFile;
		const fileCheck = vi.spyOn(Dirent.prototype, "isFile").mockImplementation(function (this: Dirent) {
			return this.name !== "broker.sock" && isFile.call(this);
		});
		vi.stubEnv("HOME", home);
		try {
			const backup = join(backupConfig(), "intercom");
			expect(existsSync(join(backup, "broker.sock"))).toBe(false);
			expect(readFileSync(join(backup, "config.json"), "utf8")).toBe("{}");
			expect(readlinkSync(join(backup, "link"))).toBe("config.json");
			expect(existsSync(join(intercom, "broker.sock"))).toBe(true);
		} finally {
			vi.unstubAllEnvs();
			fileCheck.mockRestore();
		}
	});
});

describe("cleanupManagedConfig", () => {
	it("removes managed files and directories while preserving unmanaged data", () => {
		const dir = makeTempDir();

		writeFileSync(join(dir, "auth.json"), "{}");
		writeFileSync(join(dir, "settings.json"), "{}");
		writeFileSync(join(dir, "models.json"), "{}");
		writeFileSync(join(dir, "keybindings.json"), "{}");
		writeFileSync(join(dir, "AGENTS.md"), "# test");

		mkdirSync(join(dir, "extensions"), { recursive: true });
		writeFileSync(join(dir, "extensions", "x.ts"), "export default {}");
		mkdirSync(join(dir, "skills"), { recursive: true });
		writeFileSync(join(dir, "skills", "x.md"), "skill");
		mkdirSync(join(dir, "themes"), { recursive: true });
		writeFileSync(join(dir, "themes", "x.json"), "{}");

		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(join(dir, "sessions", "keep.json"), "{}");
		writeFileSync(join(dir, "pi-crash.log"), "keep");

		cleanupManagedConfig(dir);

		expect(existsSync(join(dir, "auth.json"))).toBe(false);
		expect(existsSync(join(dir, "settings.json"))).toBe(false);
		expect(existsSync(join(dir, "models.json"))).toBe(false);
		expect(existsSync(join(dir, "keybindings.json"))).toBe(false);
		expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
		expect(existsSync(join(dir, "extensions"))).toBe(false);
		expect(existsSync(join(dir, "skills"))).toBe(false);
		expect(existsSync(join(dir, "themes"))).toBe(false);

		expect(existsSync(join(dir, "sessions", "keep.json"))).toBe(true);
		expect(existsSync(join(dir, "pi-crash.log"))).toBe(true);
	});
});
