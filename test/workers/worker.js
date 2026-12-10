import Cronitor from '../../lib/cronitor.js';

// nodejs_compat puts the Worker's variables and secrets in process.env.
const cronitor = Cronitor();

export default {
    scheduled: cronitor.wrap(async function nightlySync(controller) {
        if (controller.cron === '0 0 * * *') throw new Error('sync failed');
        cronitor.captureMessage('sync is slow', { level: 'warning' });
        return 'synced';
    }),
};
