import { expect, test, describe, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { scanDirectory, SpelunkDB, isUpToDate, runExplain } from "@core";
import { parseGitStatusZ, collectGitChangedFiles } from "../../src/core/scanner";
import * as parserModule from "../../src/core/parser";

const FIXTURE_DIR = path.resolve("./tests/fixture-scanner-unit");
const DB_PATH = path.join(FIXTURE_DIR, ".spelunk", "data.db");

describe("Scanner, Status and Crawler Guards", () => {
  beforeAll(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
    fs.mkdirSync(FIXTURE_DIR, { recursive: true });

    // Write tsconfig.json with path mapping
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@utils/*": ["src/utils/*"],
          },
        },
      }),
    );

    // Write folders & files
    fs.mkdirSync(path.join(FIXTURE_DIR, "src", "utils"), { recursive: true });
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "main.ts"),
      `import { help } from "@utils/helper";\nexport function main() {}`,
    );
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "utils", "helper.ts"),
      `export function help() {}`,
    );

    // Write a file to ignore via .gitignore
    fs.writeFileSync(path.join(FIXTURE_DIR, ".gitignore"), "ignored.ts");
    fs.writeFileSync(path.join(FIXTURE_DIR, "ignored.ts"), "export const x = 1;");
  });

  afterAll(() => {
    vi.restoreAllMocks();
    fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
  });

  test("should map tsconfig paths and obey .gitignore rules", async () => {
    await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: DB_PATH,
      silent: true,
    });

    const db = new SpelunkDB(DB_PATH);
    try {
      // Ignored file shouldn't be indexed
      expect(db.getFile("ignored.ts")).toBeNull();

      // Main file should be indexed
      const mainFile = db.getFile("src/main.ts");
      expect(mainFile).not.toBeNull();
      expect(mainFile!.imports).toContain("@utils/helper");

      // Dependency graph should map path alias correctly to relative path
      const { items: outDeps } = db.getDependencies("src/main.ts", "out", 1, 50, 0);
      expect(outDeps).toHaveLength(1);
      expect(outDeps[0].path).toBe("src/utils/helper.ts");
    } finally {
      db.close();
    }
  });

  test("should respect concurrency option", async () => {
    const customDbPath = path.join(FIXTURE_DIR, ".spelunk", "concurrency.db");
    const result = await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: customDbPath,
      silent: true,
      concurrency: 2,
    });
    expect(result.fileCount).toBeGreaterThan(0);
    expect(result.metrics).toBeDefined();
    expect(result.metrics!.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.metrics!.filesPerSecond).toBeGreaterThanOrEqual(0);
    expect(result.metrics!.cacheHitRatio).toBeGreaterThanOrEqual(0);
    expect(result.metrics!.memoryUsageMb).toBeGreaterThan(0);
    const db = new SpelunkDB(customDbPath);
    try {
      expect(db.getFile("src/main.ts")).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("should detect when database is up to date and when it is stale", async () => {
    const localFile = path.join(FIXTURE_DIR, "file-status.ts");
    fs.writeFileSync(localFile, "export const a = 1;");
    const localDbPath = path.join(FIXTURE_DIR, ".spelunk", "status.db");

    const initialCheck = await isUpToDate({ rootDir: FIXTURE_DIR, dbPath: localDbPath });
    expect(initialCheck.upToDate).toBe(false);

    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });
    const postScanCheck = await isUpToDate({ rootDir: FIXTURE_DIR, dbPath: localDbPath });
    expect(postScanCheck.upToDate).toBe(true);

    fs.writeFileSync(localFile, "export const a = 2;");
    const postModifyCheck = await isUpToDate({ rootDir: FIXTURE_DIR, dbPath: localDbPath });
    expect(postModifyCheck.upToDate).toBe(false);

    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });
    const postRescanCheck = await isUpToDate({ rootDir: FIXTURE_DIR, dbPath: localDbPath });
    expect(postRescanCheck.upToDate).toBe(true);

    const newLocalFile = path.join(FIXTURE_DIR, "new-file-status.ts");
    fs.writeFileSync(newLocalFile, "export const b = 2;");
    const postAddCheck = await isUpToDate({ rootDir: FIXTURE_DIR, dbPath: localDbPath });
    expect(postAddCheck.upToDate).toBe(false);

    fs.unlinkSync(localFile);
    fs.unlinkSync(newLocalFile);
  });

  test("should handle oversized and binary files properly", async () => {
    const largeFile = path.join(FIXTURE_DIR, "large.ts");
    const imageFile = path.join(FIXTURE_DIR, "image.png");
    fs.writeFileSync(largeFile, "const a = 1;\n".repeat(150000));
    const binData = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    fs.writeFileSync(imageFile, binData);

    const localDbPath = path.join(FIXTURE_DIR, ".spelunk", "adversarial.db");
    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });

    const db = new SpelunkDB(localDbPath);
    try {
      const largeRecord = db.getFile("large.ts");
      expect(largeRecord).not.toBeNull();
      expect(largeRecord!.parsed).toBe(false);
      expect(largeRecord!.reason).toBe("exceeds size limit");

      const binRecord = db.getFile("image.png");
      expect(binRecord).not.toBeNull();
      expect(binRecord!.parsed).toBe(false);
      expect(binRecord!.reason).toBe("binary file");
    } finally {
      db.close();
      fs.unlinkSync(largeFile);
      fs.unlinkSync(imageFile);
    }
  });

  test("should avoid symlink loops, escaped paths, and recursion depth limit", async () => {
    const loopDir = path.join(FIXTURE_DIR, "loop");
    fs.mkdirSync(loopDir, { recursive: true });
    try {
      fs.symlinkSync(loopDir, path.join(loopDir, "backlink"), "dir");
    } catch {}

    const deepDir = path.join(FIXTURE_DIR, "deep");
    fs.mkdirSync(deepDir, { recursive: true });
    let current = deepDir;
    for (let i = 0; i < 105; i++) {
      current = path.join(current, `level_${i}`);
      fs.mkdirSync(current, { recursive: true });
    }
    fs.writeFileSync(path.join(current, "leaf.js"), "const x = 1;");

    const externalDir = path.resolve(FIXTURE_DIR, "..", "external-dir-crawler");
    if (!fs.existsSync(externalDir)) {
      fs.mkdirSync(externalDir, { recursive: true });
    }
    fs.writeFileSync(path.join(externalDir, "escaped.js"), "export const escaped = 1;");
    const linkPath = path.join(FIXTURE_DIR, "escaped_link");
    try {
      fs.symlinkSync(externalDir, linkPath, "dir");
    } catch {}

    const localDbPath = path.join(FIXTURE_DIR, ".spelunk", "loop.db");
    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });

    const db = new SpelunkDB(localDbPath);
    try {
      const relLeafPath = path
        .relative(FIXTURE_DIR, path.join(current, "leaf.js"))
        .replace(/\\/g, "/");
      expect(db.getFile(relLeafPath)).toBeNull();

      expect(db.getFile("escaped_link/escaped.js")).toBeNull();
    } finally {
      db.close();
      try {
        fs.unlinkSync(linkPath);
      } catch {}
      try {
        fs.rmSync(externalDir, { recursive: true, force: true });
      } catch {}
      try {
        fs.rmSync(loopDir, { recursive: true, force: true });
      } catch {}
      try {
        fs.rmSync(deepDir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("should preserve summaries on subsequent scans and flag stale summaries", async () => {
    const photoFile = path.join(FIXTURE_DIR, "photo.jpg");
    const configFile = path.join(FIXTURE_DIR, "bigconfig.json");
    const appFile = path.join(FIXTURE_DIR, "app.js");

    fs.writeFileSync(photoFile, Buffer.from([255, 216, 255, 0]));
    fs.writeFileSync(configFile, "{\n".repeat(100000) + "}");
    fs.writeFileSync(appFile, "console.log('hello');");

    const localDbPath = path.join(FIXTURE_DIR, ".spelunk", "summary.db");
    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });

    await runExplain(photoFile, true, localDbPath, "Photo description");
    await runExplain(configFile, true, localDbPath, "Big config description");
    await runExplain(appFile, true, localDbPath, "Normal app description");

    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });

    const db = new SpelunkDB(localDbPath);
    try {
      expect(db.getFile("photo.jpg")!.summary).toBe("Photo description");
      expect(db.getFile("bigconfig.json")!.summary).toBe("Big config description");
      expect(db.getFile("app.js")!.summary).toBe("Normal app description");
    } finally {
      db.close();
    }

    fs.writeFileSync(appFile, "console.log('hello, updated!');");
    await scanDirectory({ rootDir: FIXTURE_DIR, dbPath: localDbPath, silent: true });

    const staleRes = await runExplain(appFile, false, localDbPath);
    expect(staleRes.summary).toBe("Normal app description");
    expect(staleRes.stale).toBe(true);

    fs.unlinkSync(photoFile);
    fs.unlinkSync(configFile);
    fs.unlinkSync(appFile);
  });

  test("should obey .spelunkignore and customIgnore options", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, ".spelunkignore"), "custom_ignored.ts");
    fs.writeFileSync(path.join(FIXTURE_DIR, "custom_ignored.ts"), "export const y = 2;");
    fs.writeFileSync(path.join(FIXTURE_DIR, "extra_ignored.ts"), "export const z = 3;");

    const customDbPath = path.join(FIXTURE_DIR, ".spelunk", "custom_ignore.db");
    await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: customDbPath,
      silent: true,
      customIgnore: ["extra_ignored.ts"],
    });

    const db = new SpelunkDB(customDbPath);
    try {
      expect(db.getFile("custom_ignored.ts")).toBeNull();
      expect(db.getFile("extra_ignored.ts")).toBeNull();
    } finally {
      db.close();
      fs.unlinkSync(path.join(FIXTURE_DIR, ".spelunkignore"));
      fs.unlinkSync(path.join(FIXTURE_DIR, "custom_ignored.ts"));
      fs.unlinkSync(path.join(FIXTURE_DIR, "extra_ignored.ts"));
    }
  });

  test("should bypass .gitignore when .gitignore is listed in .spelunkignore", async () => {
    fs.writeFileSync(
      path.join(FIXTURE_DIR, ".spelunkignore"),
      ".gitignore\ncustom_only_ignored.ts",
    );
    fs.writeFileSync(path.join(FIXTURE_DIR, "custom_only_ignored.ts"), "export const c = 1;");

    const bypassDbPath = path.join(FIXTURE_DIR, ".spelunk", "bypass_gitignore.db");
    await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: bypassDbPath,
      silent: true,
    });

    const db = new SpelunkDB(bypassDbPath);
    try {
      expect(db.getFile("ignored.ts")).not.toBeNull();
      expect(db.getFile("custom_only_ignored.ts")).toBeNull();
    } finally {
      db.close();
      fs.unlinkSync(path.join(FIXTURE_DIR, ".spelunkignore"));
      fs.unlinkSync(path.join(FIXTURE_DIR, "custom_only_ignored.ts"));
    }
  });

  test("should cache resolved import path targets during scan runs", async () => {
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "moduleA.ts"),
      `import { help } from "@utils/helper";\nexport const a = 1;`,
    );
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "moduleB.ts"),
      `import { help } from "@utils/helper";\nexport const b = 2;`,
    );

    const cacheDbPath = path.join(FIXTURE_DIR, ".spelunk", "import_cache.db");
    const result = await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: cacheDbPath,
      silent: true,
    });
    expect(result.fileCount).toBeGreaterThan(0);

    const db = new SpelunkDB(cacheDbPath);
    try {
      const { items: outA } = db.getDependencies("src/moduleA.ts", "out", 1, 50, 0);
      const { items: outB } = db.getDependencies("src/moduleB.ts", "out", 1, 50, 0);
      expect(outA[0]?.path).toBe("src/utils/helper.ts");
      expect(outB[0]?.path).toBe("src/utils/helper.ts");
    } finally {
      db.close();
      fs.unlinkSync(path.join(FIXTURE_DIR, "src", "moduleA.ts"));
      fs.unlinkSync(path.join(FIXTURE_DIR, "src", "moduleB.ts"));
    }
  });

  test("should preserve imports to unmodified files in incremental scan mode", async () => {
    const incDbPath = path.join(FIXTURE_DIR, ".spelunk", "inc_scan.db");

    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "importer.ts"),
      `import { help } from "@utils/helper";\nexport const run = 1;`,
    );
    await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: incDbPath,
      silent: true,
    });

    const db1 = new SpelunkDB(incDbPath);
    const { items: initialDeps } = db1.getDependencies("src/importer.ts", "out", 1, 50, 0);
    expect(initialDeps[0]?.path).toBe("src/utils/helper.ts");
    db1.close();

    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "importer.ts"),
      `import { help } from "@utils/helper";\nexport const run = 2;`,
    );
    await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: incDbPath,
      silent: true,
      filesToScan: ["src/importer.ts"],
    });

    const db2 = new SpelunkDB(incDbPath);
    try {
      const { items: postDeps } = db2.getDependencies("src/importer.ts", "out", 1, 50, 0);
      expect(postDeps[0]?.path).toBe("src/utils/helper.ts");
    } finally {
      db2.close();
      fs.unlinkSync(path.join(FIXTURE_DIR, "src", "importer.ts"));
    }
  });

  test("should reject traversal paths and symlinks in filesToScan", async () => {
    const secDbPath = path.join(FIXTURE_DIR, ".spelunk", "sec_scan.db");
    const outsideFile = path.resolve(FIXTURE_DIR, "..", "outside-secret.ts");
    const symlinkPath = path.join(FIXTURE_DIR, "escape-link.ts");
    fs.writeFileSync(outsideFile, "export const secret = 'leaked';");
    try {
      fs.symlinkSync(outsideFile, symlinkPath);
    } catch {}

    try {
      await scanDirectory({
        rootDir: FIXTURE_DIR,
        dbPath: secDbPath,
        silent: true,
        filesToScan: ["../outside-secret.ts", "escape-link.ts", "src/main.ts"],
      });

      const db = new SpelunkDB(secDbPath);
      try {
        expect(db.getFile("../outside-secret.ts")).toBeNull();
        expect(db.getFile("escape-link.ts")).toBeNull();
        expect(db.getFile("src/main.ts")).not.toBeNull();
      } finally {
        db.close();
      }
    } finally {
      try {
        fs.unlinkSync(symlinkPath);
      } catch {}
      try {
        fs.unlinkSync(outsideFile);
      } catch {}
    }
  });

  test("should preserve previous exports and imports when parseFile throws on an already-indexed file", async () => {
    const guardDbPath = path.join(FIXTURE_DIR, ".spelunk", "guard_scan.db");
    const guardFile = path.join(FIXTURE_DIR, "src", "guarded.ts");

    fs.writeFileSync(
      guardFile,
      `import { help } from "@utils/helper";\nexport const guardedExport = 42;\n`,
    );

    try {
      await scanDirectory({
        rootDir: FIXTURE_DIR,
        dbPath: guardDbPath,
        silent: true,
        filesToScan: ["src/guarded.ts"],
      });

      const dbBefore = new SpelunkDB(guardDbPath);
      const beforeRecord = dbBefore.getFile("src/guarded.ts");
      dbBefore.close();
      expect(beforeRecord?.parsed).toBe(true);
      expect(beforeRecord?.exports).toContain("guardedExport");
      expect(beforeRecord?.imports).toContain("@utils/helper");

      // Edit file to change its hash/content and force parseFile to throw
      fs.writeFileSync(guardFile, `export const broken = (`);
      const parseSpy = vi
        .spyOn(parserModule, "parseFile")
        .mockRejectedValueOnce(new Error("Simulated syntax error"));

      try {
        await scanDirectory({
          rootDir: FIXTURE_DIR,
          dbPath: guardDbPath,
          silent: true,
          filesToScan: ["src/guarded.ts"],
        });
      } finally {
        parseSpy.mockRestore();
      }

      const dbAfter = new SpelunkDB(guardDbPath);
      try {
        const afterRecord = dbAfter.getFile("src/guarded.ts");
        expect(afterRecord).not.toBeNull();
        expect(afterRecord?.parsed).toBe(false);
        expect(afterRecord?.reason).toBe("parse error (preserved previous symbols)");
        expect(afterRecord?.exports).toContain("guardedExport");
        expect(afterRecord?.imports).toContain("@utils/helper");
      } finally {
        dbAfter.close();
      }
    } finally {
      try {
        fs.unlinkSync(guardFile);
      } catch {}
    }
  });

  test("should use git-accelerated scan on small diffs and full walk when full=true", async () => {
    const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-git-accel-"));
    const gitDbPath = path.join(gitDir, ".spelunk", "data.db");

    try {
      execFileSync("git", ["init"], { cwd: gitDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitDir });

      fs.writeFileSync(path.join(gitDir, "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(gitDir, "b.ts"), "export const b = 2;\n");
      fs.writeFileSync(path.join(gitDir, "c.ts"), "export const c = 3;\n");
      execFileSync("git", ["add", "a.ts", "b.ts", "c.ts"], { cwd: gitDir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: gitDir });

      // Initial scan: full walk (3 files)
      const initialRes = await scanDirectory({
        rootDir: gitDir,
        dbPath: gitDbPath,
        silent: true,
      });
      expect(initialRes.fileCount).toBe(3);
      expect(initialRes.parsedCount).toBe(3);

      // Modify only a.ts and commit
      fs.writeFileSync(path.join(gitDir, "a.ts"), "export const a = 10;\n");
      execFileSync("git", ["add", "a.ts"], { cwd: gitDir });
      execFileSync("git", ["commit", "-m", "update a"], { cwd: gitDir });

      // Accelerated scan: should only process a.ts (fileCount === 1, no full walk)
      const accelRes = await scanDirectory({
        rootDir: gitDir,
        dbPath: gitDbPath,
        silent: true,
      });
      expect(accelRes.fileCount).toBe(1);
      expect(accelRes.parsedCount).toBe(1);

      // Clean repo with full=true: should perform full walk (fileCount === 3)
      const fullRes = await scanDirectory({
        rootDir: gitDir,
        dbPath: gitDbPath,
        silent: true,
        full: true,
      });
      expect(fullRes.fileCount).toBe(3);
      expect(fullRes.unchangedCount).toBe(3);
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("parseGitStatusZ should parse NUL-delimited porcelain entries including renames, copies, spaces, and arrows", () => {
    const output = [
      "M  src/modified.ts",
      "R  src/new -> name.ts",
      "src/old name.ts",
      "C  src/café copy.ts",
      "src/café.ts",
      "A  added.ts",
      "?? untracked file.ts",
      "bad",
      "",
    ].join("\0");

    expect(parseGitStatusZ(output)).toEqual([
      { status: "M ", path: "src/modified.ts" },
      { status: "R ", path: "src/new -> name.ts", origPath: "src/old name.ts" },
      { status: "C ", path: "src/café copy.ts", origPath: "src/café.ts" },
      { status: "A ", path: "added.ts" },
      { status: "??", path: "untracked file.ts" },
    ]);
  });

  test("collectGitChangedFiles should report diffFailed for unreachable commits and fall back to full walk in scanDirectory", async () => {
    const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-git-diff-fail-"));
    const gitDbPath = path.join(gitDir, ".spelunk", "data.db");

    try {
      execFileSync("git", ["init"], { cwd: gitDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitDir });

      fs.writeFileSync(path.join(gitDir, "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(gitDir, "b.ts"), "export const b = 2;\n");
      execFileSync("git", ["add", "a.ts", "b.ts"], { cwd: gitDir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: gitDir });

      await scanDirectory({ rootDir: gitDir, dbPath: gitDbPath, silent: true });

      const deadSha = "0".repeat(40);
      const realGitDir = fs.realpathSync(gitDir);
      const collected = await collectGitChangedFiles(realGitDir, realGitDir, deadSha);
      expect(collected.diffFailed).toBe(true);

      // Set lastGitCommit to unreachable SHA and verify scanDirectory falls back to full walk
      const db = new SpelunkDB(gitDbPath);
      db.setMetadata("lastGitCommit", deadSha);
      db.close();

      const res = await scanDirectory({ rootDir: gitDir, dbPath: gitDbPath, silent: true });
      expect(res.fileCount).toBe(2);
      expect(res.unchangedCount).toBe(2);
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("scanDirectory should set scanStatus to 'failed' when scan throws", async () => {
    const failDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-scan-fail-"));
    const failDbPath = path.join(failDir, ".spelunk", "data.db");

    try {
      fs.writeFileSync(path.join(failDir, "a.ts"), "export const a = 1;\n");

      const statsSpy = vi
        .spyOn(SpelunkDB.prototype, "getFileStatsMap")
        .mockImplementationOnce(() => {
          throw new Error("Simulated DB failure");
        });

      try {
        await expect(
          scanDirectory({
            rootDir: failDir,
            dbPath: failDbPath,
            silent: true,
          }),
        ).rejects.toThrow("Simulated DB failure");
      } finally {
        statsSpy.mockRestore();
      }

      const db = new SpelunkDB(failDbPath);
      try {
        expect(db.getMetadata("scanStatus")).toBe("failed");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(failDir, { recursive: true, force: true });
    }
  });

  test("scanDirectory should update mtime in DB for content-identical files without re-parsing", async () => {
    const touchDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-mtime-only-"));
    const touchDbPath = path.join(touchDir, ".spelunk", "data.db");
    const filePath = path.join(touchDir, "file.ts");

    try {
      fs.writeFileSync(filePath, `import "node:fs";\nexport const kept = 123;\n`);
      await scanDirectory({ rootDir: touchDir, dbPath: touchDbPath, silent: true });
      await runExplain(filePath, true, touchDbPath, "Preserved summary");

      const beforeStat = fs.statSync(filePath);
      const newTime = new Date(beforeStat.mtime.getTime() + 10_000);
      fs.utimesSync(filePath, newTime, newTime);

      const staleCheck = await isUpToDate({ rootDir: touchDir, dbPath: touchDbPath });
      expect(staleCheck.upToDate).toBe(false);

      const res = await scanDirectory({ rootDir: touchDir, dbPath: touchDbPath, silent: true });
      expect(res.parsedCount).toBe(0);
      expect(res.unchangedCount).toBe(1);

      const afterCheck = await isUpToDate({ rootDir: touchDir, dbPath: touchDbPath });
      expect(afterCheck.upToDate).toBe(true);

      const db = new SpelunkDB(touchDbPath);
      try {
        const rec = db.getFile("file.ts");
        expect(rec).not.toBeNull();
        expect(rec!.parsed).toBe(true);
        expect(rec!.exports).toContain("kept");
        expect(rec!.imports).toContain("node:fs");
        expect(rec!.summary).toBe("Preserved summary");
        expect(rec!.mtime).toBe(fs.statSync(filePath).mtime.getTime());
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(touchDir, { recursive: true, force: true });
    }
  });

  test("isUpToDate should detect staged additions, renames (both paths), and non-ASCII/space filenames in git", async () => {
    const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-git-status-gaps-"));
    const gitDbPath = path.join(gitDir, ".spelunk", "data.db");

    try {
      execFileSync("git", ["init"], { cwd: gitDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitDir });

      fs.writeFileSync(path.join(gitDir, "old name.ts"), "export const v = 1;\n");
      execFileSync("git", ["add", "old name.ts"], { cwd: gitDir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: gitDir });

      await scanDirectory({ rootDir: gitDir, dbPath: gitDbPath, silent: true });
      expect((await isUpToDate({ rootDir: gitDir, dbPath: gitDbPath })).upToDate).toBe(true);

      // Staged new file (A)
      fs.writeFileSync(path.join(gitDir, "staged add.ts"), "export const added = 1;\n");
      execFileSync("git", ["add", "staged add.ts"], { cwd: gitDir });
      const addedCheck = await isUpToDate({ rootDir: gitDir, dbPath: gitDbPath });
      expect(addedCheck.upToDate).toBe(false);
      execFileSync("git", ["reset", "HEAD", "staged add.ts"], { cwd: gitDir });
      fs.unlinkSync(path.join(gitDir, "staged add.ts"));

      // Rename with spaces and non-ASCII (R)
      const renamedName = "café new.ts";
      execFileSync("git", ["mv", "old name.ts", renamedName], { cwd: gitDir });
      expect((await isUpToDate({ rootDir: gitDir, dbPath: gitDbPath })).upToDate).toBe(false);
      expect(
        (await isUpToDate({ rootDir: gitDir, dbPath: gitDbPath, filesToCheck: ["old name.ts"] }))
          .upToDate,
      ).toBe(false);
      expect(
        (await isUpToDate({ rootDir: gitDir, dbPath: gitDbPath, filesToCheck: [renamedName] }))
          .upToDate,
      ).toBe(false);

      // Commit the rename and verify filesToCheck against git diff -z with non-ASCII filename
      execFileSync("git", ["commit", "-m", "rename"], { cwd: gitDir });
      expect(
        (await isUpToDate({ rootDir: gitDir, dbPath: gitDbPath, filesToCheck: [renamedName] }))
          .upToDate,
      ).toBe(false);
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("isUpToDate should resolve git diff paths relative to monorepo subdirectory rootDir", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-monorepo-diff-"));
    const pkgDir = path.join(repoDir, "packages", "app");
    const pkgDbPath = path.join(pkgDir, ".spelunk", "data.db");

    try {
      fs.mkdirSync(pkgDir, { recursive: true });
      execFileSync("git", ["init"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });

      fs.writeFileSync(path.join(repoDir, "root.ts"), "export const r = 1;\n");
      fs.writeFileSync(path.join(pkgDir, "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(pkgDir, "unchanged.ts"), "export const u = 1;\n");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

      await scanDirectory({ rootDir: pkgDir, dbPath: pkgDbPath, silent: true });

      fs.writeFileSync(path.join(pkgDir, "a.ts"), "export const a = 2;\n");
      execFileSync("git", ["add", "packages/app/a.ts"], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "modify packages/app/a.ts"], { cwd: repoDir });

      const changedCheck = await isUpToDate({
        rootDir: pkgDir,
        dbPath: pkgDbPath,
        filesToCheck: ["a.ts"],
      });
      expect(changedCheck.upToDate).toBe(false);
      expect(changedCheck.reason).toContain("a.ts");

      const unchangedCheck = await isUpToDate({
        rootDir: pkgDir,
        dbPath: pkgDbPath,
        filesToCheck: ["unchanged.ts"],
      });
      expect(unchangedCheck.upToDate).toBe(true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("scanDirectory should ignore directories passed in filesToScan", async () => {
    const dirScanPath = path.join(FIXTURE_DIR, ".spelunk", "dir_in_files.db");
    const res = await scanDirectory({
      rootDir: FIXTURE_DIR,
      dbPath: dirScanPath,
      silent: true,
      filesToScan: ["src", "src/utils"],
    });

    expect(res.fileCount).toBe(0);
    const db = new SpelunkDB(dirScanPath);
    try {
      expect(db.getFile("src")).toBeNull();
      expect(db.getFile("src/utils")).toBeNull();
    } finally {
      db.close();
    }
  });
});
