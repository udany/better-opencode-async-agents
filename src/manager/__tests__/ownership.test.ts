import { afterAll, describe, expect, test } from "bun:test";
import path from "node:path";

// Storage is decided when the module loads, so the directory is set first and
// the manager is imported afterwards. The records live under the repository's
// scratch folder, never in the user's real task file.
process.env.BGAGENT_STORAGE_DIR = path.join(process.cwd(), ".temp", "ownership-test");

const { BackgroundManager, sameDirectory } = await import("../index");
const { deletePersistedTask, saveTask } = await import("../../storage");
import type { PersistedTask } from "../../types";

function record(overrides: Partial<PersistedTask> = {}): PersistedTask {
	return {
		description: "some work",
		agent: "builder",
		parentSessionID: "ses_parent",
		createdAt: new Date().toISOString(),
		status: "running",
		resumeCount: 1,
		isForked: false,
		kind: "autonomous",
		...overrides,
	};
}

function managerAt(directory: string, parentDirectory?: string) {
	const persistedInto: string[] = [];
	const manager = Object.assign(Object.create(BackgroundManager.prototype), {
		tasks: new Map(),
		directory,
		ctx: {
			session: {
				get: async () => {
					if (parentDirectory === undefined) throw new Error("parent gone");
					return { directory: parentDirectory };
				},
			},
		},
		persistTask: async () => {
			persistedInto.push(directory);
		},
	}) as InstanceType<typeof BackgroundManager>;
	return { manager, tasks: manager.tasks };
}

const written: string[] = [];
async function writeTask(sessionID: string, overrides: Partial<PersistedTask> = {}) {
	await saveTask(sessionID, record(overrides));
	written.push(sessionID);
}

afterAll(async () => {
	for (const id of written) await deletePersistedTask(id);
});

describe("sameDirectory", () => {
	test("separators, case and trailing separators are not identity", () => {
		expect(sameDirectory("E:\\Dev\\udany-karaoke", "e:/dev/udany-karaoke/")).toBe(true);
		expect(sameDirectory("E:\\a", "E:\\b")).toBe(false);
		expect(sameDirectory(undefined, "E:\\a")).toBe(false);
	});
});

describe("a task belongs to the instance that launched it", () => {
	test("the owning instance adopts it and keeps it in memory", async () => {
		await writeTask("ses_owned1", { directory: "E:\\Dev\\udany-karaoke" });
		const { manager, tasks } = managerAt("E:/Dev/udany-karaoke");

		const task = await manager.resolveEventTask("ses_owned1");

		expect(task?.sessionID).toBe("ses_owned1");
		expect(tasks.has("ses_owned1")).toBe(true);
	});

	test("another directory's instance leaves it alone", async () => {
		await writeTask("ses_foreign1", { directory: "E:\\Obsidian\\Pythia" });
		const { manager, tasks } = managerAt("E:\\Dev\\udany-karaoke");

		const task = await manager.resolveEventTask("ses_foreign1");

		// Three instances share one process and one task file; the two that do not
		// own the directory must not announce the turn as well.
		expect(task).toBeUndefined();
		expect(tasks.has("ses_foreign1")).toBe(false);
	});

	test("a record without a directory is adopted when its parent lives here", async () => {
		await writeTask("ses_legacy1", { directory: undefined });
		const { manager, tasks } = managerAt("E:\\Dev\\udany-karaoke", "E:\\Dev\\udany-karaoke");

		const task = await manager.resolveEventTask("ses_legacy1");

		expect(task?.sessionID).toBe("ses_legacy1");
		expect(task?.directory).toBe("E:\\Dev\\udany-karaoke");
		expect(tasks.has("ses_legacy1")).toBe(true);
	});

	test("a record without a directory whose parent lives elsewhere is left alone", async () => {
		await writeTask("ses_legacy2", { directory: undefined });
		const { manager, tasks } = managerAt("E:\\Dev\\udany-karaoke", "C:\\Users\\UDany");

		expect(await manager.resolveEventTask("ses_legacy2")).toBeUndefined();
		expect(tasks.has("ses_legacy2")).toBe(false);
	});

	test("a record whose owner cannot be established is left alone", async () => {
		await writeTask("ses_legacy3", { directory: undefined });
		const { manager, tasks } = managerAt("E:\\Dev\\udany-karaoke", undefined);

		expect(await manager.resolveEventTask("ses_legacy3")).toBeUndefined();
		expect(tasks.has("ses_legacy3")).toBe(false);
	});
});
