import fs from 'node:fs/promises';
import path from 'node:path';

function fmtSec(ms) {
  return `${((ms || 0) / 1000).toFixed(1)}s`;
}

export function formatTerminalReport(report) {
  if (report?.mode === 'plan-dir') {
    const lines = [
      `=== ollama-local-coder plan-dir [${report.status}] ${report.planName} (${report.completed}/${report.total} ok, ${report.failed} failed/partial, ${report.skipped} skipped, ${fmtSec(report.durationMs)}) ===`,
      `Repo:   ${report.repoDir || '(unknown)'}`,
    ];
    if (report.branch?.branch) {
      lines.push(
        `Branch: ${report.branch.branch}${report.branch.created ? ` (from ${report.branch.baseBranch})` : ' (dry-run)'}`
      );
    }
    lines.push('Phases:');
    for (const item of report.results || []) {
      lines.push(
        `  - [${item.status}] ${item.fileName || item.id} ${fmtSec(item.durationMs)}${item.blockedReason ? ` — ${item.blockedReason}` : ''}`
      );
    }
    if (report.review?.llm_review?.risk_level) {
      lines.push(
        `Review: risk=${report.review.llm_review.risk_level} (${report.review.model || 'n/a'}) — ${report.review.llm_review.summary || ''}`
      );
    } else if (report.review?.error) {
      lines.push(`Review warning: ${report.review.error}`);
    }
    if (report.diffStat) {
      lines.push(`Diff stat:\n${report.diffStat}`);
    }
    return lines.join('\n');
  }

  if (report?.mode === 'queue') {
    const lines = [
      `=== ollama-local-coder queue (${report.completed}/${report.total} ok, ${report.failed} failed/partial, ${report.skipped} skipped, ${fmtSec(report.durationMs)}) ===`,
    ];
    for (const item of report.results || []) {
      lines.push(
        `- [${item.status}] ${item.id} (${item.mode}) ${item.branch?.branch ? `branch=${item.branch.branch}` : ''} ${fmtSec(item.durationMs)}${item.blockedReason ? ` — ${item.blockedReason}` : ''}`
      );
    }
    return lines.join('\n');
  }

  const lines = [
    `=== ollama-local-coder ${report.mode} [${report.status}] (${fmtSec(report.durationMs)}) ===`,
    `Repo:   ${report.repoDir || '(unknown)'}`,
  ];
  if (report.branch?.branch) {
    lines.push(
      `Branch: ${report.branch.branch}${report.branch.created ? ` (from ${report.branch.baseBranch})` : ' (dry-run)'}`
    );
  }
  if (report.plan?.summary) {
    lines.push(`Plan:   ${report.plan.summary}`);
  }
  if (report.webResearch?.enabled) {
    if (report.webResearch.ok) {
      lines.push(
        `Web:    ${report.webResearch.provider} (${(report.webResearch.sources || []).length} source(s))`
      );
    } else if (report.webResearch.skipped) {
      lines.push(`Web:    skipped (${report.webResearch.reason})`);
    }
  }
  if (Array.isArray(report.steps) && report.steps.length > 0) {
    lines.push('Steps:');
    for (const s of report.steps) {
      lines.push(
        `  - #${s.id} [${s.status}] (${s.attempts} attempt(s), ${s.model || 'n/a'}) ${s.description}${s.error ? ` — ${s.error}` : ''}`
      );
    }
  }
  if (report.review?.llm_review?.risk_level) {
    lines.push(
      `Review: risk=${report.review.llm_review.risk_level} (${report.review.model || 'n/a'}) — ${report.review.llm_review.summary || ''}`
    );
  } else if (report.review?.error) {
    lines.push(`Review warning: ${report.review.error}`);
  }
  if (report.diffStat) {
    lines.push(`Diff stat:\n${report.diffStat}`);
  }
  if (report.blockedReason) {
    lines.push(`Blocked: ${report.blockedReason}`);
  }
  return lines.join('\n');
}

export function formatMarkdownReport(report) {
  if (report?.mode === 'plan-dir') {
    const rows = (report.results || [])
      .map(
        (r) =>
          `| ${r.fileName || r.id} | \`${r.status}\` | ${fmtSec(r.durationMs)} | ${r.blockedReason || '-'} |`
      )
      .join('\n');
    const lines = [
      `# ollama-local-coder — Plan Report: ${report.planName}`,
      '',
      `- **Status:** \`${report.status}\``,
      `- **Phases:** ${report.completed}/${report.total} ok, ${report.failed} failed/partial, ${report.skipped} skipped`,
      `- **Duration:** **${fmtSec(report.durationMs)}**`,
      report.branch?.branch ? `- **Branch:** \`${report.branch.branch}\`` : '',
      '',
      '| Phase | Status | Duration | Notes |',
      '|---|---|---:|---|',
      rows,
      '',
    ];
    if (report.review?.llm_review) {
      lines.push(
        '## Final Review',
        '',
        `- **Model:** \`${report.review.model || 'n/a'}\``,
        `- **Risk level:** \`${report.review.llm_review.risk_level || 'unknown'}\``,
        `- **Summary:** ${report.review.llm_review.summary || ''}`,
        ''
      );
    }
    if (report.diffStat) {
      lines.push('## Diff Stat', '', '```text', report.diffStat, '```', '');
    }
    return lines.join('\n');
  }

  if (report?.mode === 'queue') {
    const rows = (report.results || [])
      .map(
        (r) =>
          `| ${r.id} | ${r.mode} | ${r.status} | ${r.branch?.branch || '-'} | ${fmtSec(r.durationMs)} | ${r.blockedReason || '-'} |`
      )
      .join('\n');
    return [
      '# ollama-local-coder — Queue Report',
      '',
      `- Total: **${report.total}** | OK: **${report.completed}** | Failed/Partial: **${report.failed}** | Skipped: **${report.skipped}**`,
      `- Duration: **${fmtSec(report.durationMs)}**`,
      '',
      '| Task | Mode | Status | Branch | Duration | Notes |',
      '|---|---|---|---|---:|---|',
      rows,
      '',
    ].join('\n');
  }

  const lines = [
    `# ollama-local-coder — ${report.mode} report`,
    '',
    `- **Status:** \`${report.status}\``,
    `- **Duration:** ${fmtSec(report.durationMs)}`,
    `- **Repo:** \`${report.repoDir || ''}\``,
    report.branch?.branch ? `- **Branch:** \`${report.branch.branch}\`` : '',
    report.plan?.summary ? `- **Plan:** ${report.plan.summary}` : '',
    '',
  ].filter((l) => l !== null);

  if (Array.isArray(report.steps) && report.steps.length > 0) {
    lines.push('## Steps', '', '| # | Status | Attempts | Model | Description | Notes |', '|---:|---|---:|---|---|---|');
    for (const s of report.steps) {
      lines.push(
        `| ${s.id} | \`${s.status}\` | ${s.attempts} | \`${s.model || 'n/a'}\` | ${s.description} | ${s.error || (s.touchedFiles || []).join(', ') || '-'} |`
      );
    }
    lines.push('');
  }

  if (report.webResearch?.ok && (report.webResearch.sources || []).length > 0) {
    lines.push(
      '## Web Research Sources',
      '',
      `- **Provider:** \`${report.webResearch.provider}\``,
      ...report.webResearch.sources.map((u) => `- ${u}`),
      ''
    );
  }

  if (report.review?.llm_review) {
    lines.push(
      '## Final Review',
      '',
      `- **Model:** \`${report.review.model || 'n/a'}\``,
      `- **Risk level:** \`${report.review.llm_review.risk_level || 'unknown'}\``,
      `- **Summary:** ${report.review.llm_review.summary || ''}`,
      ''
    );
  }

  if (report.diffStat) {
    lines.push('## Diff Stat', '', '```text', report.diffStat, '```', '');
  }

  if (report.blockedReason) {
    lines.push('## Blocked Reason', '', report.blockedReason, '');
  }

  return lines.join('\n');
}

export async function writeReportIfRequested(reportPath, report) {
  if (!reportPath) return;
  const resolved = path.resolve(reportPath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const content = resolved.endsWith('.json')
    ? JSON.stringify(report, null, 2)
    : formatMarkdownReport(report);
  await fs.writeFile(resolved, content, 'utf8');
}
