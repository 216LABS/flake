import { cronRun } from '@/lib/cron-status';
import { lateCheckAll } from '@/lib/handlers';
import { requireCron, route } from '@/lib/http';

export const GET = route(async (req) => {
  requireCron(req);
  // The whole check: idle storms close, then late lots, no-shows and long shifts (issue 251).
  return cronRun('late-check', lateCheckAll);
});
