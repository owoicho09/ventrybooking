import { NextRequest, NextResponse } from 'next/server';
import { runDailySales } from '@/lib/server/dailySales';

// The morning sales email normally goes out from the reminders cron (08:00
// WAT). This route runs it on its own: `?date=YYYY-MM-DD` re-sends a missed
// day, `?dryRun=1` previews without sending. Already-sent days are skipped.

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const result = await runDailySales({
      date: req.nextUrl.searchParams.get('date'),
      dryRun: req.nextUrl.searchParams.get('dryRun') === '1',
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error('GET /api/cron/daily-sales error', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
