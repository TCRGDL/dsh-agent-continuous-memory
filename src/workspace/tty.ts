/**
 * Local management operations require an interactive terminal.
 *
 * The check lives here (instead of inline in the CLI) so tests can exercise the
 * decision without a pseudo-terminal, while the CLI always passes the real
 * process streams.
 */

import { SecurityError } from '../core/errors.ts';

export interface TtyStreams {
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean };
}

export function assertInteractiveTty(streams: TtyStreams = process as unknown as TtyStreams): void {
  if (streams.stdin.isTTY !== true || streams.stdout.isTTY !== true) {
    throw new SecurityError(
      'agent init/migrate require an interactive TTY on stdin and stdout; ' +
        'refusing a non-interactive local management operation',
    );
  }
}
