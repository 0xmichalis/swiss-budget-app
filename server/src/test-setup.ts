import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Never read the developer's own database or stored API keys. Tests that need a database make one.
process.env.DATABASE_PATH = join(tmpdir(), 'swiss-budget-app-tests-no-such-folder', 'test.db');

/**
 * Global test setup.
 *
 * Self-transfer detection matches account-holder names supplied via
 * SELF_NAME_PATTERNS (real values live in .env, never in the repo). Tests use
 * fictional stand-ins so fixtures carry no personal data.
 */
process.env.SELF_NAME_PATTERNS = [
  String.raw`sam\s*(alex\s*)?rivera`,
  String.raw`rivera\s*(alex\s*)?sam`,
  String.raw`morgan\s*quill`,
  String.raw`quill[\s-]*hart\s*morgan`,
].join(',');

// Tests deliberately exercise failure paths (LLM fallbacks etc.); keep their expected
// error logs out of the output. Run with LOG_LEVEL=debug to see them.
process.env.LOG_LEVEL ??= 'silent';
