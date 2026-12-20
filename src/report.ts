import type {
  BenchmarkTask,
  EvaluationReport,
  ProviderTaskSummary
} from './types.ts'

const TASK_LABELS: Readonly<Record<BenchmarkTask, string>> = {
  country: 'Country assignment',
  admin_hierarchy: 'Administrative hierarchy',
  municipality: 'Municipality',
  locality: 'Locality',
  postal_code: 'Postal code',
  street: 'Street',
  address: 'Address',
  address_recovery: 'Address recovery (perturbed points)',
  water_uninhabited: 'Water and uninhabited areas'
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}

function formatAccuracy(summary: ProviderTaskSummary): string {
  if (!summary.supported) return 'unsupported'
  if (summary.accuracyPct === null) return 'n/a'
  return `${summary.accuracyPct.toFixed(1)}%`
}

function formatCi(summary: ProviderTaskSummary): string {
  if (!summary.supported || summary.wilsonCi95 === null) return '-'
  return `${summary.wilsonCi95.lowerPct.toFixed(1)}-${summary.wilsonCi95.upperPct.toFixed(1)}%`
}

function renderTerminalTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[]
): string[] {
  const widths = headers.map((header, colIndex) =>
    Math.max(
      header.length,
      ...rows.map((row) => (row[colIndex] ?? '').length)
    )
  )
  const lines: string[] = []
  lines.push(
    headers.map((header, index) => pad(header, widths[index] ?? 0)).join('  ')
  )
  lines.push(widths.map((width) => '-'.repeat(width)).join('  '))
  for (const row of rows) {
    lines.push(
      row.map((cell, index) => pad(cell, widths[index] ?? 0)).join('  ')
    )
  }
  return lines
}

export function formatTerminalReport(report: EvaluationReport): string {
  const showCi = report.suite.collection === 'representative'
  const lines: string[] = []
  lines.push(
    `Reverse Geocoding Benchmark | suite: ${report.suite.id}@${report.suite.version} (${report.suite.collection}, ${report.suite.geography})`
  )
  lines.push(
    `Cases: ${report.cases.length} | Profile: ${report.scoringProfile} | Scoring spec: ${report.scoringSpecVersion}`
  )
  lines.push(
    'Note: Results are reported per task with no universal aggregate leaderboard.'
  )

  const renormalizedRuns = report.providerRuns.filter(
    (run) => run.provider.renormalized === true
  )
  if (renormalizedRuns.length > 0) {
    lines.push(
      'Renormalized providers (archived provenance -> effective extraction rule):'
    )
    for (const run of renormalizedRuns) {
      lines.push(
        `  - ${run.provider.id}: archived ${run.provider.extractionRuleVersion ?? 'unspecified'}${run.provider.extractionRule !== undefined ? ` (${run.provider.extractionRule})` : ''} -> effective ${run.provider.effectiveExtractionRuleVersion ?? report.scoringSpecVersion}${run.provider.effectiveExtractionRule !== undefined ? ` (${run.provider.effectiveExtractionRule})` : ''}`
      )
    }
  }

  for (const task of report.tasks) {
    const taskSummaries = report.summaries.filter((s) => s.task === task)
    if (taskSummaries.length === 0) continue

    lines.push('')
    lines.push(`Task: ${TASK_LABELS[task]} (${task})`)

    const isWater = task === 'water_uninhabited'
    const isAddress = task === 'address' || task === 'address_recovery'
    const headers = isWater
      ? ['Provider', 'Correct/Eval', 'Acc %', 'False+', 'Unavail', 'Malform', 'Unsup']
      : [
          'Provider',
          'Correct/Eval',
          'Acc %',
          ...(showCi ? ['95% CI'] : []),
          'Wrong',
          ...(isAddress ? ['HouseMismatch', 'Ambig', 'StOnly'] : []),
          'Abstain',
          'Unavail',
          'Malform',
          'Unsup'
        ]

    const rows = taskSummaries.map((s) =>
      isWater
        ? [
            s.providerLabel,
            s.supported ? `${s.correct}/${s.evaluated}` : '-',
            formatAccuracy(s),
            String(s.falsePositive),
            String(s.unavailable),
            String(s.malformed),
            String(s.unsupported)
          ]
        : [
            s.providerLabel,
            s.supported ? `${s.correct}/${s.evaluated}` : '-',
            formatAccuracy(s),
            ...(showCi ? [formatCi(s)] : []),
            String(s.incorrect),
            ...(isAddress
              ? [
                  String(s.wrongBuildingCount),
                  String(s.ambiguousAddressCount),
                  String(s.streetOnlyAbstentionCount)
                ]
              : []),
            String(s.abstention),
            String(s.unavailable),
            String(s.malformed),
            String(s.unsupported)
          ]
    )

    lines.push(...renderTerminalTable(headers, rows))

    const isBoundaryTask =
      task === 'municipality' ||
      task === 'country' ||
      task === 'admin_hierarchy' ||
      task === 'locality'

    for (const s of taskSummaries) {
      if (!s.supported) continue
      if (s.byAdminLevel.length > 0) {
        const levelText = s.byAdminLevel
          .map(
            (lvl) =>
              `${lvl.level}: ${lvl.correct}/${lvl.evaluated} (${lvl.accuracyPct === null ? 'n/a' : `${lvl.accuracyPct.toFixed(1)}%`})`
          )
          .join(', ')
        lines.push(`  Admin levels (${s.providerId}): ${levelText}`)
      }
      if (isBoundaryTask) {
        const boundaryBuckets = s.byBoundaryDistance.filter(
          (bucket) => bucket.evaluated > 0
        )
        if (boundaryBuckets.length > 0) {
          lines.push(`  Boundary-distance breakdown (${s.providerId}):`)
          for (const bucket of boundaryBuckets) {
            lines.push(
              `    ${bucket.bucketLabel}: ${bucket.correct}/${bucket.evaluated} (${bucket.accuracyPct === null ? 'n/a' : `${bucket.accuracyPct.toFixed(1)}%`}, abstain ${bucket.abstention})`
            )
          }
        }
      }
      if (isAddress) {
        const perturbationBuckets = s.byPerturbationDistance.filter(
          (bucket) => bucket.evaluated > 0
        )
        if (perturbationBuckets.length > 0) {
          lines.push(`  Perturbation-distance breakdown (${s.providerId}):`)
          for (const bucket of perturbationBuckets) {
            lines.push(
              `    ${bucket.bucketLabel}: ${bucket.correct}/${bucket.evaluated} (${bucket.accuracyPct === null ? 'n/a' : `${bucket.accuracyPct.toFixed(1)}%`}, house-number mismatch ${bucket.wrongBuilding}, abstain ${bucket.abstention})`
            )
          }
        }
      }
    }
  }

  for (const task of report.tasks) {
    const taskSummaries = report.summaries.filter((s) => s.task === task)
    for (const s of taskSummaries) {
      if (!s.supported) continue
      const failures = s.entries.filter((e) => e.outcome !== 'correct')
      if (failures.length === 0) continue
      lines.push('')
      lines.push(
        `Non-passing cases for ${s.providerLabel} [${task}] (${failures.length}):`
      )
      for (const failure of failures.slice(0, 25)) {
        lines.push(
          `  - ${failure.caseId} (${failure.outcome}): ${failure.reason ?? 'no details'}`
        )
      }
      if (failures.length > 25) {
        lines.push(
          `  ... and ${failures.length - 25} more (export GeoJSON/CSV for full list)`
        )
      }
    }
  }

  return lines.join('\n')
}

export function formatMarkdownReport(report: EvaluationReport): string {
  const showCi = report.suite.collection === 'representative'
  const lines: string[] = []
  lines.push(
    `## Evaluation: \`${report.suite.id}\` v${report.suite.version} (${report.suite.collection}, ${report.suite.geography})`
  )
  lines.push('')
  lines.push(`- **Cases:** ${report.cases.length}`)
  lines.push(
    `- **Scoring profile:** \`${report.scoringProfile}\` (spec ${report.scoringSpecVersion})`
  )
  lines.push(`- **Cases SHA-256:** \`${report.suite.casesSha256.slice(0, 12)}\``)
  const renormalizedRuns = report.providerRuns.filter(
    (run) => run.provider.renormalized === true
  )
  if (renormalizedRuns.length > 0) {
    lines.push('- **Renormalized extraction rules:**')
    for (const run of renormalizedRuns) {
      lines.push(
        `  - \`${run.provider.id}\`: archived \`${run.provider.extractionRuleVersion ?? 'unspecified'}\`${run.provider.extractionRule !== undefined ? ` (\`${run.provider.extractionRule}\`)` : ''} -> effective \`${run.provider.effectiveExtractionRuleVersion ?? report.scoringSpecVersion}\`${run.provider.effectiveExtractionRule !== undefined ? ` (\`${run.provider.effectiveExtractionRule}\`)` : ''}`
      )
    }
  }
  lines.push('')
  lines.push(
    'Results are published separately per task. Availability errors and unsupported tasks are never counted as geographic misses.'
  )

  for (const task of report.tasks) {
    const taskSummaries = report.summaries.filter((s) => s.task === task)
    if (taskSummaries.length === 0) continue

    lines.push('')
    lines.push(`### ${TASK_LABELS[task]} (\`${task}\`)`)
    lines.push('')
    const isAddress = task === 'address' || task === 'address_recovery'
    if (task === 'water_uninhabited') {
      lines.push(
        '| Provider | Correct / Evaluated | Accuracy | False positive | Unavailable | Malformed | Unsupported |'
      )
      lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
      for (const s of taskSummaries) {
        lines.push(
          `| ${s.providerLabel} | ${s.supported ? `${s.correct}/${s.evaluated}` : '-'} | ${formatAccuracy(s)} | ${s.falsePositive} | ${s.unavailable} | ${s.malformed} | ${s.unsupported} |`
        )
      }
    } else {
      const headers = [
        'Provider',
        'Correct / Evaluated',
        'Accuracy',
        ...(showCi ? ['95% Wilson CI'] : []),
        'Incorrect',
        ...(isAddress
          ? ['House-number mismatch', 'Ambiguous', 'Street-only']
          : []),
        'Abstention',
        'Unavailable',
        'Malformed',
        'Unsupported'
      ]
      lines.push(`| ${headers.join(' | ')} |`)
      lines.push(
        `| ${headers.map((_, index) => (index === 0 ? '---' : '---:')).join(' | ')} |`
      )
      for (const s of taskSummaries) {
        const cells = [
          s.providerLabel,
          s.supported ? `${s.correct}/${s.evaluated}` : '-',
          formatAccuracy(s),
          ...(showCi ? [formatCi(s)] : []),
          String(s.incorrect),
          ...(isAddress
            ? [
                String(s.wrongBuildingCount),
                String(s.ambiguousAddressCount),
                String(s.streetOnlyAbstentionCount)
              ]
            : []),
          String(s.abstention),
          String(s.unavailable),
          String(s.malformed),
          String(s.unsupported)
        ]
        lines.push(`| ${cells.join(' | ')} |`)
      }
    }
  }

  return lines.join('\n')
}
