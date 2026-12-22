export interface MigrationDiagnostic {
  migrationId: string;
  durationMs: number;
  result: 'success' | 'failure';
}

export type MigrationDiagnosticSink = (diagnostic: MigrationDiagnostic) => void;

export function reportMigration(
  sink: MigrationDiagnosticSink | undefined,
  knownId: string,
  started: number,
  result: MigrationDiagnostic['result'],
): void {
  try {
    sink?.({ migrationId: knownId, durationMs: Math.max(0, performance.now() - started), result });
  } catch {
    // Diagnostics must not change migration outcomes.
  }
}
