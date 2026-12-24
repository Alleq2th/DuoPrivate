# DuoPrivate deployment

## Vercel frontend

Use the repository root.

- Build command: `node build-frontend.js`
- Output directory: `public`
- `DUO_SERVER_URL`: the public Railway URL for the DuoPrivate backend.
- `MIROTALK_URL`: the public URL for the existing MiroTalk call service.

Redeploy Vercel after changing either environment variable.

## Railway backend

Deploy this repository from its root using `npm start`.

Required variables:

- `DUO_MEMBER_1_EMAIL`
- `DUO_MEMBER_1_NAME`
- `DUO_MEMBER_2_EMAIL`
- `DUO_MEMBER_2_NAME`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `DUO_ALLOWED_ORIGINS`: exact Vercel app origin, for example `https://duoprivate-xwgk.vercel.app`.

Optional:

- `DUO_SESSION_SECRET`: at least 32 characters. If omitted, the backend derives it from the Supabase service-role key.
- `MIROTALK_URL`: configure on Vercel as described above.

Do not put the Supabase service-role key in Vercel or frontend code. Do not use the Supabase anon key as the service-role key.

## Supabase setup

1. Run the original `supabase.sql` once for a fresh project.
2. For an existing DuoPrivate database, run `supabase-migration-status-view-once.sql` in the Supabase SQL Editor.
3. Keep the `duo-media` storage bucket private. The backend serves protected media.

The migration adds 24-hour status stories and view-once photo tracking.

## Calls

Keep the existing MiroTalk service separate. Its Railway deployment must allow embedding from the exact Vercel app origin. Do not remove the existing call service or its environment configuration.
