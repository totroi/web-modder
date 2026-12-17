export interface GoogleDriveConfig {
  clientId: string;
  scope?: string;
}

export interface DriveUploadOptions {
  fileName: string;
  data: Uint8Array;
  mimeType?: string;
  folderName?: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  onProgress?: (percent: number) => void;
}

export interface DriveUploadResult {
  fileId: string;
  name: string;
  folderId: string;
  webViewLink?: string;
  sizeBytes: number;
}

export interface RequestGoogleAccessTokenOptions {
  scope?: string;
  timeoutMs?: number;
  prompt?: string;
}

const DEFAULT_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024; // 5 MiB
const RESUMABLE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB (multiple of 256 KiB)
const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

function escapeDriveQueryValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function readDriveError(res: Response): Promise<string> {
  const body = await res.text().catch(() => '');
  return `Google Drive API error (${res.status} ${res.statusText})${body ? `: ${body}` : ''}`;
}

export async function ensureDriveFolder(
  accessToken: string,
  folderName = 'WebModder Backups',
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)
): Promise<string> {
  if (!accessToken.trim()) {
    throw new Error('Google Drive access token is required.');
  }
  const safeName = folderName.trim() || 'WebModder Backups';
  const query = `name = '${escapeDriveQueryValue(safeName)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=${encodeURIComponent('files(id,name)')}&spaces=drive`;

  const listRes = await fetchImpl(searchUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });
  if (!listRes.ok) {
    throw new Error(await readDriveError(listRes));
  }
  const listJson = (await listRes.json()) as { files?: Array<{ id: string; name: string }> };
  const existing = listJson.files?.[0];
  if (existing?.id) {
    return existing.id;
  }

  const createRes = await fetchImpl(
    'https://www.googleapis.com/drive/v3/files?fields=id,name',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        name: safeName,
        mimeType: 'application/vnd.google-apps.folder'
      })
    }
  );
  if (!createRes.ok) {
    throw new Error(await readDriveError(createRes));
  }
  const created = (await createRes.json()) as { id?: string };
  if (!created.id) {
    throw new Error('Google Drive folder creation did not return a folder id.');
  }
  return created.id;
}

function buildMultipartBody(
  metadataJson: string,
  mimeType: string,
  data: Uint8Array,
  boundary: string
): Uint8Array {
  const enc = new TextEncoder();
  const part1 = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
  );
  const closing = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(part1.byteLength + data.byteLength + closing.byteLength);
  body.set(part1, 0);
  body.set(data, part1.byteLength);
  body.set(closing, part1.byteLength + data.byteLength);
  return body;
}

export async function uploadBundleToDrive(
  options: DriveUploadOptions
): Promise<DriveUploadResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const mimeType = options.mimeType ?? 'application/zip';
  const folderName = options.folderName ?? 'WebModder Backups';

  if (!options.accessToken.trim()) {
    throw new Error('Google Drive access token is required for upload.');
  }

  options.onProgress?.(5);
  const folderId = await ensureDriveFolder(options.accessToken, folderName, fetchImpl);
  options.onProgress?.(15);

  const metadata = JSON.stringify({
    name: options.fileName,
    parents: [folderId],
    mimeType
  });

  if (options.data.byteLength <= MULTIPART_THRESHOLD_BYTES) {
    const boundary = `webmodder_${Date.now().toString(16)}`;
    const body = buildMultipartBody(metadata, mimeType, options.data, boundary);

    const res = await fetchImpl(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,size',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body: body as BodyInit
      }
    );
    if (!res.ok) {
      throw new Error(await readDriveError(res));
    }
    const json = (await res.json()) as {
      id: string;
      name: string;
      webViewLink?: string;
      size?: string;
    };
    options.onProgress?.(100);
    return {
      fileId: json.id,
      name: json.name ?? options.fileName,
      folderId,
      webViewLink: json.webViewLink,
      sizeBytes: json.size ? Number(json.size) : options.data.byteLength
    };
  }

  // Resumable upload (> 5 MiB)
  const initRes = await fetchImpl(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(options.data.byteLength)
      },
      body: metadata
    }
  );
  if (!initRes.ok) {
    throw new Error(await readDriveError(initRes));
  }
  const sessionUri = initRes.headers.get('Location') ?? initRes.headers.get('location');
  if (!sessionUri) {
    throw new Error('Google Drive resumable upload did not return a Location session URI.');
  }

  const total = options.data.byteLength;
  let offset = 0;
  let finalJson: { id: string; name: string; webViewLink?: string; size?: string } | null = null;

  while (offset < total) {
    const end = Math.min(total, offset + RESUMABLE_CHUNK_BYTES);
    const chunk = options.data.subarray(offset, end);
    const putRes = await fetchImpl(sessionUri, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Content-Range': `bytes ${offset}-${end - 1}/${total}`
      },
      body: chunk as BodyInit
    });

    if (putRes.status === 308) {
      offset = end;
      const pct = 15 + Math.round((offset / total) * 80);
      options.onProgress?.(pct);
      continue;
    }

    if (!putRes.ok) {
      throw new Error(await readDriveError(putRes));
    }

    finalJson = (await putRes.json()) as {
      id: string;
      name: string;
      webViewLink?: string;
      size?: string;
    };
    offset = end;
  }

  if (!finalJson?.id) {
    throw new Error('Google Drive resumable upload completed without returning file metadata.');
  }

  options.onProgress?.(100);
  return {
    fileId: finalJson.id,
    name: finalJson.name ?? options.fileName,
    folderId,
    webViewLink: finalJson.webViewLink,
    sizeBytes: finalJson.size ? Number(finalJson.size) : options.data.byteLength
  };
}

interface GisOAuth2Client {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: { access_token?: string; error?: string; error_description?: string }) => void;
    error_callback?: (err: { type?: string; message?: string }) => void;
  }): {
    requestAccessToken(overrideConfig?: { prompt?: string }): void;
  };
}

function getGisOAuth2(): GisOAuth2Client | undefined {
  const g = (globalThis as { google?: { accounts?: { oauth2?: GisOAuth2Client } } }).google;
  return g?.accounts?.oauth2;
}

async function ensureGisScriptLoaded(timeoutMs: number): Promise<GisOAuth2Client> {
  const existing = getGisOAuth2();
  if (existing) return existing;

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    throw new Error('Google Identity Services browser environment (window/document) is unavailable.');
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let script = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`) as HTMLScriptElement | null;
    if (!script) {
      script = document.createElement('script');
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }

    const cleanup = (removeTag: boolean) => {
      script?.removeEventListener('load', onLoad);
      script?.removeEventListener('error', onError);
      if (removeTag) {
        script?.remove();
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup(true);
        reject(new Error('Timed out loading Google Identity Services script (https://accounts.google.com/gsi/client).'));
      }
    }, timeoutMs);

    const onLoad = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup(false);
        resolve();
      }
    };
    const onError = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup(true);
        reject(
          new Error(
            'Failed to load Google Identity Services (offline or blocked). You can still download the .zip bundle locally.'
          )
        );
      }
    };

    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
  });

  const loaded = getGisOAuth2();
  if (!loaded) {
    throw new Error('Google Identity Services loaded without exposing google.accounts.oauth2.');
  }
  return loaded;
}

export async function requestGoogleAccessToken(
  clientId: string,
  options: RequestGoogleAccessTokenOptions = {}
): Promise<string> {
  const trimmedClientId = clientId.trim();
  if (!trimmedClientId) {
    throw new Error(
      'Google OAuth Client ID is not configured. Set VITE_GOOGLE_CLIENT_ID or enter your own Google OAuth Web Client ID.'
    );
  }

  const timeoutMs = options.timeoutMs ?? 10_000;
  const oauth2 = await ensureGisScriptLoaded(timeoutMs);

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Google OAuth authorization timed out.'));
      }
    }, Math.max(timeoutMs, 30_000));

    try {
      const tokenClient = oauth2.initTokenClient({
        client_id: trimmedClientId,
        scope: options.scope ?? DEFAULT_DRIVE_SCOPE,
        callback: (resp) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (resp.error || !resp.access_token) {
            reject(
              new Error(
                resp.error_description || resp.error || 'Google OAuth did not return an access token.'
              )
            );
            return;
          }
          resolve(resp.access_token);
        },
        error_callback: (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(err.message || err.type || 'Google OAuth popup failed or was closed.'));
        }
      });

      tokenClient.requestAccessToken({ prompt: options.prompt ?? '' });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}
