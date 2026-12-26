# REFEX customer enquiry
Sign in by email OTP, submit an enquiry to Kissflow, and track its status.

## Deploy
1. Push this folder to a private GitHub repository.
2. In Vercel: Add New > Project > import the repository (Framework preset: Other).
3. Add the variables listed in .env.example, then Deploy. Redeploy after changing any of them.
4. Open the site and test sign in, submit and track.

## Status updates from Kissflow
POST https://YOUR-APP.vercel.app/api/status-update
Header x-status-key: your STATUS_KEY
Body: {"email": "...", "project": "...", "status": "Completed"}   (or "Rejected")
