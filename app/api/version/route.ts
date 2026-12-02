// Returns the build stamp of the deployment that is live right now.
// Old tabs poll this and show a "new version, refresh" banner when it changes.
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json(
    { build: process.env.NEXT_PUBLIC_BUILD_ID ?? 'dev' },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
