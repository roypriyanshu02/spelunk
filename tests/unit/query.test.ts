import { expect, test, describe, beforeEach, afterEach } from "vitest";
import {
  SpelunkDB,
  scanDirectory,
  runFind,
  runOutline,
  runDeps,
  runExport,
  runExplain,
  runDiff,
} from "@core";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DB = ".spelunk.query-test.db";

describe("Query functions", () => {
  let db: SpelunkDB;
  const dbPath = path.resolve(TEST_DB);

  beforeEach(() => {
    for (const f of [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`]) {
      rmSync(f, { force: true });
    }
    db = new SpelunkDB(TEST_DB);
    db.upsertFiles([
      {
        path: "src/main.ts",
        parsed: true,
        hash: "h1",
        exports: ["main", "start"],
        imports: ["src/utils.ts"],
      },
      {
        path: "src/utils.ts",
        parsed: true,
        hash: "h2",
        exports: ["helper"],
        imports: [],
      },
      {
        path: "src/failed.ts",
        parsed: false,
        reason: "parse error",
        exports: [],
        imports: [],
      },
      {
        path: "lib/old.ts",
        parsed: true,
        hash: "h3",
        exports: ["Alpha", "Beta"],
        imports: ["fs", "path"],
      },
      {
        path: "lib/new.ts",
        parsed: true,
        hash: "h4",
        exports: ["Beta", "Gamma"],
        imports: ["path", "crypto"],
      },
    ]);
    db.updateFilesImports(new Map([["src/main.ts", ["src/utils.ts"]]]));
    db.close();
  });

  afterEach(() => {
    for (const f of [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`]) {
      rmSync(f, { force: true });
    }
  });

  test("runFind should search for symbols and return matching file records", async () => {
    const res = await runFind("helper", dbPath);
    expect(res.files).toHaveLength(1);
    expect(res.files[0].path).toBe("src/utils.ts");
    expect(res.total_count).toBe(1);
    expect(res.has_more).toBe(false);
  });

  test("runFind should throw if db does not exist", async () => {
    await expect(runFind("helper", "nonexistent.db")).rejects.toThrow("No database found");
  });

  test("runOutline should outline specific file details", async () => {
    const res = await runOutline("src/main.ts", dbPath);
    expect(res.files).toHaveLength(1);
    expect(res.files[0].path).toBe("src/main.ts");

    const missingRes = await runOutline("missing.ts", dbPath);
    expect(missingRes.files).toHaveLength(0);
  });

  test("runDeps should outline dependencies in both directions", async () => {
    const outDeps = await runDeps("src/main.ts", "out", 1, dbPath);
    expect(outDeps.files).toHaveLength(1);
    expect(outDeps.files[0].path).toBe("src/utils.ts");
    expect(outDeps.total_count).toBe(1);
    expect(outDeps.has_more).toBe(false);

    const inDeps = await runDeps("src/utils.ts", "in", 1, dbPath);
    expect(inDeps.files).toHaveLength(1);
    expect(inDeps.files[0].path).toBe("src/main.ts");
    expect(inDeps.total_count).toBe(1);
    expect(inDeps.has_more).toBe(false);

    const missingDeps = await runDeps("missing.ts", "out", 1, dbPath);
    expect(missingDeps.files).toHaveLength(0);
    expect(missingDeps.total_count).toBe(0);
    expect(missingDeps.has_more).toBe(false);
  });

  test("runExport should format files as JSON and Markdown", async () => {
    const jsonRes = (await runExport("json", dbPath)) as { files: any[] };
    expect(jsonRes.files).toHaveLength(5);

    const mdRes = await runExport("md", dbPath);
    expect(typeof mdRes).toBe("string");
    expect(mdRes).toContain("# Spelunk Codemap Export");
    expect(mdRes).toContain("## src/main.ts");
    expect(mdRes).toContain("## src/utils.ts");
    expect(mdRes).toContain("- **Reason**: parse error");
  });

  test("runExplain should throw on missing file in database", async () => {
    await expect(runExplain("missing.ts", false, dbPath)).rejects.toThrow("File not indexed");
  });

  test("runExplain should throw on missing summary cache when summarize is false", async () => {
    await expect(runExplain("src/main.ts", false, dbPath)).rejects.toThrow("No summary cached");
  });

  test("runExplain should throw on missing agentSummary when summarize is true", async () => {
    await expect(runExplain("src/main.ts", true, dbPath)).rejects.toThrow(
      "Provide the summary text",
    );
  });

  test("runExplain should throw when file does not exist on disk during summarize", async () => {
    await expect(runExplain("src/main.ts", true, dbPath, "summary text")).rejects.toThrow(
      "File not found on disk",
    );
  });

  test("runDiff should detect added and removed exports and imports", async () => {
    const result = await runDiff("lib/old.ts", "lib/new.ts", dbPath);

    expect(result.exports.added).toEqual(["Gamma"]);
    expect(result.exports.removed).toEqual(["Alpha"]);
    expect(result.imports.added).toEqual(["crypto"]);
    expect(result.imports.removed).toEqual(["fs"]);
  });

  test("runDiff should return empty diffs for identical files", async () => {
    const result = await runDiff("lib/old.ts", "lib/old.ts", dbPath);

    expect(result.exports.added).toEqual([]);
    expect(result.exports.removed).toEqual([]);
    expect(result.imports.added).toEqual([]);
    expect(result.imports.removed).toEqual([]);
  });

  test("runDiff should throw when second file is missing from database", async () => {
    await expect(runDiff("src/main.ts", "missing.ts", dbPath)).rejects.toThrow(
      "File not indexed: missing.ts",
    );
  });

  test("runFind ranks direct definitions above barrel index.ts re-exports and includes line numbers", async () => {
    const localDb = new SpelunkDB(dbPath);
    try {
      localDb.upsertFiles([
        {
          path: "src/index.ts",
          parsed: true,
          hash: "h-barrel",
          exports: ["WidgetService"],
          imports: ["./widget"],
          symbols: [{ name: "WidgetService", kind: "re-export", line: 1 }],
        },
        {
          path: "src/widget.ts",
          parsed: true,
          hash: "h-def",
          exports: ["WidgetService"],
          imports: [],
          symbols: [{ name: "WidgetService", kind: "class", line: 12 }],
        },
      ]);
    } finally {
      localDb.close();
    }

    const res = await runFind("WidgetService", dbPath);
    expect(res.files).toHaveLength(2);
    expect(res.files[0].path).toBe("src/widget.ts");
    expect(res.files[0].symbols).toEqual([{ name: "WidgetService", kind: "class", line: 12 }]);
    expect(res.files[1].path).toBe("src/index.ts");
  });

  test("scanDirectory invalidates and re-resolves reverse edges when an imported file is added or moved", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spelunk-reverse-edge-"));
    const tmpDbPath = path.join(tmpDir, ".spelunk", "data.db");

    try {
      mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "src", "main.ts"),
        "import { x } from './target';\nexport const m = x;\n",
      );
      writeFileSync(path.join(tmpDir, "src", "other.ts"), "export const y = 1;\n");

      await scanDirectory({ rootDir: tmpDir, dbPath: tmpDbPath, silent: true });

      const depsBefore = await runDeps(path.join(tmpDir, "src", "main.ts"), "out", 2, tmpDbPath);
      expect(depsBefore.files).toHaveLength(0);

      writeFileSync(path.join(tmpDir, "src", "target.ts"), "export const x = 42;\n");
      await scanDirectory({
        rootDir: tmpDir,
        dbPath: tmpDbPath,
        silent: true,
        filesToScan: ["src/target.ts"],
      });

      const depsAfterAdd = await runDeps(path.join(tmpDir, "src", "main.ts"), "out", 2, tmpDbPath);
      expect(depsAfterAdd.files.map((f) => f.path)).toEqual(["src/target.ts"]);

      unlinkSync(path.join(tmpDir, "src", "target.ts"));
      await scanDirectory({
        rootDir: tmpDir,
        dbPath: tmpDbPath,
        silent: true,
        filesToScan: ["src/target.ts"],
      });

      const depsAfterDelete = await runDeps(
        path.join(tmpDir, "src", "main.ts"),
        "out",
        2,
        tmpDbPath,
      );
      expect(depsAfterDelete.files).toHaveLength(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runOutline resolves relative paths against rootDir metadata when different from process.cwd()", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spelunk-rootdir-"));
    const tmpDbPath = path.join(tmpDir, ".spelunk", "data.db");

    try {
      mkdirSync(path.dirname(tmpDbPath), { recursive: true });
      const localDb = new SpelunkDB(tmpDbPath);
      try {
        localDb.setMetadata("rootDir", tmpDir);
        localDb.upsertFiles([
          {
            path: "mod.ts",
            parsed: true,
            hash: "h-mod",
            exports: ["foo"],
            imports: [],
          },
        ]);
      } finally {
        localDb.close();
      }

      const res = await runOutline("mod.ts", tmpDbPath);
      expect(res.files).toHaveLength(1);
      expect(res.files[0].path).toBe("mod.ts");

      await expect(runOutline("../outside.ts", tmpDbPath)).rejects.toThrow("Access denied");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
