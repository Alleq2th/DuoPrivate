# DuoPrivate setup

This private repository contains only DuoPrivate. On Vercel, use the repository root; the build command and output directory are in `vercel.json`.

Vercel environment variables (public URLs only):

- `DUO_SERVER_URL`: Railway URL for the DuoPrivate service.
- `MIROTALK_URL`: Railway URL for the MiroTalk service.

Create a Railway service from this private repository:

1. DuoPrivate: use the repository root. Set `DUO_ACCESS_CODE`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `DUO_ALLOWED_ORIGINS` (the exact Vercel app origin, for example `https://your-app.vercel.app`). Generate a public domain.

Create a second Railway service from the existing public MiroTalk repository `miroslavpejic85/mirotalkc2c`. Use its repository root and Dockerfile, generate a public domain, set `HOST` to that HTTPS URL, and set `ALLOWED_EMBED_ORIGINS` to the exact Vercel app origin.

After both Railway domains exist, add them to the Vercel variables and redeploy. Keep Supabase service-role and Duo access-code values only in Railway variables.
