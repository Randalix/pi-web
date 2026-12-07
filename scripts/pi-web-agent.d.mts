/** Injectable IO for tests; production defaults to process globals. */
export interface AgentCliDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  stdin?: () => Promise<string>;
}

/**
 * Run the pi-web-agent CLI. Returns the process exit code: 0 success, 1 error,
 * 2 inbox wait timeout.
 */
export function runAgentCli(argv: readonly string[], deps?: AgentCliDeps): Promise<number>;