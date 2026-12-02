import { cronRun } from '@/lib/cron-status';
import { queueMissedReports } from '@/lib/handlers';
import { requireCron, route } from '@/lib/http';
import { checkTollFreeStatuses } from '@/lib/sms-admin';

export const GET = route(async (req) => {
  requireCron(req);
  return cronRun('reports', async () => {
    const reports = await queueMissedReports();
    return { ...reports, tollfree: await checkTollFreeStatuses() };
  });
});
