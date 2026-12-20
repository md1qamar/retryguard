import { RULE_LIST } from '../catalog/rules.js';
import type { AuditReport, Severity } from '../types.js';

function toSarifLevel(sev: Severity): 'error' | 'warning' | 'note' {
  if (sev === 'critical' || sev === 'high') return 'error';
  if (sev === 'medium') return 'warning';
  return 'note';
}

export function renderAuditSarif(report: AuditReport): string {
  const sarif = {
    $schema:
      'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'retryguard',
            version: report.version,
            informationUri: 'https://github.com/md1qamar/retryguard',
            rules: RULE_LIST.map((r) => ({
              id: r.id,
              name: r.title,
              shortDescription: { text: r.title },
              fullDescription: { text: r.description },
              help: { text: r.remediation },
              defaultConfiguration: {
                level: toSarifLevel(r.defaultSeverity),
              },
            })),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: toSarifLevel(f.severity),
          message: { text: `${f.message} Fix: ${f.remediation}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: {
                  startLine: f.line,
                  startColumn: f.column,
                },
              },
            },
          ],
          properties: {
            severity: f.severity,
            functionName: f.functionName,
            amplificationFactor: f.amplificationFactor ?? null,
          },
        })),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
