// Must come first: other modules read process.env while they load.
import './scripts/load-env.js';
import { serverConfig } from './config.js';
import { logger } from './utils/logger.js';

const { HOST, PORT } = serverConfig();
const { default: app } = await import('./app.js');

app.listen(PORT, HOST, (err) => {
  if (err) {
    logger.error({ err }, `Could not listen on ${HOST}:${PORT}`);
    process.exit(1);
  }
  logger.info(`Server running on http://${HOST}:${PORT}`);
});
