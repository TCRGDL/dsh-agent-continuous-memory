import { bindSession } from '../src/host/sessions.ts';

const [, , presetBindings, sessions, sessionId] = process.argv;
if (!presetBindings || !sessions || !sessionId) {
  console.error('usage: bind-session-child.ts <presets> <sessions> <session-id>');
  process.exit(2);
}

try {
  bindSession(presetBindings, sessions, {
    host: 'cli',
    sessionId,
    presetId: 'standard',
  });
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
