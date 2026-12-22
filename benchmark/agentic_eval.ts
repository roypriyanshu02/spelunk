import fs from "fs";
import os from "os";
import path from "path";
import {
  colors,
  enc,
  execCmdAsync,
  verifyEnvironment,
  isSafeArgument,
  getLatestMtime,
  isCacheValid,
  projectRoot,
  benchmarkDir,
  benchmarkReposDir,
  scriptsDir,
  srcDir,
} from "./shared.ts";

// Absolute script paths
const findScript = path.join(scriptsDir, "find.mjs");
const outlineScript = path.join(scriptsDir, "outline.mjs");
const depsScript = path.join(scriptsDir, "deps.mjs");
const scanScript = path.join(scriptsDir, "scan.mjs");

// Verify runtime environment before executing harness
if (!(await verifyEnvironment())) {
  process.exit(1);
}

// Input validation check
if (!process.argv.every(isSafeArgument)) {
  console.error(
    `${colors.red}Error: Suspicious character detected in command line arguments.${colors.reset}`,
  );
  process.exit(1);
}

const forceClean = process.argv.includes("--clean") || process.argv.includes("-c");
const latestSrcMtime = getLatestMtime(srcDir);

interface Action {
  name: string;
  run: () => Promise<{ input: string; output: string; duration: number }>;
}

interface ArmResult {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  outputs?: string[];
}

interface Scenario {
  name: string;
  description: string;
  before?: () => Promise<void> | void;
  after?: () => Promise<void> | void;
  assertSpelunk?: (outputs: string[]) => void;
  baseline: Action[];
  spelunk: Action[];
}

/**
 * Prepares the local Spelunk database index by scanning the codebase.
 */
const prepareLocalSpelunk = async () => {
  const localSpelunkDir = projectRoot;
  const valid = !forceClean && (await isCacheValid(localSpelunkDir, "HEAD", latestSrcMtime));
  if (valid) {
    console.log(`${colors.green}Using cached index for local spelunk.${colors.reset}`);
    return;
  }
  console.log(
    `${colors.cyan}Preparing local spelunk repository: scanning code structure...${colors.reset}`,
  );
  const scanRes = await execCmdAsync(["node", scanScript, "."], localSpelunkDir);
  if (scanRes.status !== 0) {
    console.error(`${colors.red}Failed to prepare local spelunk: ${scanRes.stderr}${colors.reset}`);
    process.exit(1);
  }
};

const mutationRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "spelunk-eval-mutation-"));

const scenarios: Scenario[] = [
  {
    name: "Scenario 1: Find SpelunkDB definition and exports",
    description:
      "Locate SpelunkDB class definition, list its exports, and inspect its constructor.",
    before: prepareLocalSpelunk,
    baseline: [
      {
        name: "Grep for class SpelunkDB",
        run: async () => {
          const cmd = ["grep", "-rn", "class SpelunkDB", "src/"];
          const res = await execCmdAsync(cmd, projectRoot);
          return {
            input: cmd.join(" "),
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
      {
        name: "View db.ts file",
        run: async () => {
          const start = Date.now();
          const filePath = path.join(projectRoot, "src/core/db.ts");
          const content = fs.readFileSync(filePath, "utf-8");
          const lines = content.split("\n").slice(0, 200).join("\n");
          return {
            input: `view_file src/core/db.ts lines 1-200`,
            output: lines,
            duration: Date.now() - start,
          };
        },
      },
    ],
    spelunk: [
      {
        name: "Spelunk Find SpelunkDB",
        run: async () => {
          const cmd = ["node", findScript, "SpelunkDB"];
          const res = await execCmdAsync(cmd, projectRoot);
          return {
            input: `spelunk find SpelunkDB`,
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
      {
        name: "Spelunk Outline db.ts",
        run: async () => {
          const cmd = ["node", outlineScript, "src/core/db.ts"];
          const res = await execCmdAsync(cmd, projectRoot);
          return {
            input: `spelunk outline src/core/db.ts`,
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
    ],
  },
  {
    name: "Scenario 2: Find explain.ts dependencies",
    description: "Trace which modules import or depend on the explain command.",
    before: prepareLocalSpelunk,
    baseline: [
      {
        name: "Grep for explain in src/",
        run: async () => {
          const cmd = ["grep", "-rn", "explain", "src/"];
          const res = await execCmdAsync(cmd, projectRoot);
          return {
            input: cmd.join(" "),
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
      {
        name: "View explain.ts file",
        run: async () => {
          const start = Date.now();
          const filePath = path.join(projectRoot, "src/commands/explain.ts");
          const content = fs.readFileSync(filePath, "utf-8");
          return {
            input: `view_file src/commands/explain.ts`,
            output: content,
            duration: Date.now() - start,
          };
        },
      },
    ],
    spelunk: [
      {
        name: "Spelunk Deps explain.ts out",
        run: async () => {
          const cmd = ["node", depsScript, "src/commands/explain.ts", "out"];
          const res = await execCmdAsync(cmd, projectRoot);
          return {
            input: `spelunk deps src/commands/explain.ts out`,
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
    ],
  },
  {
    name: "Scenario 3: Identify Express application exports",
    description: "Find exports and factory functions provided by the lib/express.js module.",
    before: async () => {
      const expressDir = path.join(benchmarkReposDir, "express");
      const targetVersion = "d36495d7e666f30c06fbb0e039771c5267d7d1d4";

      if (!fs.existsSync(benchmarkReposDir)) {
        fs.mkdirSync(benchmarkReposDir, { recursive: true });
      }

      if (!fs.existsSync(expressDir)) {
        console.log(`${colors.cyan}Cloning express repository for evaluation...${colors.reset}`);
        const url = "https://github.com/expressjs/express.git";
        const cloneRes = await execCmdAsync(["git", "clone", url, "express"], benchmarkReposDir);
        if (cloneRes.status !== 0) {
          console.error(`${colors.red}Failed to clone express: ${cloneRes.stderr}${colors.reset}`);
          process.exit(1);
        }
      }

      const valid = !forceClean && (await isCacheValid(expressDir, targetVersion, latestSrcMtime));
      if (!valid) {
        console.log(`${colors.cyan}Checking out ${targetVersion} in express...${colors.reset}`);
        const checkoutRes = await execCmdAsync(["git", "checkout", targetVersion], expressDir);
        if (checkoutRes.status !== 0) {
          console.error(
            `${colors.red}Failed to checkout express: ${checkoutRes.stderr}${colors.reset}`,
          );
          process.exit(1);
        }
        console.log(
          `${colors.cyan}Preparing express repository: scanning code structure...${colors.reset}`,
        );
        const scanRes = await execCmdAsync(["node", scanScript, "."], expressDir);
        if (scanRes.status !== 0) {
          console.error(`${colors.red}Failed to scan express: ${scanRes.stderr}${colors.reset}`);
          process.exit(1);
        }
      } else {
        console.log(`${colors.green}Using cached index for express.${colors.reset}`);
      }
    },
    after: async () => {
      if (forceClean) {
        console.log(
          `${colors.yellow}Cleaning up express .spelunk index as requested...${colors.reset}`,
        );
        const expressSpelunk = path.join(benchmarkReposDir, "express/.spelunk");
        if (fs.existsSync(expressSpelunk)) {
          fs.rmSync(expressSpelunk, { recursive: true, force: true });
        }
      }
    },
    baseline: [
      {
        name: "View lib/express.js",
        run: async () => {
          const start = Date.now();
          const filePath = path.join(benchmarkReposDir, "express/lib/express.js");
          const content = fs.readFileSync(filePath, "utf-8");
          return {
            input: `view_file lib/express.js`,
            output: content,
            duration: Date.now() - start,
          };
        },
      },
    ],
    spelunk: [
      {
        name: "Spelunk Outline lib/express.js",
        run: async () => {
          const cmd = ["node", outlineScript, "lib/express.js"];
          const res = await execCmdAsync(cmd, path.join(benchmarkReposDir, "express"));
          return {
            input: `spelunk outline lib/express.js`,
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
    ],
  },
  {
    name: "Scenario 4: Refactor/mutation (rename + move module, uncommitted)",
    description:
      "Rename a symbol, move it to a new module without committing or re-scanning, and verify 100% recall on the new location with 0 stale hits.",
    before: async () => {
      fs.rmSync(mutationRepoDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(mutationRepoDir, "src", "scoring"), { recursive: true });
      await execCmdAsync(["git", "init"], mutationRepoDir);
      await execCmdAsync(["git", "config", "user.email", "eval@example.com"], mutationRepoDir);
      await execCmdAsync(["git", "config", "user.name", "Eval"], mutationRepoDir);
      fs.writeFileSync(
        path.join(mutationRepoDir, "src", "legacy.ts"),
        "export function computeLegacyScore(n: number) { return n * 2; }\n",
      );
      await execCmdAsync(["git", "add", "src/legacy.ts"], mutationRepoDir);
      await execCmdAsync(["git", "commit", "-m", "initial"], mutationRepoDir);
      const scanRes = await execCmdAsync(["node", scanScript, "."], mutationRepoDir);
      if (scanRes.status !== 0) {
        throw new Error(`Initial mutation scan failed: ${scanRes.stderr}`);
      }
      // Uncommitted refactor: remove legacy.ts, move & rename symbol to src/scoring/modern.ts
      fs.unlinkSync(path.join(mutationRepoDir, "src", "legacy.ts"));
      fs.writeFileSync(
        path.join(mutationRepoDir, "src", "scoring", "modern.ts"),
        "export function computeModernScore(n: number) { return n * 3; }\n",
      );
    },
    after: () => {
      fs.rmSync(mutationRepoDir, { recursive: true, force: true });
    },
    assertSpelunk: (outputs: string[]) => {
      const newRes = JSON.parse(outputs[0]);
      const oldRes = JSON.parse(outputs[1]);
      const hasNew =
        Array.isArray(newRes.files) &&
        newRes.files.some((f: any) => f.path === "src/scoring/modern.ts");
      const hasStale = Array.isArray(oldRes.files) && oldRes.files.length > 0;
      if (!hasNew) {
        throw new Error("Mutation eval failed: expected 100% recall on src/scoring/modern.ts");
      }
      if (hasStale) {
        throw new Error(
          `Mutation eval failed: expected 0 stale hits for computeLegacyScore, got ${oldRes.files.length}`,
        );
      }
    },
    baseline: [
      {
        name: "Grep for computeModernScore",
        run: async () => {
          const cmd = ["grep", "-rn", "computeModernScore", "src/"];
          const res = await execCmdAsync(cmd, mutationRepoDir);
          return { input: cmd.join(" "), output: res.stdout, duration: res.duration };
        },
      },
      {
        name: "Grep for computeLegacyScore",
        run: async () => {
          const cmd = ["grep", "-rn", "computeLegacyScore", "src/"];
          const res = await execCmdAsync(cmd, mutationRepoDir);
          return { input: cmd.join(" "), output: res.stdout, duration: res.duration };
        },
      },
    ],
    spelunk: [
      {
        name: "Spelunk Find computeModernScore (JSON)",
        run: async () => {
          const cmd = ["node", findScript, "--format", "json", "computeModernScore"];
          const res = await execCmdAsync(cmd, mutationRepoDir);
          return {
            input: "spelunk find --format json computeModernScore",
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
      {
        name: "Spelunk Find computeLegacyScore (JSON)",
        run: async () => {
          const cmd = ["node", findScript, "--format", "json", "computeLegacyScore"];
          const res = await execCmdAsync(cmd, mutationRepoDir);
          return {
            input: "spelunk find --format json computeLegacyScore",
            output: res.stdout,
            duration: res.duration,
          };
        },
      },
    ],
  },
];

/**
 * Runs a set of actions sequentially, simulating an agent turn-by-turn flow.
 * Measures cumulative context tokens and execution duration.
 */
async function runArm(actions: Action[]): Promise<ArmResult> {
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let durationMs = 0;

  let cumulativeContextTokens = 0;
  const outputs: string[] = [];
  for (const action of actions) {
    turns++;
    const res = await action.run();
    outputs.push(res.output);
    const actionInputTokens = enc.encode(res.input).length;
    inputTokens += actionInputTokens + cumulativeContextTokens;

    const actionOutputTokens = enc.encode(res.output).length;
    outputTokens += actionOutputTokens;

    cumulativeContextTokens += actionInputTokens + actionOutputTokens;
    durationMs += res.duration;
  }

  return {
    turns,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    durationMs,
    outputs,
  };
}

/**
 * Helper to compute and format comparison percentage differences.
 */
function formatDiffPercent(base: number, comp: number): string {
  if (base === 0) return "0.0%";
  const diff = ((base - comp) / base) * 100;
  const sign = diff >= 0 ? "+" : "";
  return `${sign}${diff.toFixed(1)}%`;
}

console.log(
  `\n${colors.bold}==========================================================================================${colors.reset}`,
);
console.log(
  `                           ${colors.cyan}E2E AGENTIC EVALUATION HARNESS${colors.reset}`,
);
console.log(
  `${colors.bold}==========================================================================================${colors.reset}\n`,
);

interface ScenarioResult {
  scenario: string;
  baseline: ArmResult;
  spelunk: ArmResult;
}

const evalResults: ScenarioResult[] = [];

for (const scenario of scenarios) {
  console.log(`${colors.bold}Running: ${scenario.name}${colors.reset}`);
  console.log(`Description: ${scenario.description}`);
  if (scenario.before) await scenario.before();
  console.log(
    "------------------------------------------------------------------------------------------",
  );

  const baselineRes = await runArm(scenario.baseline);
  const spelunkRes = await runArm(scenario.spelunk);

  try {
    if (scenario.assertSpelunk) {
      scenario.assertSpelunk(spelunkRes.outputs || []);
    }
  } finally {
    if (scenario.after) await scenario.after();
  }

  evalResults.push({
    scenario: scenario.name,
    baseline: {
      turns: baselineRes.turns,
      inputTokens: baselineRes.inputTokens,
      outputTokens: baselineRes.outputTokens,
      totalTokens: baselineRes.totalTokens,
      durationMs: baselineRes.durationMs,
    },
    spelunk: {
      turns: spelunkRes.turns,
      inputTokens: spelunkRes.inputTokens,
      outputTokens: spelunkRes.outputTokens,
      totalTokens: spelunkRes.totalTokens,
      durationMs: spelunkRes.durationMs,
    },
  });

  const headers = ["Metric", "Baseline (Shell/Cat)", "Spelunk (AST)", "Savings / Improvement"];
  const rows = [
    [
      "Turns",
      `${baselineRes.turns}`,
      `${spelunkRes.turns}`,
      formatDiffPercent(baselineRes.turns, spelunkRes.turns),
    ],
    [
      "Input Tokens",
      `${baselineRes.inputTokens}`,
      `${spelunkRes.inputTokens}`,
      formatDiffPercent(baselineRes.inputTokens, spelunkRes.inputTokens),
    ],
    [
      "Output Tokens",
      `${baselineRes.outputTokens}`,
      `${spelunkRes.outputTokens}`,
      formatDiffPercent(baselineRes.outputTokens, spelunkRes.outputTokens),
    ],
    [
      "Total Tokens",
      `${baselineRes.totalTokens}`,
      `${spelunkRes.totalTokens}`,
      formatDiffPercent(baselineRes.totalTokens, spelunkRes.totalTokens),
    ],
    [
      "Duration",
      `${baselineRes.durationMs.toFixed(1)}ms`,
      `${spelunkRes.durationMs.toFixed(1)}ms`,
      `${(baselineRes.durationMs - spelunkRes.durationMs).toFixed(1)}ms (${formatDiffPercent(baselineRes.durationMs, spelunkRes.durationMs)})`,
    ],
  ];

  // Print ASCII Table format
  const colWidths = [18, 25, 20, 28];
  const printRow = (rowCells: string[]) => {
    console.log(rowCells.map((val, cellIndex) => val.padEnd(colWidths[cellIndex])).join(" | "));
  };

  printRow(headers);
  console.log(colWidths.map((w) => "-".repeat(w)).join("-|-"));
  rows.forEach((row) => printRow(row));
  console.log(
    "------------------------------------------------------------------------------------------\n",
  );
}

// Compute aggregate metrics for E2E impact
const avgBaselineTurns =
  evalResults.reduce((accumulator, result) => accumulator + result.baseline.turns, 0) /
  evalResults.length;
const avgSpelunkTurns =
  evalResults.reduce((accumulator, result) => accumulator + result.spelunk.turns, 0) /
  evalResults.length;
const avgBaselineTokens =
  evalResults.reduce((accumulator, result) => accumulator + result.baseline.totalTokens, 0) /
  evalResults.length;
const avgSpelunkTokens =
  evalResults.reduce((accumulator, result) => accumulator + result.spelunk.totalTokens, 0) /
  evalResults.length;
const totalTokensSaved = evalResults.reduce(
  (accumulator, result) => accumulator + (result.baseline.totalTokens - result.spelunk.totalTokens),
  0,
);

console.log(
  `${colors.bold}================================= SUMMARY OF IMPACT ======================================${colors.reset}`,
);
console.log(
  `Average Turn Reduction:      ${colors.green}${formatDiffPercent(avgBaselineTurns, avgSpelunkTurns)}${colors.reset} (${avgBaselineTurns.toFixed(1)} -> ${avgSpelunkTurns.toFixed(1)} turns)`,
);
console.log(
  `Average Token Reduction:     ${colors.green}${formatDiffPercent(avgBaselineTokens, avgSpelunkTokens)}${colors.reset} (${avgBaselineTokens.toFixed(0)} -> ${avgSpelunkTokens.toFixed(0)} tokens)`,
);
console.log(
  `Total BPE Context Saved:     ${colors.green}${totalTokensSaved} tokens saved across all runs${colors.reset}`,
);
console.log(
  `${colors.bold}==========================================================================================${colors.reset}\n`,
);

// Real-question Recall@5 benchmark (grep vs spelunk) on 16 curated spelunk navigation questions
await prepareLocalSpelunk();

const recallQuestions: Array<{ question: string; query: string; expectedFile: string }> = [
  { question: "Where is SpelunkDB defined?", query: "SpelunkDB", expectedFile: "src/core/db.ts" },
  { question: "Where is scanDirectory implemented?", query: "scanDirectory", expectedFile: "src/core/scanner.ts" },
  { question: "Where is runFind implemented?", query: "runFind", expectedFile: "src/core/query.ts" },
  { question: "Where is runOutline implemented?", query: "runOutline", expectedFile: "src/core/query.ts" },
  { question: "Where is runDeps implemented?", query: "runDeps", expectedFile: "src/core/query.ts" },
  { question: "Where is runDiff implemented?", query: "runDiff", expectedFile: "src/core/query.ts" },
  { question: "Where is runExplain implemented?", query: "runExplain", expectedFile: "src/core/query.ts" },
  { question: "Where is extractASTData defined?", query: "extractASTData", expectedFile: "src/core/parser/ast.ts" },
  { question: "Where is parseFile implemented?", query: "parseFile", expectedFile: "src/core/parser/index.ts" },
  { question: "Where is isUpToDate implemented?", query: "isUpToDate", expectedFile: "src/core/scanner.ts" },
  { question: "Where is runCliCommandWithContext defined?", query: "runCliCommandWithContext", expectedFile: "src/core/commands.ts" },
  { question: "Where is isPathContained implemented?", query: "isPathContained", expectedFile: "src/core/commands.ts" },
  { question: "Where is resetParser defined?", query: "resetParser", expectedFile: "src/core/parser/index.ts" },
  { question: "Where is watchDirectory implemented?", query: "watchDirectory", expectedFile: "src/core/scanner.ts" },
  { question: "Where is clearWasmCache defined?", query: "clearWasmCache", expectedFile: "src/core/parser/wasm.ts" },
  { question: "Where is resolveFileExtension implemented?", query: "resolveFileExtension", expectedFile: "src/core/parser/index.ts" },
];

let grepRecallHits = 0;
let spelunkRecallHits = 0;
let grepPrecisionSum = 0;
let spelunkPrecisionSum = 0;
let grepTokensTotal = 0;
let spelunkTokensTotal = 0;
let grepDurationTotal = 0;
let spelunkDurationTotal = 0;

for (const q of recallQuestions) {
  const grepRes = await execCmdAsync(["grep", "-rn", q.query, "src/"], projectRoot);
  const grepFiles = Array.from(
    new Set(
      grepRes.stdout
        .split(/\r?\n/)
        .map((line) => line.split(":")[0]?.trim())
        .filter(Boolean),
    ),
  );
  const grepTop5 = grepFiles.slice(0, 5);
  const grepHit = grepTop5.includes(q.expectedFile) ? 1 : 0;
  grepRecallHits += grepHit;
  grepPrecisionSum += grepFiles.length > 0 && grepFiles.includes(q.expectedFile) ? 1 / grepFiles.length : 0;
  grepTokensTotal += enc.encode(grepRes.stdout).length;
  grepDurationTotal += grepRes.duration;

  const spelunkRes = await execCmdAsync(
    ["node", findScript, "--format", "json", "--limit", "5", q.query],
    projectRoot,
  );
  let spelunkFiles: string[] = [];
  try {
    const parsed = JSON.parse(spelunkRes.stdout);
    spelunkFiles = (parsed.files || []).map((f: any) => f.path);
  } catch {}
  const spelunkTop5 = spelunkFiles.slice(0, 5);
  const spelunkHit = spelunkTop5.includes(q.expectedFile) ? 1 : 0;
  spelunkRecallHits += spelunkHit;
  spelunkPrecisionSum +=
    spelunkFiles.length > 0 && spelunkFiles.includes(q.expectedFile)
      ? 1 / spelunkFiles.length
      : 0;
  spelunkTokensTotal += enc.encode(spelunkRes.stdout).length;
  spelunkDurationTotal += spelunkRes.duration;
}

const qCount = recallQuestions.length;
const recallSummary = {
  questionCount: qCount,
  grep: {
    recallAt5: parseFloat(((grepRecallHits / qCount) * 100).toFixed(1)),
    precision: parseFloat(((grepPrecisionSum / qCount) * 100).toFixed(1)),
    totalTokens: grepTokensTotal,
    avgLatencyMs: parseFloat((grepDurationTotal / qCount).toFixed(1)),
  },
  spelunk: {
    recallAt5: parseFloat(((spelunkRecallHits / qCount) * 100).toFixed(1)),
    precision: parseFloat(((spelunkPrecisionSum / qCount) * 100).toFixed(1)),
    totalTokens: spelunkTokensTotal,
    avgLatencyMs: parseFloat((spelunkDurationTotal / qCount).toFixed(1)),
  },
};

console.log(
  `${colors.bold}==================== REAL-QUESTION RECALL@5 (N=${qCount}) ===============================${colors.reset}`,
);
console.log(
  `Grep:    Recall@5=${recallSummary.grep.recallAt5}% | Precision=${recallSummary.grep.precision}% | Tokens=${recallSummary.grep.totalTokens} | Avg Latency=${recallSummary.grep.avgLatencyMs}ms`,
);
console.log(
  `Spelunk: Recall@5=${recallSummary.spelunk.recallAt5}% | Precision=${recallSummary.spelunk.precision}% | Tokens=${recallSummary.spelunk.totalTokens} | Avg Latency=${recallSummary.spelunk.avgLatencyMs}ms`,
);
console.log(
  `${colors.bold}==========================================================================================${colors.reset}\n`,
);

// Write results summary to JSON
const resultsPath = path.join(benchmarkDir, "agentic_eval_results.json");
fs.writeFileSync(
  resultsPath,
  JSON.stringify(
    {
      timestamp: new Date().toISOString(),
      scenarios: evalResults,
      recallAt5Benchmark: recallSummary,
      summary: {
        turnReductionPercent: parseFloat(
          (((avgBaselineTurns - avgSpelunkTurns) / avgBaselineTurns) * 100).toFixed(2),
        ),
        tokenReductionPercent: parseFloat(
          (((avgBaselineTokens - avgSpelunkTokens) / avgBaselineTokens) * 100).toFixed(2),
        ),
        totalTokensSaved,
      },
    },
    null,
    2,
  ),
);
console.log(`Results saved to ${resultsPath}\n`);
