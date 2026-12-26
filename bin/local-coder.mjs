#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { OllamaMcpClient } from '../src/mcp-client.mjs';
import { scaffoldPlanDirectory } from '../src/plan-loader.mjs';
import { formatTerminalReport, writeReportIfRequested } from '../src/reporter.mjs';
import { startUiServer } from '../src/ui-server.mjs';
import {
  runFixWorkflow,
  runPlanDirectoryWorkflow,
  runQueueWorkflow,
  runSpecWorkflow,
  runTestWorkflow,
} from '../src/workflows.mjs';

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(BIN_DIR, '..', 'package.json');

function readVersion() {
  try {
    return JSON.parse(fsSync.readFileSync(PKG_PATH, 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function printHelp() {
  console.log(`ollama-local-coder v${readVersion()}

Zero-dependency local coding CLI orchestrator over ollama-local-mcp (14B -> 7B).

Usage:
  local-coder ui [--repo <path>] [--port 4317] [--no-open]
  local-coder run "<task>" --repo <path> [options]
  local-coder plan-dir "<plan-folder>" --repo <path> [options]
  local-coder init-plan "<Plan Name>" [--dir "planes ollama local"] [--phases <n>]
  local-coder test <source-file> --repo <path> [options]
  local-coder fix --log <crash.log> --repo <path> [options]
  local-coder queue <tasks.json> [options]

Options:
  --repo <path>         Target git repository (default: current directory)
  --spec <file.md>      Optional Markdown specification file for "run"
  --file <rel-path>     Explicit candidate file (repeatable)
  --output <path>       Custom output test file path for "test"
  --log <file.log>      Crash or build log file for "fix"
  --verify "<cmd>"      Verification command (e.g. "node --test" or "./gradlew test")
  --from-phase <n|id>   Start "plan-dir" from phase number or id/filename
  --phase <id>          Run only specific phase id/filename in "plan-dir" (repeatable)
  --port <n>            Port for "ui" server (default: 4317)
  --no-open             Do not automatically open browser in "ui" mode
  --web                 Enable opt-in web research (Tavily or Brave Search API)
  --web-query "<q>"     Custom query for --web
  --web-provider <p>    Web provider: auto | tavily | brave
  --continue-on-error   Continue remaining phases in "plan-dir" after a failure
  --dir <path>          Base folder for "init-plan" (default: "planes ollama local")
  --phases <n>          Number of starter phase .md files for "init-plan" (default: 3)
  --dry-run             Preview plan/patches without touching git or disk
  --yes, -y             Skip interactive plan confirmation [y/N]
  --allow-dirty         Allow running on a repo with uncommitted changes
  --overwrite           Allow overwriting existing test file in "test" mode
  --max-steps <n>       Maximum plan steps (default: 5)
  --max-minutes <n>     Time budget in minutes (default: 15; 30 for queue)
  --num-ctx <n>         Context window size for Ollama calls (default: 8192)
  --mcp-server <path>   Explicit path to ollama-local-mcp server/index.mjs
  --report <file>       Write Markdown or JSON report to file
  --json                Print full JSON report to stdout
  --help, -h            Show this help message
  --version, -v         Show version
`);
}

function parseCliArgs(argv) {
  const positionals = [];
  const flags = { files: [], phasesList: [] };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for flag "${arg}".`);
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case '--help':
      case '-h':
        flags.help = true;
        break;
      case '--version':
      case '-v':
        flags.version = true;
        break;
      case '--repo':
        flags.repo = next();
        break;
      case '--spec':
        flags.spec = next();
        break;
      case '--file':
        flags.files.push(next());
        break;
      case '--output':
        flags.output = next();
        break;
      case '--log':
        flags.log = next();
        break;
      case '--verify':
        flags.verify = next();
        break;
      case '--from-phase':
        flags.fromPhase = next();
        break;
      case '--phase':
        flags.phasesList.push(next());
        break;
      case '--port':
        flags.port = Number.parseInt(next(), 10);
        break;
      case '--no-open':
        flags.noOpen = true;
        break;
      case '--web':
        flags.web = true;
        break;
      case '--web-query':
        flags.webQuery = next();
        break;
      case '--web-provider':
        flags.webProvider = next();
        break;
      case '--continue-on-error':
        flags.continueOnError = true;
        break;
      case '--dir':
        flags.dir = next();
        break;
      case '--phases':
        flags.phases = Number.parseInt(next(), 10);
        break;
      case '--dry-run':
        flags.dryRun = true;
        break;
      case '--yes':
      case '-y':
        flags.yes = true;
        break;
      case '--allow-dirty':
        flags.allowDirty = true;
        break;
      case '--overwrite':
        flags.overwrite = true;
        break;
      case '--max-steps':
        flags.maxSteps = Number.parseInt(next(), 10);
        break;
      case '--max-minutes':
        flags.maxMinutes = Number.parseInt(next(), 10);
        break;
      case '--num-ctx':
        flags.numCtx = Number.parseInt(next(), 10);
        break;
      case '--mcp-server':
        flags.mcpServer = next();
        break;
      case '--report':
        flags.report = next();
        break;
      case '--json':
        flags.json = true;
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        positionals.push(arg);
        break;
    }
  }

  return { command: positionals[0], args: positionals.slice(1), flags };
}

async function promptConfirmPlan(plan) {
  if (!process.stdin.isTTY) return true;
  console.log('\nProposed plan:');
  console.log(`  Summary: ${plan.summary}`);
  if (plan.verify_command) {
    console.log(`  Verify:  ${plan.verify_command}`);
  }
  for (const s of plan.steps) {
    console.log(`  ${s.id}. [${s.action}] ${s.description} -> ${s.files.join(', ')}`);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('\nProceed and create local-coder/* branch? [y/N] ');
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function logEvent(ev) {
  const sec = ((ev.elapsedMs || 0) / 1000).toFixed(1);
  if (ev.stage === 'progress') {
    process.stderr.write(`[${sec}s] ... ${ev.tool}: ${ev.message}\n`);
    return;
  }
  process.stderr.write(`[${sec}s] ${ev.stage}${ev.model ? ` (${ev.model})` : ''}${ev.description ? ` — ${ev.description}` : ''}${ev.error ? ` — ${ev.error}` : ''}\n`);
}

async function main() {
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.version) {
    console.log(readVersion());
    return;
  }
  if (flags.help || !command) {
    printHelp();
    return;
  }

  if (command === 'ui') {
    const repoDir = path.resolve(flags.repo || process.cwd());
    const ui = await startUiServer({
      port: Number.isInteger(flags.port) ? flags.port : 4317,
      defaultRepoDir: repoDir,
      mcpServerPath: flags.mcpServer,
    });
    console.log(`Local Coder UI running at ${ui.url}`);
    console.log(`Sessions directory: ${ui.sessionStore.dataDir}`);
    if (!flags.noOpen) {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
      const openerArgs = process.platform === 'win32' ? ['/c', 'start', '', ui.url] : [ui.url];
      try {
        const child = spawn(opener, openerArgs, { detached: true, stdio: 'ignore' });
        child.unref();
      } catch {
        // User can open URL manually
      }
    }
    const onStop = async () => {
      await ui.close();
      process.exit(0);
    };
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
    await new Promise(() => {});
    return;
  }

  if (command === 'init-plan') {
    const planName = args.join(' ').trim();
    if (!planName) {
      throw new Error('Missing plan name. Usage: local-coder init-plan "<Plan Name>" [--dir "planes ollama local"] [--phases 3]');
    }
    const created = await scaffoldPlanDirectory({
      baseDir: flags.dir || 'planes ollama local',
      planName,
      phasesCount: Number.isInteger(flags.phases) ? flags.phases : 3,
    });
    if (flags.json) {
      console.log(JSON.stringify(created, null, 2));
    } else {
      console.log(`Initialized plan folder: ${created.planDir}`);
      for (const f of created.createdFiles) console.log(`  + created: ${f}`);
      for (const f of created.skippedFiles) console.log(`  = exists:  ${f}`);
    }
    return;
  }

  const repoDir = path.resolve(flags.repo || process.cwd());
  const allowedRoots = [repoDir];
  if (flags.log) allowedRoots.push(path.dirname(path.resolve(flags.log)));
  if (flags.spec) allowedRoots.push(path.dirname(path.resolve(flags.spec)));

  const client = new OllamaMcpClient({
    serverPath: flags.mcpServer,
    allowedRoots,
    onProgress: (p) => {
      if (!flags.json) logEvent({ stage: 'progress', ...p });
    },
  });

  try {
    await client.initialize();
    const onEvent = flags.json ? () => {} : logEvent;
    let report;

    if (command === 'run') {
      const task = args.join(' ').trim();
      if (!task) throw new Error('Missing task description. Usage: local-coder run "<task>" --repo <path>');
      report = await runSpecWorkflow({
        mcpClient: client,
        repoDir,
        task,
        specPath: flags.spec,
        explicitFiles: flags.files,
        verifyCmd: flags.verify || '',
        dryRun: Boolean(flags.dryRun),
        allowDirty: Boolean(flags.allowDirty),
        yes: Boolean(flags.yes),
        maxSteps: Number.isInteger(flags.maxSteps) ? flags.maxSteps : 5,
        maxMinutes: Number.isInteger(flags.maxMinutes) ? flags.maxMinutes : 15,
        numCtx: Number.isInteger(flags.numCtx) ? flags.numCtx : 8192,
        web: Boolean(flags.web),
        webQuery: flags.webQuery || '',
        webProvider: flags.webProvider || '',
        confirmPlan: promptConfirmPlan,
        onEvent,
      });
    } else if (command === 'plan-dir') {
      const planDir = args.join(' ').trim();
      if (!planDir) {
        throw new Error('Missing plan folder path. Usage: local-coder plan-dir "planes ollama local/<Plan>" --repo <path>');
      }
      report = await runPlanDirectoryWorkflow({
        mcpClient: client,
        repoDir,
        planDir,
        verifyCmd: flags.verify || '',
        dryRun: Boolean(flags.dryRun),
        allowDirty: Boolean(flags.allowDirty),
        yes: Boolean(flags.yes),
        continueOnError: Boolean(flags.continueOnError),
        startFromPhase: flags.fromPhase || null,
        selectedPhases: flags.phasesList.length > 0 ? flags.phasesList : null,
        maxSteps: Number.isInteger(flags.maxSteps) ? flags.maxSteps : 5,
        maxMinutes: Number.isInteger(flags.maxMinutes) ? flags.maxMinutes : 30,
        numCtx: Number.isInteger(flags.numCtx) ? flags.numCtx : 8192,
        web: Boolean(flags.web),
        webProvider: flags.webProvider || '',
        confirmPlan: promptConfirmPlan,
        onEvent,
      });
    } else if (command === 'test') {
      const targetFile = args[0];
      if (!targetFile) throw new Error('Missing source file. Usage: local-coder test <file> --repo <path>');
      report = await runTestWorkflow({
        mcpClient: client,
        repoDir,
        targetFile,
        outputFile: flags.output,
        verifyCmd: flags.verify || '',
        dryRun: Boolean(flags.dryRun),
        allowDirty: Boolean(flags.allowDirty),
        overwrite: Boolean(flags.overwrite),
        numCtx: Number.isInteger(flags.numCtx) ? flags.numCtx : 8192,
        onEvent,
      });
    } else if (command === 'fix') {
      if (!flags.log) throw new Error('Missing --log <file>. Usage: local-coder fix --log crash.log --repo <path>');
      report = await runFixWorkflow({
        mcpClient: client,
        repoDir,
        logFile: flags.log,
        explicitFiles: flags.files,
        verifyCmd: flags.verify || '',
        dryRun: Boolean(flags.dryRun),
        allowDirty: Boolean(flags.allowDirty),
        yes: Boolean(flags.yes),
        maxSteps: Number.isInteger(flags.maxSteps) ? flags.maxSteps : 5,
        maxMinutes: Number.isInteger(flags.maxMinutes) ? flags.maxMinutes : 15,
        numCtx: Number.isInteger(flags.numCtx) ? flags.numCtx : 8192,
        web: Boolean(flags.web),
        webQuery: flags.webQuery || '',
        webProvider: flags.webProvider || '',
        confirmPlan: promptConfirmPlan,
        onEvent,
      });
    } else if (command === 'queue') {
      const queueFile = args[0];
      if (!queueFile) throw new Error('Missing queue file. Usage: local-coder queue tasks.json');
      report = await runQueueWorkflow({
        mcpClient: client,
        queueFile,
        maxMinutes: Number.isInteger(flags.maxMinutes) ? flags.maxMinutes : 30,
        dryRun: Boolean(flags.dryRun),
        allowDirty: Boolean(flags.allowDirty),
        numCtx: Number.isInteger(flags.numCtx) ? flags.numCtx : 8192,
        web: Boolean(flags.web),
        webProvider: flags.webProvider || '',
        onEvent,
      });
    } else {
      throw new Error(`Unknown command "${command}". Run "local-coder --help" for usage.`);
    }

    await writeReportIfRequested(flags.report, report);
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('\n' + formatTerminalReport(report));
    }

    if (
      report.status === 'failed' ||
      ((report.mode === 'queue' || report.mode === 'plan-dir') && report.failed > 0)
    ) {
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exit(1);
});
