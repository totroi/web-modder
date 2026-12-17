# Google Drive OAuth Setup Guide

WebModder supports uploading captured firmware/software backup `.zip` bundles directly to your personal Google Drive using the **Google Identity Services (GIS)** browser Token Client and the least-privilege `https://www.googleapis.com/auth/drive.file` scope.

> **Zero Client Secrets Policy:** Public browser SPAs must never embed or store an OAuth `client_secret`. The GIS browser Token Client uses only your public **OAuth 2.0 Web Client ID**.

---

## 1. Create a Google Cloud Project & Enable Drive API

1. Open the [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (e.g., `WebModder Personal`) or select an existing project.
3. Navigate to **APIs & Services -> Library**.
4. Search for **Google Drive API** and click **Enable**.

---

## 2. Configure the OAuth Consent Screen

1. Go to **APIs & Services -> OAuth consent screen** (or **Google Auth Platform -> Branding / Audience**).
2. Choose **External** (for personal `@gmail.com` accounts) or **Internal** (if using Google Workspace).
3. Fill in the required app name (e.g., `WebModder`) and support email.
4. Under **Scopes** (Data Access), add:
   - `https://www.googleapis.com/auth/drive.file`
   *(This least-privilege scope restricts WebModder so it can only see and manage files and folders it creates, such as the `WebModder Backups` folder.)*
5. If your app stays in **Testing** publishing status (recommended for personal use — no Google verification review needed), add your own Google account email under **Test users**.

---

## 3. Create an OAuth 2.0 Web Client ID

1. Go to **APIs & Services -> Credentials**.
2. Click **+ Create Credentials -> OAuth client ID**.
3. Set **Application type** to **Web application**.
4. Name it (e.g., `WebModder Web Client`).
5. Under **Authorized JavaScript origins**, add every exact origin where you run WebModder (**no trailing slashes** and **no path suffixes**):
   - **Local Vite dev server:**
     - `http://localhost:5173`
     - `http://127.0.0.1:5173`
   - **Local Vite preview (`npm run preview`):**
     - `http://localhost:4173`
   - **Netlify:**
     - `https://<your-site-name>.netlify.app`
   - **Vercel:**
     - `https://<your-project>.vercel.app`
   - **GitHub Pages:**
     - `https://<your-github-username>.github.io`
     *(Important: Enter only `https://<username>.github.io`, NOT `https://<username>.github.io/web-modder`.)*
6. Leave **Authorized redirect URIs** empty (not needed for the GIS popup Token Client flow).
7. Click **Create** and copy your **Client ID** (looks like `1234567890-abc...apps.googleusercontent.com`). Do **not** copy or store any Client Secret.

---

## 4. Configure WebModder with Your Client ID

You have two options—both keep secrets out of source control:

### Option A: Build-Time Environment Variable (`VITE_GOOGLE_CLIENT_ID`)
- **Local development:** Add `VITE_GOOGLE_CLIENT_ID=<your-client-id>` to `.env.local` (which is gitignored).
- **Netlify:** **Site configuration -> Environment variables -> Add variable** (`VITE_GOOGLE_CLIENT_ID`).
- **Vercel:** **Project Settings -> Environment Variables** (`VITE_GOOGLE_CLIENT_ID`).
- **GitHub Pages:** **Repository Settings -> Secrets and variables -> Actions -> Variables** -> add `VITE_GOOGLE_CLIENT_ID`.

### Option B: Runtime Input in the Web UI
If `VITE_GOOGLE_CLIENT_ID` is not set at build time, open **3. Export Studio** in WebModder and paste your Client ID into the **Google OAuth Client ID** field. It stays in browser memory only for the session and is never committed to your repository.

---

## 5. How Uploads & Popups Work

- GIS script (`https://accounts.google.com/gsi/client`) is loaded lazily only when you trigger Google Drive sign-in.
- `netlify.toml` and `vercel.json` intentionally leave `Cross-Origin-Opener-Policy` (COOP) and `Cross-Origin-Embedder-Policy` (COEP) unset so the Google OAuth consent popup can communicate back to the WebModder tab.
- WebModder creates or reuses a `WebModder Backups` folder in your Drive:
  - Archives `<= 5 MiB` upload via `uploadType=multipart`.
  - Archives `> 5 MiB` upload via `uploadType=resumable`.
